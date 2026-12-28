import { execFile, execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Job {
	id: string;
	name: string;
	type: "task" | "service";
	command: string;
	cwd: string;
	dir: string;
	pid: number;
	/** The shell bash ran the launcher in. It leads the process group everything in the job belongs to. */
	pgid: number;
	started: number;
	/** When the job is stopped, if it has a time limit. */
	deadline?: number;
	readyPattern?: string;
	ready?: boolean;
	ports: number[];
	status: "running" | "exited" | "stopped" | "lost";
	exitCode?: number;
	ended?: number;
	/** Why we stopped it. */
	stopReason?: string;
}

export interface Alarm {
	id: string;
	at: number;
	note: string;
}

export interface State {
	next: number;
	jobs: Job[];
	alarms: Alarm[];
}

const TAIL_BYTES = 4000;

export function loadState(root: string): State {
	try {
		return JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
	} catch {
		return { next: 1, jobs: [], alarms: [] };
	}
}

export function saveState(root: string, state: State) {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const file = join(root, "state.json");
	writeFileSync(`${file}.tmp`, JSON.stringify(state));
	renameSync(`${file}.tmp`, file);
}

export function parseDuration(text: string): number {
	const parts = [...text.trim().matchAll(/(\d+(?:\.\d+)?)\s*(s|m|h|d)/g)];
	if (!parts.length || parts.map((p) => p[0]).join("").replace(/\s/g, "") !== text.replace(/\s/g, "")) {
		throw new Error(`Invalid duration "${text}". Use forms like 30s, 10m, 2h or 1h30m.`);
	}
	const unit: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
	const ms = parts.reduce((sum, p) => sum + Number(p[1]) * unit[p[2]!]!, 0);
	if (ms <= 0) throw new Error("Duration must be longer than zero.");
	return ms;
}

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Detaches the command so bash returns at once: no tool timeout reaches the job, and it outlives /reload.
 * The command is included as is, not quoted, so extensions that check bash commands still see it.
 * The same command gives the same text for the whole session, so an approval for it is remembered:
 * that is why the script makes the job's directory itself.
 */
export function launcher(command: string, cwd: string, root: string): string {
	return [
		`__pi_job=$(mktemp -d ${quote(join(root, "job.XXXXXX"))}) || exit 1`,
		"{ (",
		`cd ${quote(cwd)} || exit 1`,
		"export PYTHONUNBUFFERED=1",
		command,
		') >"$__pi_job/log" 2>&1 </dev/null; echo $? >"$__pi_job/exit"; } >/dev/null 2>&1 &',
		'echo "job-pid=$! job-pgid=$$ job-dir=$__pi_job"',
	].join("\n");
}

export function parseLaunch(output: string): { pid: number; pgid: number; dir: string } | undefined {
	const m = /job-pid=(\d+) job-pgid=(\d+) job-dir=(.+)/.exec(output);
	return m ? { pid: Number(m[1]), pgid: Number(m[2]), dir: m[3]!.trim() } : undefined;
}

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** After a restart the pid may belong to something else; the job's own shell has the session's directory in its command line. */
export function isOurs(job: Job): boolean {
	try {
		const [, pgid, command] = /^\s*(\d+)\s+([\s\S]*)$/.exec(
			execFileSync("ps", ["-ww", "-o", "pgid=,command=", "-p", String(job.pid)], { encoding: "utf8" }),
		)!;
		return Number(pgid) === job.pgid && command!.includes(dirname(job.dir));
	} catch {
		return false;
	}
}

export function readExit(job: Job): number | undefined {
	const file = join(job.dir, "exit");
	if (!existsSync(file)) return undefined;
	const text = readFileSync(file, "utf8").trim();
	return text === "" ? undefined : Number(text);
}

/** Signals the whole group; the job's shell alone if the group is already gone. */
export function signal(job: Job, sig: NodeJS.Signals) {
	for (const target of [-job.pgid, job.pid]) {
		try {
			process.kill(target, sig);
			return;
		} catch {}
	}
}

export function groupAlive(job: Job): boolean {
	return alive(-job.pgid);
}

export function readTail(job: Job, lines = 20, bytes = TAIL_BYTES): string {
	let fd: number;
	try {
		fd = openSync(join(job.dir, "log"), "r");
	} catch {
		return "";
	}
	try {
		const size = fstatSync(fd).size;
		const length = Math.min(size, bytes);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return buffer
			.toString("utf8")
			.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
			.split("\n")
			.map((line) => line.replace(/\r$/, "").split("\r").at(-1)!)
			.join("\n")
			.trimEnd()
			.split("\n")
			.slice(-lines)
			.join("\n");
	} finally {
		closeSync(fd);
	}
}

export function listeningPorts(job: Job): Promise<number[]> {
	return new Promise((resolve) => {
		execFile("lsof", ["-nP", "-a", "-g", String(job.pgid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { timeout: 5000 }, (_err, stdout) => {
			const ports = [...String(stdout).matchAll(/^n.*:(\d+)$/gm)].map((m) => Number(m[1]));
			resolve([...new Set(ports)].sort((a, b) => a - b));
		});
	});
}

export function describe(job: Job, now = Date.now()): string {
	const status =
		job.status === "exited" ? `exited ${job.exitCode}`
		: job.status === "stopped" ? `stopped${job.stopReason ? ` (${job.stopReason})` : ""}`
		: job.status === "lost" ? "ended without an exit code"
		: job.type === "service" ? (job.ready ? "ready" : "starting")
		: "running";
	const facts = [
		`${job.id} ${job.name}`,
		job.type,
		status,
		formatDuration((job.ended ?? now) - job.started),
		...(job.ports.length ? [`port ${job.ports.join(", ")}`] : []),
		...(job.status === "running" && job.deadline ? [`stops in ${formatDuration(job.deadline - now)}`] : []),
	];
	return facts.join(" · ");
}

export function details(job: Job): string {
	return `${describe(job)}\n  command: ${job.command}\n  cwd: ${job.cwd}\n  pid: ${job.pid}\n  log: ${join(job.dir, "log")}`;
}
