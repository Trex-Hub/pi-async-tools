# How coding-agent harnesses run tool calls in parallel and in the background

**Sources.** I read shallow clones in `/tmp/harness-research/` at these commits:

| Harness | Commit |
|---|---|
| openai/codex | `8aedba0c` |
| sst/opencode | `9500b039` |
| google-gemini/gemini-cli | `84cf74b1` |
| block/goose | `d7dcf763` |

For Claude Code I used the official docs at `code.claude.com/docs/en/*.md`. Paths below are relative to each repo root.

**What changed since older write-ups:**
- OpenCode's HEAD has been rewritten into an Effect-based `packages/core`. The older `packages/opencode/src/tool/*` layout is gone, so I did not analyse it.
- Gemini CLI's `CoreToolScheduler` has been replaced by `packages/core/src/scheduler/scheduler.ts`.
- Goose has **removed** background subagents.

All four repos and the Claude Code docs were reachable, so I did not fall back to Aider or Cline.

**Contrast with provider-native async.** Anthropic's provider-side async tools (`status: "running"`) keep the job inside the model API protocol. Every design below lives entirely in the harness and works with any model.

---

## 1. OpenAI Codex CLI (`codex-rs`)

### 1.1 When tool calls start: as each call finishes streaming
- Codex reads the model's response as a stream. Each finished call item is handed to `handle_output_item_done` (`core/src/stream_events_utils.rs:357`). That function immediately calls `runtime.handle_tool_call(call, cancellation_token)` (`stream_events_utils.rs:~392`).
- `ToolCallRuntime::handle_tool_call_with_source` then starts the call as a separate async task (`tokio::spawn`, `core/src/tools/parallel.rs:325`).
- The running call goes into a `FuturesOrdered` queue, `in_flight.push_back(tool)` (`core/src/session/turn.rs:3376`, `:3729`). So a call starts while the model is still writing the rest of its message.
- This is configurable. `ResponseProcessMode::Streaming` is the default and is documented as *"Process items as they arrive. A tool can start before its response is complete."* The alternative is `AfterCompleteResponse` (`config/src/config_toml.rs:753-760`).

### 1.2 Parallelism policy: a per-tool flag plus a read/write lock
- `ToolCallRuntime` holds `parallel_execution: Arc<RwLock<()>>` (`parallel.rs:59`). Every call takes this lock before running (`parallel.rs:347-357`):
  ```rust
  let guard = if supports_parallel { Either::Left(lock.read()...await) }
              else { Either::Right(lock.write()...await) };
  ```
  Tools that are safe to run together share the lock. A tool that is not safe gets it exclusively and runs alone.
- The flag is `ToolExecutor::supports_parallel_tool_calls()`, which defaults to `false` (`tools/src/tool_executor.rs:135-137`).
  - It is `true` for `exec_command` and `write_stdin` (`handlers/unified_exec/exec_command.rs:172`, `write_stdin.rs:58`), `view_image`, dynamic tools, and others.
  - `apply_patch` keeps the default `false`, so edits run exclusively.
- MCP tools run in parallel if the server declares it, or if the tool's `readOnlyHint` annotation is set (`handlers/mcp.rs:197-209`).
- **Barrier.** Results are collected in the order the model issued the calls, not the order they finish. After the stream ends, `drain_in_flight` waits for everything in the queue (`turn.rs:4201-4218`, `:3207`). The next request to the model is sent only after **all** calls are done.
- Cancellation is checked while a call waits for the lock (`.or_cancel_tool`). Once a call has started, it is aborted unless the tool says it finishes on its own after cancellation (`parallel.rs:440-460`).

