# pi-async-tools

Background jobs, services and alarms for the [pi](https://pi.dev) coding agent.

pi's `bash` tool blocks the agent until the command finishes. With this extension, the agent can start a build, a test suite or a dev server in the background, carry on or end its turn, and be woken when something happens. It doesn't need to poll or `sleep`, and jobs have no time limit unless you set one.

## Install

```sh
pi install git:github.com/Trex-Hub/pi-async-tools
```

To try it for one session without installing it:

```sh
pi -e git:github.com/Trex-Hub/pi-async-tools
```

**Requirements**

- pi 0.99.0 or later
- macOS or Linux. It relies on `bash`, `ps` and POSIX process groups, so native Windows is not supported.
- `lsof`, to detect the ports a service listens on

## Use

Ask for what you want in plain language; the agent picks the tool:

> Start the dev server, then run the full test suite in the background while you fix the lint errors.

> The deploy takes about 10 minutes. Check on it then.

Running jobs and pending alarms are shown in a widget:

```
▸ job-1 api server · service · ready · 4m12s · port 3000
▸ job-2 unit tests · task · running · 38s
⏰ alarm-3 in 9m20s · Check whether the deploy finished
```

You can also manage them yourself:

| Command | Effect |
|---|---|
| `/jobs` | List jobs and alarms |
| `/jobs stop <id or name>` | Stop a job |

## Tools

Durations look like `30s`, `10m`, `2h` or `1h30m`.

### `job_start`

Starts a shell command and returns at once.

| Parameter | | Description |
|---|---|---|
| `command` | required | Shell command. Its output is logged, so don't redirect it. |
| `type` | required | `task` or `service` |
| `name` | required | Short name, such as `unit tests` |
| `cwd` | optional | Defaults to the session directory |
| `for` | optional | Stop the job after this long. Default: no limit |
| `ready` | optional | Services only: a regex in the output that means it is ready |

- A **task** is work that finishes, such as a build or tests. The agent is told when it ends, with the exit code and the last lines of output.
- A **service** stays up, such as a dev server or a watcher. The agent is told when it is ready and if it dies. Starting the same command in the same directory again returns the running service.

A service counts as ready once it listens on a TCP port. If yours doesn't open one, such as a file watcher, set `ready`; otherwise it stays at `starting`.

### `job_list`

Lists all jobs and alarms. With `id` (a job id or name), it shows that job and the end of its log; `lines` sets how much (default 20).

### `job_stop`

Stops a job and everything it started, or cancels an alarm by `id`. Jobs get `SIGTERM`, then `SIGKILL` after 5 seconds.

### `alarm`

Wakes the agent after `in` with a `note` saying what to check. This is for work pi can't see, such as a remote build or a deploy.

### `wait`

Holds the turn open until a job ends or a service becomes ready. It also returns when an alarm fires, a message arrives or `timeout` runs out (default `30m`). `jobs` limits it to certain jobs.

The agent rarely needs it: ending the turn is the normal way to wait, because updates start a new one.

## Good to know

- **Permissions still apply.** Jobs are launched through pi's own `bash` tool with the command in plain text, so extensions that check or approve bash commands see them too.
- **Jobs end with the session.** They survive `/reload`, but quitting pi or switching session (`/new`, `/resume`, `/fork`) stops them. If pi crashes, jobs keep running and are picked up when you resume that session.
- **Print and JSON modes don't wait.** `pi -p` exits when the agent is done, which stops its jobs. The agent has to call `wait` to get a result there.
- **Your Mac stays awake** while a task runs, through `caffeinate`. Services don't keep it awake.
- **Logs stay on disk** in `<tmpdir>/pi-jobs/<session id>/`. The extension doesn't delete them or limit their size. `job_list` shows each log's path.

## How it works

1. `job_start` wraps the command in a small launcher that detaches it, sends its output to a `log` file and writes its exit code to an `exit` file.
2. Once a second, the extension checks each job's process and `exit` file, looks for services that became ready, and fires alarms that are due.
3. An update goes to a `wait` that covers it. Otherwise it is sent as a message that wakes an idle agent, or reaches a busy one after its current tool calls. The agent never gets the same update twice.
4. Jobs and alarms are saved in `state.json` next to the logs, which is how they survive a reload.

To notice messages queued by other extensions, `wait` reads the internal message queue of pi's `Agent` class. If a pi release changes that, `wait` stops ending early for those messages; the tests are there to catch it.

## Development

```sh
git clone https://github.com/Trex-Hub/pi-async-tools
cd pi-async-tools
bun install
bun test           # needs python3; starts real processes, takes about 20 seconds
pi -e ./index.ts   # run pi with your local copy
```

| File | Contents |
|---|---|
| `index.ts` | The extension: tools, `/jobs`, updates, session lifecycle |
| `jobs.ts` | Helpers: launcher, process checks, logs, saved state, durations |
| `index.test.ts` | Tests that run real shell commands against a minimal fake pi |
| `docs/research/` | Research behind the design: pi's internals and how other agents handle this |
