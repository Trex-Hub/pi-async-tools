# Async and parallel tool calling in pi: synthesis

Inputs:
- `01-pi-tool-execution-internals.md`: how pi 1.10.0 runs tool calls today, with code references.
- `02-harness-survey.md`: Codex CLI, OpenCode, Gemini CLI, Claude Code, Goose, LLMCompiler, AsyncLM, with
  code references and a pattern catalogue (P1–P12).

## 1. The core idea, provider-neutral

A tool call is a *promise*. Classic agent loops `await` every promise before the next model request.
"Async" means the harness can **resolve the call early with a handle** and **deliver the real value later**
at a safe point in the conversation. "Parallel" means **several promises in flight at once** without corrupting
shared state.

Both rest on four harness decisions:

| Decision | Question | Options seen in the wild |
|---|---|---|
| **Detach** | When does a call stop blocking the turn? | Explicit flag (P2), auto after timeout/yield (P1), user key (Ctrl+B) |
| **Deliver** | How does the outcome reach the model? | Poll tool (P3), message injected at a boundary (P4), mid-generation interrupt (P10) |
| **Wait** | What does the model do with nothing to do? | End the turn and get woken (P4), block on a wait tool that input interrupts (P5) |
| **Isolate** | How do concurrent calls not trample each other? | Read/write classes (P7), per-path locks (P8), dependency declarations (P9), stale-result marking (new, §4) |

The field converged on **P1 + P2 for detach, P4 for delivery, P5 for waiting, and P7/P8 for isolation.**
Polling (P3) is being removed (Claude Code dropped `TaskOutput`; OpenCode prompts say "DO NOT poll").
Interrupts mid-generation (P10) need model training and break the prompt cache, so they are out of scope.

## 2. Where pi stands

| Pattern | Pi today |
|---|---|
| P1 auto-background | No. `bash` blocks until done or its timeout kills it. (`pi-background` adds `bg_run`, shell only.) |
| P2 background flag | Only via third-party shell extensions or `pi-async-tools`' wrapper tool. |
| P3 poll | Via extensions (`bg_status`). |
| P4 inject at boundary | **Yes, primitive exists**: `pi.sendMessage({..}, {deliverAs: "steer", triggerTurn: true})` injects after the current batch and wakes an idle session. |
| P5 interruptible wait | No. Buildable: race jobs vs the `input` event vs a cap. |
| P6 streaming execution | No. Execution starts after the full message (`agent-loop.js:146→170`). Core change. |
| P7 read/write classes | No. Any `executionMode: "sequential"` tool serialises the **whole** batch (`agent-loop.js:374`). Core change. |
| P8 per-path locks | Partial: `edit`/`write` share `withFileMutationQueue`. `bash` is not covered. |
| P11 fail-fast | No. Also, preparation (permission prompts) is serial before any call runs (`agent-loop.js:414-449`). |
| P12 lifecycle | `agent_before_settle` can hold headless runs; `session_shutdown` for cleanup; `appendEntry` for durability. |

The **barrier** (`Promise.all`, `agent-loop.js:450`) is the root problem: one slow call holds every finished
result hostage and blocks user steering. Every harness has this barrier too. They escape it the same way:
**make slow calls stop being slow** (P1/P2) rather than remove the barrier.

## 3. Recommended design for pi

### Layer A: extension only (works in TUI, RPC, JSON, print; any model)

1. **Universal detach (P1 + P2), without a wrapper tool.**
   Override tools by name (pi allows replacing built-ins and inherits their renderers,
   `docs/extensions.md:2389`). Each wrapped tool gets an optional `background: boolean` and the harness applies a
   per-tool *yield deadline* (e.g. bash 30 s, subagent 5 s). When the deadline passes, `execute()` resolves with
   `{job: "job-7", status: "running", output so far}` and the underlying promise moves to a job registry.
   This fixes `pi-async-tools`' main weakness: the model no longer has to predict slowness and wrap calls in
   `async({tool, args})` with untyped args.
   - Unknown-side-effect caveat from Claude Code: state changes like `cd` in a detached shell are lost; say so in
     the running result.
   - Non-built-in extension tools can't be overridden generically; offer them via a `ctx.executeTool()`-based
     `async` tool as fallback.