### 1.3 Background work: "unified exec" sessions that yield
- `exec_command` is described as *"Runs a command in a PTY, returning output or a session ID for ongoing interaction."* It takes `yield_time_ms`, documented as *"Defaults to 10000 ms; effective range is 250-30000 ms"* (`handlers/shell_spec.rs:36-61`, `:92-100`).
- If the command is still running when that time is up, the call returns its output so far plus `session_id` (output schema at `shell_spec.rs:205-235`). The rendered header reads `Process running with session ID {id}` (`tools/context.rs:630-636`). This is **auto-background after a yield**.
- `write_stdin(session_id, chars, yield_time_ms)` does two jobs. It sends input to the process, and called with an **empty** `chars` it acts as a poll: *"Non-empty writes default to 250 ms…; empty polls wait 5000-300000 ms"* (`shell_spec.rs:105-150`). This is a **job handle plus a polling tool**.
- Limits (`core/src/unified_exec/mod.rs:70-79`):

  | Constant | Value |
  |---|---|
  | `MIN_YIELD_TIME_MS` | 250 |
  | `MAX_YIELD_TIME_MS` | 30 000 |
  | `MIN_EMPTY_YIELD_TIME_MS` | 5 000 |
  | `DEFAULT_MAX_BACKGROUND_TERMINAL_TIMEOUT_MS` | 300 000 |
  | `MAX_UNIFIED_EXEC_PROCESSES` | 64 |

  The 5-minute poll ceiling can be changed with the config key `background_terminal_max_timeout` (`config/mod.rs:1231-1233`).
- **Pruning when the cap is hit.** The 8 most recently used sessions are protected. Codex removes the least recently used *exited* session first, then the least recently used live one. It never removes a session while `write_stdin` holds its interaction lock (`unified_exec/process_manager.rs:1830-1900`).
- **How the model learns a process finished.** I found no message injected into the model's context when a background process exits. The process watcher only sends UI events (`ExecCommandEnd`, `unified_exec/async_watcher.rs:129-200`). The model finds out by polling: `Process exited with code N` appears in a later `write_stdin` result.
- **Cleanup.**
  - The user can kill every background terminal with `/stop`, which has the alias `/clean` (`tui/src/slash_command.rs:82`; `Op::CleanBackgroundTerminals` → `terminate_all_processes(graceful=true)`, `session/handlers.rs:167-168`, `tasks/mod.rs:1037-1041`).
  - Session shutdown runs `terminate_all_processes(false)` (`session/handlers.rs:559-562`).

### 1.4 Waiting
- There is a `clock.sleep(duration_ms)` tool, capped at 12 hours (`handlers/sleep.rs:29`). Its description says *"The sleep ends early when new input arrives for the active turn."* The code races the timer against `subscribe_input_activity` (`sleep.rs:52`, `:108-125`). This is a **blocking wait that user input can interrupt**.
- Multi-agent `wait_agent`:
  - The v2 description: *"Wait for a mailbox update from any live agent… The wait also ends early when new user input is steered into the active turn"* (`handlers/multi_agents_spec.rs:324-333`).
  - Timeouts: `DEFAULT_WAIT_TIMEOUT_MS = 30_000` (`multi_agents_common.rs:23-25`).
  - The v1 description says completion *also* arrives as a notification message (`multi_agents_spec.rs:314`).
- Agent messages ("mail") can cut a sampling pass short so they are delivered (`should_preempt_sampling_for_mail`, `session/input_queue.rs:590-607`). An under-development flag, `WakeOnAgentMessages`, lets such a message wake an idle session (`features/src/lib.rs:309-310`, `:2061-2065`, off by default).
- **Code Mode** (experimental) applies the same yield pattern to a JavaScript cell. `exec` takes `yield_time_ms` and returns a `cell_id`. The `wait` tool resumes the cell and accepts `terminate: true`. Inside the cell, `yield_control()` pushes partial output out early and `notify()` injects extra output for the current call (`code-mode-protocol/src/description.rs:38-63`).

---

## 2. OpenCode (`sst/opencode`, `packages/core`)

### 2.1 When tool calls start: on each call's `tool-call` stream event
The step runner consumes the provider stream. On every `event.type === "tool-call"`, it starts `executeTool(event, cancel)` as a separate task with `Effect.forkScoped`, while the stream keeps going (`core/src/session/runner/step.ts:145-186`). The comment says *"A local execution starts only after its Tool.Called publication completes."*

