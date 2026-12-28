# Pi tool execution today: where async and parallel stop

Source: pi 1.10.0 as installed at
`~/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/`.
Paths below are relative to that directory. Line numbers are from the shipped `dist/` JS.

## 1. The loop in one picture

```
turn:
  stream assistant message (complete)            agent-loop.js:146
  └─ tool calls?  → executeToolCalls(...)        agent-loop.js:170
        prepare call 1 (validate + tool_call hooks)   ┐ serial    :423
        prepare call 2                                │
        prepare call N                                ┘
        run all prepared calls                    Promise.all  :450   ← BARRIER
        emit results in call order
  turn_end
  poll steering queue                            agent-loop.js:191
  more tool calls or steering? → next turn
no more → poll follow-up queue                   agent-loop.js:197
no more → agent_end → agent_before_settle → agent_settled
```

## 2. Parallel calling: what pi does

| Aspect | Behaviour | Evidence |
|---|---|---|
| Default mode | Calls from one assistant message run in parallel. | `pi-agent-core/dist/agent.js:147` (`toolExecution ?? "parallel"`), `docs/extensions.md:2336` |
| When execution starts | Only after the **whole** assistant message has streamed. No call starts while later calls are still being generated. | `agent-loop.js:146` then `:170` |
| Preparation | Validation and `beforeToolCall` hooks (`tool_call` handlers: permission prompts, guardrails, sandboxes) run **one call at a time**. Execution thunks are only collected; nothing runs until every call is prepared. A permission prompt on call 3 delays calls 1, 2, 4… | `agent-loop.js:414-449` |
| Barrier | `Promise.all` over the batch: the next model request waits for the **slowest** call. One 10-minute `bash` holds back 9 finished `read`s. | `agent-loop.js:450` |
| Ordering | Results are emitted in call order, not completion order. | `agent-loop.js:451-456` |
| Sequential escape hatch | Any tool with `executionMode: "sequential"` in the batch downgrades the **whole batch** to sequential. Coarse: one such tool serialises everything. | `agent-loop.js:374-376` |
| Write safety | `edit` and `write` serialise per absolute path with `withFileMutationQueue`. Nothing stops `bash` (e.g. `sed -i`, a formatter, a test that writes fixtures) from racing an `edit` in the same batch. | `pi-coding-agent/dist/core/tools/file-mutation-queue.js:30`, `tools/edit.js:93`, `tools/write.js:33` |
| Read/write classes | None. MCP-style `annotations.readOnlyHint` exist on tool definitions but are only *hints for permission extensions*; the scheduler ignores them. | `docs/extensions.md:2803` |
| Cancellation | One `AbortSignal` for the whole run. Esc aborts every call; there is no per-call cancel. | `agent-loop.js` (`signal` threaded through) |
| Progress | `onUpdate` partial results go to `tool_execution_update` events (UI only). The model never sees progress. | `agent-loop.js:540-548` |
| Nested calls | `ctx.executeTool()` runs a tool through the same validate/hook path. Nested calls of sequential tools share one queue. | `agent-loop.js:559` (`runToolCall`), `pi-coding-agent/dist/core/nested-tool-calls.js:118-128` |

## 3. Async calling: what pi gives an extension

Pi has no "running" result. A tool call is open until `execute()` resolves; then it is closed for good.
Everything async must therefore be *emulated*: return early, keep the promise alive, and deliver the outcome
later as a **new message**.

Delivery primitives (`pi.sendMessage`, implemented by `AgentSession.sendCustomMessage`,
`pi-coding-agent/dist/core/agent-session.js:2006-2045`):

| Option | While the agent is busy | While idle |
|---|---|---|
| `deliverAs: "steer"` (default) | Queued; injected after the current tool batch, before the next model request (mid-chain). | With `triggerTurn: true`, starts a new run (wakes the agent). |
| `deliverAs: "followUp"` | Queued; injected only when the agent would otherwise stop (no more tool calls). | Same as above. |
| `deliverAs: "nextTurn"` | Held until the next user prompt. Never wakes the agent. | Same. |
| `triggerTurn: false` | Appended after the current turn ends; no wake-up. | Appended silently. |

The injected message has role `custom` and is sent to the model as a **user-role** message.

Other hooks that matter:

- `agent_before_settle` can hold the run open (await jobs) and request one continuation. This is how print/JSON
  mode avoids exiting before a background result lands. Skipped on abort.
- `input` event: fires when the user types, with `streamingBehavior: "steer" | "followUp" | undefined`. A wait tool
  can listen to it to release early.
- `pi.appendEntry()` + `session_start`: persist job records in the session and re-attach on resume/reload.
- Built-in tools (`bash`, `read`, …) can be **overridden** by registering a tool with the same name; built-in
  renderers are inherited (`docs/extensions.md:2389-2410`). This is the hook for "auto-background after N
  seconds" without asking the model to learn a new tool.
- `pi.registerTool({ executionMode })`, `annotations`, `ctx.tools`, `ctx.executeTool()`.

## 4. Hard limits for an extension (need core changes)

1. **Barrier**: an extension cannot release finished results of a batch early. It can only make slow calls
   return early (auto-background), which achieves the same thing.
2. **Serial preparation**: permission prompts block the batch; fixable only in `agent-loop.js`.
3. **Steering only at batch boundary**: a user message typed during a 10-minute call waits for the call. An
   extension can fix this for its own tools (release on `input`), not for others.
4. **No streaming execution**: calls cannot start before the message finishes streaming
   (`message_update` with `toolcall_end` is observable, but the loop owns execution).
5. **Whole-batch sequential downgrade** and **no read/write concurrency classes**: core scheduler policy.
6. **Late results are user-role messages**, not tool results. Provider-neutral consequence of the emulation.