2. **Delivery at the next boundary (P4) with job-id envelopes.**
   `deliverAs: "steer"` (not `followUp`): the result lands after the current batch, mid-chain. Coalesce
   everything finished between two model requests into **one** message. Label it as an automated event, not user
   input (Claude Code wording), and wrap tool output as untrusted data.

3. **Interruptible `wait` (P5).**
   `wait({ jobs?: string[], any?: boolean, timeout_s })` resolves on: a job finishing, the `input` event (user
   typed), or the cap. Return *why* it woke. If the result is returned inline by `wait`, **cancel the queued copy**
   (OpenCode's exactly-once `consume`), otherwise the model sees it twice.

4. **Progress, on request only.**
   Keep `onUpdate` output in the job's ring buffer. A `job_output(id, tail)` read is fine, but default to
   push-on-completion. Optional digest pushes for very long jobs (training: "epoch 3/10, loss 0.42"), rate-limited.

5. **Stale-result marking (new; none of the surveyed harnesses do this).**
   Keep a **workspace generation counter**, bumped on every `edit`/`write` (via `tool_result`) and per path.
   Record it when a job starts. On delivery, annotate: *"Started before 3 edits (src/a.ts, src/b.ts). Result may
   not reflect current code."* This is the cheapest answer to "keeping things in sync" when tests run in the
   background while the agent keeps editing.

6. **Lifecycle and modes (P12).**
   - TUI/RPC: `triggerTurn` wakes the idle session. RPC clients see extra `agent_start…agent_settled` cycles they
     didn't ask for; document it, and emit a custom event so clients can tell.
   - Print/JSON: hold in `agent_before_settle` until jobs finish, with a ceiling (Claude Code: 10 min idle cap),
     then one more turn with the outcomes.
   - Durability: long jobs (finetuning) run as detached processes, logged to files; job records go into
     `pi.appendEntry()` and are re-attached on `session_start` (OpenCode's takeover). In-process promises
     (subagents, web fetches) die with the process; say so on resume.
   - Caps and reaping: max concurrent jobs, output caps, kill-on-exit vs. survive-exit per job.

### Layer B: core changes to `pi-agent-core` (upstream PRs)

Ordered by value / risk:

1. **Concurrency classes instead of whole-batch downgrade (P7).** Treat `executionMode: "sequential"` (or
   `annotations.readOnlyHint === false`) as an *exclusive* lock and everything else as *shared*, Codex-style
   `RwLock`. Today one sequential tool serialises ten reads.
2. **Start each call once it is prepared**, instead of preparing all then running all. A permission prompt on
   call 3 should not delay call 1.
3. **Per-path locks for `bash` writes are infeasible**; instead classify `bash` as exclusive w.r.t. `edit`/`write`
   (Claude Code treats Bash as a write).
4. **Per-call abort signal** so one call can be cancelled or detached without aborting the run.
5. **Streaming execution (P6)** behind a setting, for read-only tools only, results still in emission order
   (Codex `FuturesOrdered`). Biggest latency win, biggest risk (call runs before the message is final).
6. **Release on steer**: when the user steers during a long batch, auto-detach the remaining calls (P1 triggered
   by input) so the steer is seen at once. `pi-bash-yield` does this for bash only.

## 4. Open questions

- Should detached results be delivered as `custom` messages (user-role) or could pi add a provider-neutral
  "late tool result" message type that each provider adapter renders (Anthropic: native `tool_result` with
  `status`; others: text)? This is the only way to stop raising tool output to user authority.
- What yield deadline per tool? Codex uses 10 s (makes models poll); OpenCode/Claude Code use 2 min (wastes time).
  Likely per-tool, and shorter when the model has other work queued.
- Should the model be allowed to `edit` while a job that reads the same files is running, or should starting a
  job take a *read lease* that edits must respect? (Stronger than §3.5 marking; costs parallelism.)
- How should compaction treat running jobs? The job's start call may be summarised away; the envelope must
  carry enough context (command, args, start time) to stand alone.