### 2.2 Parallelism policy: everything in parallel, with per-file locks
- There is no concurrency class or cap. The system prompt tells the model: *"Run independent tool calls in parallel. They run at the same time, so they can't depend on each other."* (`session/system-prompt.ts:5-6`).
- **Barrier with fail-fast.** The step races `Fiber.awaitAll(fibers)` against "the first fiber that fails". A failure, such as a declined permission, triggers `stopTools`, which stops the sibling calls (`step.ts:213-234`). The comment: *"Waiting for every tool hides a failure behind a sibling that keeps running…"*
- **Per-path locks.** `FileMutation.withLock(targets)` resolves each target path, removes duplicates, **sorts** them so locks are always taken in the same order (which avoids deadlock), and nests a keyed mutex per path (`file-mutation.ts:101-127`). The doc comment adds: *"serializes cooperating OpenCode changes; external writes can still race."*
  - Edit locks its path (`tool/plugin/edit.ts:387`).
  - Patch locks every hunk path *and* move target *"before any path resolves"* (`tool/plugin/patch.ts:80-87`, `:296`).

### 2.3 Background work: a durable job registry with three entry points
- `Job` is a process-local registry backed by a SQLite `job` table, which holds *"backgrounded work until its completion notification is admitted"* (`core/src/job.ts:336-338`). A job's status is one of `running|completed|error|cancelled`, and each job carries a `notificationID` (`job.ts:38-48`).
- **Explicit flag.** The shell tool takes `background: true` (`tool/plugin/shell.ts:102`).
- **Auto-background after a timeout.** The foreground wait defaults to 2 minutes and is capped at 10 (`DEFAULT_TIMEOUT_MS`, `MAX_TIMEOUT_MS`, `shell.ts:36-37`). The parameter description says *"After that, the command moves to the background and you will be notified when it finishes"* (`shell.ts:99-101`). In code, `jobs.block(...)` is wrapped in `Effect.timeoutOption`, and on timeout it calls `jobs.background(job.id)` (`shell.ts:804-823`). Code Mode is the exception: there a timeout kills the command instead (`shell.ts:38-40`).
- **User-triggered.** `Session.background` calls `jobs.backgroundAll({sessionID})` and adds a synthetic message: *"User requested that active blocking work be moved to the background… Do not wait, sleep, poll… until a later completion notification is added"* (`core/src/session.ts:572-590`).
- **Subagents always run in the background.** The tool returns a `sessionID`, and *"you receive a `<background-result kind="subagent">` message each time the child goes idle"* (`tool/plugin/subagent.ts:21-30`, `:58-64`).

### 2.4 How results come back: an injected message at the next step boundary
- `notify` waits for the job, then calls `sessions.synthetic({ id: notificationID, ..., ShellResult.notification({jobID, shellID, command, state, text, output}) })` (`shell.ts:249-299`).
- The result is wrapped as `<background-result …>` (`session/background-result.ts:3-4`).
- `synthetic` defaults to `delivery: "steer"`. Unless `resume === false`, it **wakes** the session with `poke` (`session/synthetic.ts:31-50`).
- A steer is delivered at the next step boundary even if the agent is mid-task. Queued input waits until the session is idle (`session/inbox.ts:54-59`).
- The wake-up state is stored durably, so a crash leaves either a claimed drain or a pending wake that is redone on restart (`session/doorbell.ts:9-28`).
- The prompt tells the model **not to poll**: *"If you have nothing else to do, end your response; you will be resumed automatically when the command finishes."* (`shell.ts:44-51`).

### 2.5 Waiting
- The `wait` tool is offered only behind flags (`tool/wait-guidance.ts:3-6`). Its description: *"Pause until a background job you started finishes… returns… when a user message or automation arrives… After about 4.5 minutes it returns with the jobs still running"* (`tool/plugin/wait.ts:32-33`).
- It races any job finishing, any inbox arrival, and the time cap (`wait.ts:238-247`). A user message wakes it early, with reason `user_message` (`wait.ts:57-64`, `:189-191`, `:294-295`).
- **Duplicate-result guard.** Before blocking, `wait` collects queued `<background-result>` messages for this session and **cancels the queued copies**, *"so the same result does not arrive a second time"* (`wait.ts:193-224`). Jobs are *consumed* exactly once (`job.ts` `consume`).
- **Cancellation.** A user stop sends `shell.stop(id, "killed")` and waits `INTERRUPT_WAIT = "500 millis"` for output (`shell.ts:42`, `:541-545`).
- **Restarts.** A server restart moves a waited command to the background and drops its timeout deadline (`core/src/shell.ts:99-100`). Running commands are taken over by the next server process (`step.ts:241-243`).

---

## 3. Gemini CLI

