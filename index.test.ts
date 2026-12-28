import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import extension from "./index.ts";
import { formatDuration, parseDuration } from "./jobs.ts";

/** Just enough of pi to run the extension: real shell commands, recorded messages. */
function load(sessionId = randomUUID(), block?: (command: string) => string | undefined) {
	const tools = new Map<string, any>();
	const handlers = new Map<string, any[]>();
	const messages: string[] = [];
	extension({
		on: (name: string, fn: any) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: () => {},
		sendMessage: (m: any) => messages.push(m.content),
	} as any);
	const ctx = {
		signal: undefined as AbortSignal | undefined,
		cwd: "/tmp",
		hasUI: false,
		sessionManager: { getSessionId: () => sessionId },
		executeTool: async (_name: string, args: any) => {
			const reason = block?.(args.command);
			if (reason) return { isError: true, result: { content: [{ type: "text", text: reason }] } };
			// Like pi's bash: its own process group
			const r = spawnSync("python3", ["-c", "import os,sys;os.setsid();os.execvp('bash',['bash','-c',sys.argv[1]])", args.command], { encoding: "utf8" });
			return { isError: r.status !== 0, result: { content: [{ type: "text", text: r.stdout + r.stderr }] } };
		},
	};
	const emit = async (name: string, event: any = {}) => {
		for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
	};
	const call = async (name: string, args: any = {}, signal?: AbortSignal): Promise<string> =>
		(await tools.get(name).execute("id", args, signal, undefined, ctx)).content[0].text;
	const pi = { sessionId, messages, emit, call, ctx };
	open.push(pi);
	return pi;
}
const open: { emit(name: string, event?: any): Promise<void> }[] = [];
afterEach(async () => {
	for (const pi of open.splice(0)) await pi.emit("session_shutdown", { reason: "quit" });
});
const until = async (check: () => boolean, ms = 8000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(50);
	}
};

test("durations", () => {
	expect(parseDuration("1h30m")).toBe(5_400_000);
	expect(() => parseDuration("soon")).toThrow();
	expect(() => parseDuration("10")).toThrow();
	expect(formatDuration(61_000)).toBe("1m01s");
});

test("a task reports its exit code and output once", async () => {
	const pi = load();
	await pi.emit("session_start");
	await pi.call("job_start", { type: "task", name: "t", command: "echo hello; exit 3 # comment" });
	await until(() => pi.messages.length > 0);
	expect(pi.messages[0]).toContain("exited 3");
	expect(pi.messages[0]).toContain("hello");
	await Bun.sleep(1500);
	expect(pi.messages.length).toBe(1);
});

test("a service reports ready with its port, is reused, and frees the port when stopped", async () => {
	const pi = load();
	await pi.emit("session_start");
	const command = "python3 -m http.server 48931 --bind 127.0.0.1";
	await pi.call("job_start", { type: "service", name: "web", command });
	await until(() => pi.messages.length > 0);
	expect(pi.messages[0]).toContain("port 48931");
	expect((await fetch("http://127.0.0.1:48931/")).status).toBe(200);
	expect(await pi.call("job_start", { type: "service", name: "again", command })).toContain("Already running");
	expect(await pi.call("job_stop", { id: "web" })).toContain("Stopped");
	expect(fetch("http://127.0.0.1:48931/")).rejects.toThrow();
	expect(pi.messages.length).toBe(1);
});

test("wait takes the update, so no message repeats it", async () => {
	const pi = load();
	await pi.emit("session_start");
	await pi.call("job_start", { type: "task", name: "t", command: "sleep 1; echo done" });
	expect(await pi.call("wait", {})).toContain("exited 0");
	await Bun.sleep(1200);
	expect(pi.messages).toEqual([]);
});

test("wait ends on user input, on abort and on its timeout", async () => {
	const pi = load();
	await pi.emit("session_start");
	await pi.call("job_start", { type: "task", name: "t", command: "sleep 60" });
	const typed = pi.call("wait", {});
	await Bun.sleep(50);
	await pi.emit("input", { text: "hi" });
	expect(await typed).toContain("user sent a message");
	const abort = new AbortController();
	const cancelled = pi.call("wait", {}, abort.signal);
	abort.abort();
	expect(await cancelled).toContain("cancelled");
	expect(await pi.call("wait", { timeout: "1s" })).toContain("time ran out");
});