### 3.1 When tool calls start: after the full model turn
`useGeminiStream` collects `ToolCallRequest` events into an array during the stream (`packages/cli/src/ui/hooks/useGeminiStream.ts:1708-1711`). Only after the stream loop finishes does it call `scheduleToolCalls(toolCallRequests, signal)` and await it (`:1789-1798`).

### 3.2 Parallelism policy: parallel by default, with model-controlled ordering
- `isParallelizable(request)` (`packages/core/src/utils/tool-utils.ts:29-41`):
  - Returns false for `update_topic` and for `EDIT_TOOL_NAMES = {edit, write_file}` (`tools/tool-names.ts:167`).
  - Otherwise returns `!args.wait_for_previous`.
- Every tool schema gets a `wait_for_previous: boolean` parameter: *"Set to true to wait for all previously requested tools in this turn to complete before starting"* (`tools/tools.ts:546-575`). The system prompt tells the model to set it for dependent calls (`prompts/snippets.ts:426`).
- **Scheduling algorithm** (`scheduler/scheduler.ts:513-600`). The scheduler takes the next call from the queue. If that call can run in parallel, it also takes every *contiguous* following call that can. It runs approvals for the group together, then runs them with `Promise.all`, but only when **all** active calls are ready (`allReady`, `:583-590`). A call that can't run in parallel forms a group of one. In effect, the queue is split into contiguous groups at each serial call, and each group finishes before the next starts.
- Topic updates are sorted to the front of the batch (`scheduler.ts:380-385`).
- **Barrier.** The tool responses go back to the model only after the whole batch completes.

### 3.3 Background work
- **Explicit flag.** The shell tool takes `is_background`, described as *"started, allowed to run for a brief moment to check for immediate errors, and then moved to the background"* (`tools/definitions/dynamic-declaration-helpers.ts:113-117`). After `delay_ms` (default `BACKGROUND_DELAY_MS = 200`, `tools/shell.ts:93-94`), `ShellExecutionService.background(pid, …)` is called. The model receives `Command is running in background. PID: … Initial output:` (`shell.ts:1021-1078`).
- **User-triggered.** The user can press Ctrl+B on a foreground command. The model then sees `Command moved to background (PID: …)` (`shell.ts:1153-1154`).
- **Polling tools.** `list_background_processes` and `read_background_output(pid, lines, delay_ms)` read a per-PID log file (`tools/shellBackgroundTools.ts:79`, `:257-290`).
- **Completion notice.** The `shellBackgroundCompletionBehavior` setting is one of `'silent' | 'inject' | 'notify'`, default `silent` (`packages/cli/src/config/settingsSchema.ts:1635-1642`; `core/src/config/config.ts:1289-1294`).
  - `inject` produces `[Background command completed … Output saved to …]` plus up to 5000 characters of output (`services/shellExecutionService.ts:415-430`).
  - The notice goes through `InjectionService.addInjection(text, 'background_completion')`, which is the same channel as user "steering" input (`config/injectionService.ts:8-15`, `:44-63`).
- **How the injected notice reaches the model** (`ui/AppContainer.tsx:1420-1432`):
  - If a turn is running, the notice is held as a "hint" and prepended to the **next batch of tool responses** (`useGeminiStream.ts:2377-2384`).
  - If the CLI is idle and model steering is enabled, it is submitted as a new query (`AppContainer.tsx:2679-2695`).

---

## 4. Claude Code (from the docs; closed source)

**Parallelism.** *"Read-only tools (like `Read`, `Glob`, `Grep`, and MCP tools marked as read-only) can run concurrently. Tools that modify state (like `Edit`, `Write`, and `Bash`) run sequentially."* Custom tools default to sequential and opt in with `readOnlyHint` (`agent-sdk/agent-loop.md:192-196`; `agent-sdk/custom-tools.md:339-344`). There is an optional cap, `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY` (`env-vars.md:365`). The docs do not say whether calls start during streaming.

**Background bash.**
- **Explicit flag.** `run_in_background: true` returns a task ID. Output is streamed to a file, and Claude reads it with `Read` (`tools-reference.md:196-198`; `interactive-mode.md:317-330`). `TaskOutput` was **removed in v2.1.277** in favour of reading the file; `TaskStop` stops tasks (`tools-reference.md:73-74`).
- **Auto-background on timeout.** The foreground default is 2 minutes, with a 10-minute ceiling (`BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS`). The result says `Command did not complete within its 120s timeout and was moved to the background`, with the ID and output path. A background subagent's commands can move after 180 s. A `cd` inside a moved command is explicitly not carried over (`tools-reference.md:170-180`, `:228-238`).
- **User-triggered.** Ctrl+B (`interactive-mode.md:37`, `:324`).
- **Time limits.**
  - Interactive sessions have none.
  - Unattended runs: 30 minutes, or the `timeout` passed, up to a 2-hour maximum. In a `-p` text-prompt run, the default is 10 minutes.
  - A stopped command produces the notice `Background command "<description>" was stopped after reaching its background time limit` (`tools-reference.md:206-226`).
- **Monitor tool.** Runs a command or WebSocket in the background and *"feeds each output line back to Claude… mid-conversation"* (`tools-reference.md:49`, `:392-408`).

**Background subagents.**
- Subagents spawned from the main conversation start in the background by default. Their results arrive *"as a completion notification in a later turn"*, *"marked as an automated event rather than a message from you"* (`sub-agents.md:952-996`, `:1043`).
- Permission prompts surface in the main session, and Esc denies a single call.
- At least 20 subagents can run at once; the limit is set with `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` (`sub-agents.md:1123-1127`).