/** Runs pi's real agent for one turn that calls wait, so a change in pi's internals fails here. */
async function waitInAgent(pi: ReturnType<typeof load>, args: any, during: (agent: Agent) => void) {
	let waited = "";
	const requests: string[] = [];
	const reply = (content: any[], stopReason: string) => {
		const message = { role: "assistant", content, stopReason, api: "x", provider: "x", model: "x", usage: {}, timestamp: Date.now() };
		return {
			async *[Symbol.asyncIterator]() {
				yield { type: "start", partial: message };
				yield { type: "done", reason: stopReason, message };
			},
			result: async () => message,
		};
	};
	const agent = new Agent({
		streamFn: ((_model: any, context: any) => {
			requests.push(JSON.stringify(context.messages));
			return requests.length === 1 ? reply([{ type: "toolCall", id: "c", name: "wait", arguments: {} }], "toolUse") : reply([{ type: "text", text: "ok" }], "stop");
		}) as any,
	});
	agent.state.tools = [{
		name: "wait", label: "", description: "", parameters: { type: "object", properties: {} } as any,
		execute: async () => {
			pi.ctx.signal = agent.signal;
			during(agent);
			waited = await pi.call("wait", args, agent.signal);
			return { content: [{ type: "text", text: waited }], details: undefined };
		},
	}];
	await agent.prompt("go");
	return { waited, requests };
}
const peer = { role: "user" as const, content: "from a peer", timestamp: 0 };

test("wait ends when another extension queues a message, and the model gets it next", async () => {
	const pi = load();
	await pi.emit("session_start");
	const { waited, requests } = await waitInAgent(pi, { timeout: "4s" }, (agent) => setTimeout(() => agent.steer(peer), 300));
	expect(waited).toContain("a message arrived");
	expect(requests[1]).toContain("from a peer");
});

test("wait returns at once when a message was already queued", async () => {
	const pi = load();
	await pi.emit("session_start");
	const { waited } = await waitInAgent(pi, { timeout: "4s" }, (agent) => agent.steer(peer));
	expect(waited).toContain("Stopped waiting after 0s: a message arrived");
});

test("a follow-up or another agent's message does not end wait", async () => {
	const pi = load();
	await pi.emit("session_start");
	const other = new Agent({ streamFn: (() => {}) as any });
	const { waited } = await waitInAgent(pi, { timeout: "2s" }, (agent) => {
		agent.followUp(peer);
		other.steer(peer);
	});
	expect(waited).toContain("time ran out");
});

test("jobs and alarms survive a reload and still report", async () => {
	const before = load();
	await before.emit("session_start");
	await before.call("job_start", { type: "task", name: "t", command: "sleep 2; echo survived" });
	await before.call("alarm", { in: "2s", note: "look at it" });
	await before.emit("session_shutdown", { reason: "reload" });
	open.length = 0;
	const after = load(before.sessionId);
	await after.emit("session_start", { reason: "reload" });
	await until(() => after.messages.join().includes("exited 0") && after.messages.join().includes("look at it"));
	expect(after.messages.join()).toContain("survived");
	expect(before.messages).toEqual([]);
});

test("a time limit stops the whole job", async () => {
	const pi = load();
	await pi.emit("session_start");
	await pi.call("job_start", { type: "task", name: "t", command: "sleep 61.5 & sleep 61.5", for: "1s" });
	await until(() => pi.messages.length > 0);
	expect(pi.messages[0]).toContain("time limit reached");
	expect(spawnSync("pgrep", ["-f", "sleep 61.5"]).status).toBe(1);
});

test("quitting stops jobs", async () => {
	const pi = load();
	await pi.emit("session_start");
	await pi.call("job_start", { type: "task", name: "t", command: "sleep 62.5" });
	await pi.emit("session_shutdown", { reason: "quit" });
	expect(spawnSync("pgrep", ["-f", "sleep 62.5"]).status).toBe(1);
});

test("the same command launches with the same text, so an approval is remembered", async () => {
	const seen: string[] = [];
	const pi = load(undefined, (command) => void seen.push(command));
	await pi.emit("session_start");
	const command = "echo hi";
	await pi.call("job_start", { type: "task", name: "a", command });
	await pi.call("job_start", { type: "task", name: "b", command });
	await pi.call("job_start", { type: "task", name: "c", command, cwd: "/" });
	expect(seen[0]).toBe(seen[1]!);
	expect(seen[0]).not.toBe(seen[2]!);
	await until(() => pi.messages.join().split("exited 0").length === 4);
	const logs = (await pi.call("job_list")).match(/log: .*/g)!;
	expect(new Set(logs).size).toBe(3);
});

test("a command blocked for bash is not started, and the check sees it", async () => {
	const pi = load(undefined, (command) => (command.includes("\nrm -rf /x\n") ? "Blocked: rm" : undefined));
	await pi.emit("session_start");
	expect(pi.call("job_start", { type: "task", name: "t", command: "rm -rf /x" })).rejects.toThrow("Blocked: rm");
	expect(await pi.call("job_list")).toBe("No jobs or alarms.");
});