**Exit and headless behaviour.**
- Background tasks are cleaned up on exit, including processes detached with `setsid`.
- Memory-pressure reaping applies only after 30 minutes idle (`interactive-mode.md:330-340`).
- `claude -p` stays open after the turn to wait for background work, then *"takes one more turn with the outcome"*. A 10-minute idle cap (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`) does not apply while a main-conversation command is still running (`headless.md:85-105`).
- `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` turns all of this off (`tools-reference.md:232`).

---

## 5. Goose (`block/goose`)

- **When tool calls start: after the full message.** A state-machine operation reads pending tool requests from the saved conversation, prepares them, and calls `self.execution.run(calls, …)` (`crates/goose/src/agents/state_machine/ops_platform_extensions.rs:111-138`).
- **Policy: everything in parallel, with a full barrier.** `ToolCallBatch` *"Runs one model turn's tool calls concurrently"*. It merges every call's stream with `futures::stream::select_all` and forwards MCP notifications and approval requests as they arrive (`crates/oi-kit-agent/src/mcp/batch.rs:39-94`). Each result is recorded *"the moment it finishes, so a cancelled turn can still persist what completed"*, with duplicates suppressed by request ID (`batch.rs:23-36`). There are no read/write classes and no locks.
- **Background work: removed.** A comment notes the code *"Predates background subagents' removal"* (`state_machine/ops_subagent.rs:15-17`). The `delegate` tool is now foreground-only: *"You get a delegate's result back once it finishes"*. Conflicts are handled only by prompt guidance: *"partition files strictly – no two delegates touch the same file"* (`platform_extensions/summon.rs:530-543`).
- **Shell.** Uses a plain timeout plus an output-drain timeout, so the shell tool doesn't hang on a process the command itself put in the background with `&` (`platform_extensions/developer/shell.rs:578-597`).

---

## 6. Research and framework ideas

- **LLMCompiler** (arXiv 2312.04511):
  - Three parts: a Planner that emits a DAG of tasks with `$1`-style placeholders, a Task Fetching Unit that dispatches tasks once their dependencies resolve and substitutes the placeholders, and an Executor that runs them in parallel.
  - Tasks are streamed from the planner, so execution overlaps planning; streaming alone gives up to 1.3× on ParallelQA.
  - Headline results: up to 3.7× lower latency, 6.7× lower cost, and about 9% higher accuracy than ReAct.
  - Dependencies are *explicit in the plan* rather than inferred by the harness. Gemini's `wait_for_previous` is a degenerate one-edge version of this.
- **AsyncLM** (arXiv 2412.07017):
  - Calls are non-blocking. The model emits `[CALL] … [END]`, and completions are injected into the token stream as `[INTR] id [HEAD] value [END]`.
  - Interrupts never land inside a call that is still being generated. A token monitor (a finite-state machine) forbids the model from producing `[INTR]` itself, so interrupts can't be hallucinated.
  - The model emits `[TRAP]` to pause when it has nothing else to do.
  - Fine-tuning teaches the model these interrupt semantics. On BFCL tasks, end-to-end latency drops 1.6–5.4×.
  - Over chat APIs, an interrupt is emulated by abandoning the stream and sending a new request (§5.5).
  - This is the only design here that injects results *in the middle of generation*.
- **OpenAI `parallel_tool_calls`.** This only controls whether the model *may emit* several calls; `false` means *"exactly zero or one tool is called"* (platform.openai.com function-calling guide). Codex passes it through (`core/src/client.rs:1530`) but decides scheduling itself.
- **LangGraph.** Uses Pregel-style super-steps: nodes in the same super-step run in parallel, and `Send(node, state)` fans out work at runtime (map-reduce). Reducers merge concurrent writes, and checkpoints are taken at super-step boundaries (docs.langchain.com `oss/python/langgraph/graph-api.md` §Super-steps, §Send).
- **Vercel AI SDK.** Runs tool calls from one step concurrently by default. `toolCallConcurrency: 1` runs them sequentially in the order generated. `onInputStart` and `onInputDelta` stream a tool's arguments as they are generated; the docs I fetched do not say execution starts before the step ends (ai-sdk.dev `tools-and-tool-calling.md` §Tool call execution concurrency, §Tool Input Lifecycle Hooks).

---

## 7. Comparison matrix

| | Codex | OpenCode | Gemini CLI | Claude Code | Goose |
|---|---|---|---|---|---|
| Calls start | as each call item completes (configurable) | on `tool-call` event, mid-stream | after the turn | not documented | after the message |
| Parallel policy | per-tool flag → read/write lock | all parallel | contiguous parallel groups; edits and `wait_for_previous` run serially | read-only parallel, writes sequential, optional cap | all parallel |
| Write protection | `apply_patch` exclusive | sorted per-path mutex | edit/write serial | writes sequential | prompt only |
| Barrier | all calls; results in emission order | all calls; first failure stops siblings | all calls | all calls (implied) | all calls |
| Detach mechanism | yield → `session_id` | `background:true`, timeout, user | `is_background`, Ctrl+B | flag, timeout, Ctrl+B, Monitor | none |
| Result delivery | poll via `write_stdin` | injected `<background-result>`, wakes idle session | optional injection at next continuation or new query | completion notification in a later turn | n/a |
| Wait primitive | `sleep` / `wait_agent`, interrupted by input | `wait` (about 4.5 min cap), interrupted by input | `read_background_output(delay_ms)` | headless waits after the turn | n/a |

---

## 8. Design patterns catalogue

| # | Pattern | Used by | Trade-offs |
|---|---|---|---|
| **P1** | **Auto-background after a timeout or yield.** A foreground call turns into a job once a deadline passes. | Codex (`yield_time_ms` → `session_id`), OpenCode (timeout → `jobs.background`), Claude Code (timeout → moved), Gemini (`is_background` promoted after 200 ms) | + The model never deadlocks on a slow call, and no foresight is needed. − Side effects keep running after the model thinks the call "returned"; for example, a `cd` in the moved command is lost (Claude Code states this). The deadline has to be tuned. Codex's short yield (10 s) makes the model poll; OpenCode's long timeout (2 min) wastes time on calls that will run long anyway. |
| **P2** | **Explicit background flag** on the tool. | Claude Code `run_in_background`, OpenCode `background`, Gemini `is_background`; subagents (Claude Code default, OpenCode always) | + Clear intent and immediate return. − The model has to predict how long the call will take, so it is usually paired with P1. |
| **P3** | **Job handle plus a polling or read tool.** | Codex `write_stdin` (empty = poll), Gemini `read_background_output` / `list_background_processes`, Claude Code `Read` on the output file (`TaskOutput` removed), Codex Code Mode `wait(cell_id)` | + Stateless and works without any notification support. − Costs tokens and model turns, and models over-poll. Both OpenCode and Claude Code moved away from it: Claude Code removed its dedicated output tool, and OpenCode's prompts say "DO NOT poll". |
| **P4** | **Completion injected as a message at a turn or step boundary**, usually with a job ID, and waking an idle session. | OpenCode (`synthetic` + wake-up, steer at step boundary), Claude Code (completion notification; headless takes "one more turn"), Gemini (`inject` hint prepended to the next tool-response batch, or a new query), Codex v1 `wait_agent` notification | + No polling, and the model can end its turn. − Needs dedup and ordering rules (OpenCode cancels queued copies when `wait` returns the result inline; exactly-once `consume`). Notices must be labelled as automated, not user input (Claude Code). Wake-ups need a cap in headless mode. Untrusted output enters the context. |
| **P5** | **Blocking wait with a cap that user input interrupts.** | Codex `sleep` (input ends it early) and `wait_agent` v2, OpenCode `wait` (≈4.5 min, wakes on job, user, or automation) | + The model can idle cheaply without ending its turn, and the user can still steer. − Several wake reasons must be reported (job, user, timeout). Holds a turn open. |
| **P6** | **Streaming execution:** start each call as soon as its arguments are complete. | Codex (`ResponseProcessMode::Streaming`), OpenCode (`forkScoped` on `tool-call`), LLMCompiler (streamed planner) | + Tool time overlaps generation time. − A call can run before the response is final (retries, moderation, the model "changing its mind"). Codex offers `AfterCompleteResponse` and keeps results in emission order (`FuturesOrdered`). Approvals become concurrent. |
| **P7** | **Concurrency classes:** read-only calls in parallel, writes serial (shared/exclusive). | Codex (`RwLock` keyed on `supports_parallel_tool_calls`, MCP `readOnlyHint`), Claude Code (`readOnlyHint`; Bash counts as a write), Gemini (edit/write serial) | + Simple and safe by default. − Coarse: two edits to *different* files still run one at a time, and `readOnlyHint` is advisory (Claude Code docs say so). Codex marks shell as parallel, which trusts the model on shell side effects. |
| **P8** | **Per-resource (per-path) locks**, taken in sorted order to avoid deadlock. | OpenCode (`FileMutation.withLock`, `KeyedMutex`) | + Maximum parallelism with no lost updates between the harness's own writes. − External writes (shell `sed`, other processes) can still race; OpenCode documents this. Paths must be resolved before execution. |
| **P9** | **Dependency planning (DAG or model-declared ordering).** | LLMCompiler (`$n` placeholders), Gemini (`wait_for_previous`, contiguous groups), LangGraph `Send` / super-steps, AI SDK `toolCallConcurrency: 1` | + Correct ordering inside a batch without extra round trips. − Depends on the model planning dependencies correctly, and Gemini's single-edge form can't express a true DAG. Codex Code Mode and OpenCode's Code Mode push this into a script (`Promise.allSettled`) instead. |
| **P10** | **Interrupt-style injection mid-generation.** | AsyncLM (`[INTR]`); partially Codex mailbox preemption (`should_preempt_sampling_for_mail`) and Claude Code Monitor ("mid-conversation") | + Lowest latency, and the model reacts to events in flight. − Needs fine-tuning or constrained decoding (protected sections, no hallucinated `[INTR]`). Over APIs it amounts to cancel-and-resample, which breaks the KV cache (AsyncLM §5.5). |
| **P11** | **Fail-fast barrier:** stop the other calls when one fails. | OpenCode (`step.ts:213-234`); Codex/Gemini cancellation cascades | + Avoids waiting on doomed siblings after a declined permission. − Can kill useful work. |
| **P12** | **Lifecycle limits and reaping** of background jobs. | Codex (64 processes, least-recently-used pruning that protects the 8 most recent, `/stop`), Claude Code (unattended 30 min / 2 h limits, 5 GB output kill, memory-pressure reap, cleanup on exit, headless 10-minute cap), OpenCode (SQLite-backed jobs that survive restart, retained output) | Required once P1/P2 exist. Choose between *kill on exit* (Claude Code, Codex) and *durable takeover* (OpenCode's daemon and restart path). |

**Overall trend.** The harnesses are moving from P3 (poll) to P4 (inject at a boundary) plus P5 (a blocking wait that user input interrupts). OpenCode's prompts tell the model *not* to poll, and Claude Code removed its `TaskOutput` polling tool. For safe parallelism, P7 (read/write classes) is the mainstream default, and OpenCode's P8 (per-path locks) is the finer-grained alternative.