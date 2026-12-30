# Freebuff in Herdr

See which [Freebuff](https://freebuff.com) pane needs an answer while you work
in another tab. This unofficial [Herdr](https://herdr.dev) plugin puts each
pane in the Agents sidebar, reports its state to `herdr agent wait`, and gives
Herdr a command to reopen the conversation after a restart.

[![CI](https://github.com/jondlorenzo/herdr-freebuff/actions/workflows/ci.yml/badge.svg)](https://github.com/jondlorenzo/herdr-freebuff/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/jondlorenzo/herdr-freebuff)](https://github.com/jondlorenzo/herdr-freebuff/releases)
[![License: MIT](https://img.shields.io/github/license/jondlorenzo/herdr-freebuff)](LICENSE)

![The export pane goes from idle to working, pauses for a question, resumes and returns to idle. The docs pane stays idle.](docs/pane-states.gif)

Illustrated replay of the [two-pane test](tests/herdr-smoke.js). The test
uses a real Herdr server and synthetic Freebuff events. [See the terminal screenshots](#what-changes-in-herdr).

## Open your first pane

Start with the Herdr terminal app (0.9.5 or later), Freebuff 0.2.x and
Node.js 22+. Run these commands from a shell in Herdr, in the directory
where you want Freebuff to work:

```sh
herdr plugin install jondlorenzo/herdr-freebuff
herdr plugin pane open --plugin jondlorenzo.freebuff --entrypoint task
```

On Windows, use `--entrypoint task-windows`. On WSL2, run all three programs
in the same distro. To choose another project, add `--cwd <directory>` to
the second command. To reopen your last chat in this project, replace `task`
with `resume-last` or `resume-last-windows`.

Look for `freebuff` under **Agents**. Send a task in the new pane, then run
`herdr agent list` in your original shell. Use the pane ID from that list to
wait for a question:

```sh
herdr agent wait w1:p2 --until blocked --timeout 60000
```

That waits up to a minute. A task that finishes without a question will
time out. To wait for a question **or** completion, run
`herdr agent wait w1:p2 --timeout 60000` once the pane is working.

| State | What it means |
|---|---|
| `working` | Freebuff started a turn. A helper finishing its own step leaves the parent working. |
| `blocked` | Freebuff has an unanswered `ask_user` question. Switch to the pane to answer. |
| `idle` | The chat is ready, or the turn ended or was interrupted. Herdr may display an unseen completion as `done`. |
| `unknown` | The watcher has yet to identify the chat, or you registered the pane by hand. |

Herdr controls notifications and session restore. If you want Herdr to
reopen conversations automatically, check `resume_agents_on_restore` in
your Herdr settings. Freebuff may assign the resumed conversation a new
chat ID.

### Open a pane with a key

Add this to `~/.config/herdr/config.toml`. On Windows, change `new-task`
to `new-task-windows`.

```toml
[[keys.command]]
key = "prefix+f"
type = "plugin_action"
command = "jondlorenzo.freebuff.new-task"
description = "Freebuff: new task"
```

Run `herdr server reload-config`, then reopen the client. The shortcut
starts Freebuff in the focused pane's directory. If the key does nothing,
try `prefix+?` to check whether Herdr receives your prefix.

### Upgrading to 0.4.0

If you installed 0.3.0 from GitHub, the plugin ID and keybindings stay the
same. To pin this release, run:

```sh
herdr plugin install jondlorenzo/herdr-freebuff --ref v0.4.0
```

Open a new plugin pane to use the updated watcher.

### Upgrading from 0.2.x

Earlier versions shared `freebuff.integration` with TheMetalStorm's plugin.
Herdr kept whichever you installed last. Since 0.3.0 this plugin uses
`jondlorenzo.freebuff`, so you can keep both. Run `herdr plugin list` first
and check the source of `freebuff.integration`.

```sh
herdr plugin install jondlorenzo/herdr-freebuff --ref v0.4.0
herdr plugin pane open --plugin jondlorenzo.freebuff --entrypoint task
```

Once the new pane works, close old panes you no longer need. Only run
`herdr plugin uninstall freebuff.integration` if the old entry points to
this repo (`jondlorenzo/herdr-freebuff`, formerly `jond34/herdr-freebuff`).
Leave `TheMetalStorm/herdr-freebuff-plugin` in place.

For a linked checkout of this repo, use `herdr plugin unlink freebuff.integration`
before updating the checkout, then `herdr plugin link /path/to/herdr-freebuff`.
If you bound `prefix+f`, change its `command` to `jondlorenzo.freebuff.new-task`
and reload as above. Freebuff keeps your chats separately.

## What changes in Herdr

| Run `freebuff` in a shell | Open a plugin pane | Close the neighboring shell |
|---|---|---|
| ![No Freebuff entry in Agents](docs/screenshots/01-plain-pane-no-agent.png) | ![Freebuff appears under Agents beside the shell](docs/screenshots/02-plugin-pane-registered.png) | ![The Freebuff entry remains in the tab](docs/screenshots/03-extra-pane-closed.png) |

Herdr 0.9.5 has a fixed list of built-in agent kinds. If you already
started Freebuff in a shell, **Freebuff: register this pane** adds a
static `unknown` entry for the focused pane. Use a plugin pane for live
tracking. [Herdr discussion #4832](https://github.com/herdrdev/herdr/discussions/4832)
covers automatic detection.

For a self-reported agent, Herdr 0.9.5 supports `agent list` and `agent wait`.
Type directly in the pane to send a prompt or answer a question. The
`agent prompt`, `agent send-keys`, `agent start --kind` and `agent explain`
commands require built-in support.

## How tracking works

Each plugin pane starts one Node process alongside Freebuff. On Linux and
macOS it looks for an open `log.jsonl` in the launcher's process tree. If it
can't see open files, it checks recent log writers in the project against
the launcher and its descendants. Windows uses a PowerShell process snapshot
for that check. A newer chat alone can't claim a pane.

```mermaid
flowchart LR
    accTitle: How a Freebuff turn reaches Herdr
    accDescr: The watcher follows the pane's log and checkpoint. It reports state changes to Herdr in order.
    L["Turn log"] --> W["Pane watcher"]
    C["Chat checkpoint"] --> W
    W -->|"State changes"| H["Herdr"]
    H --> S["Agents sidebar"]
    H --> A["agent wait"]
```

The watcher listens for file changes and checks again every half second
in case the filesystem missed an event. It reads new log entries and
checks `chat-messages.json` for questions and interruptions. If that file
is missing, unreadable, larger than 24 MiB or hasn't updated during a
quiet turn, the watcher can check Herdr's terminal text for the Freebuff
question header. This fallback can take several seconds. Other dialogs,
including model selection, don't count as `ask_user`.

The plugin makes no network calls and installs no wrapper. It sends Herdr
the pane state, a short status message, chat ID, local path and resume
command. It never sends prompt or response text in a report.

### Measured response time

One Linux run with Node 24.22.1, a single watcher and 24 alternating
`working` and `idle` events:

| Local measurement | v0.3.0 | v0.4.0 |
|---|---:|---:|
| Median time from log write to recorded report | 273.5 ms | 18 ms |
| 95th percentile | 476 ms | 19 ms |
| Scans of the launcher's open files during 5 seconds idle | 9 | 1 |

Both runs recorded all 24 transitions. [The benchmark](tests/bench.js)
uses a shell recorder in place of Herdr. It measures watcher latency;
terminal rendering, model time and notification delivery are outside the
measurement.

## Compatibility and troubleshooting

| Environment | What was checked |
|---|---|
| Linux, Herdr 0.9.5, Freebuff 0.2.39 | Real CLI startup and registration. A separate two-pane test exercised `agent wait` with synthetic events. |
| Linux, Node 22 and 24 | Offline tests for chat ownership, state changes, retries, restore arguments and diagnostics. |
| Herdr 0.9.5, Freebuff 0.2.36 | An earlier release reopened the previous conversation after a server restart. |
| macOS | CI runs the Unix tests on Intel and Apple silicon. Live panes still need a manual check. |
| Windows 10+ | CI checks PowerShell syntax, process ancestry and state handling. Live tracking with the new process check still needs a Windows run. |

If the entry is missing or stays `unknown`, focus the Freebuff pane and
run **Freebuff: doctor** from Herdr. Check the Node and Freebuff paths,
the launcher PID and `binding.chatId`. A null chat ID means the plugin
couldn't establish which chat belongs to that pane. On Windows, check the
reported execution policies and whether `Get-CimInstance Win32_Process`
is available. Group Policy can prevent PowerShell from running the launcher.

From a checkout, `sh scripts/doctor.sh [launcher-pid] [chat-id]` prints
the same diagnostics. Redact paths and IDs before sharing output. See
[SECURITY.md](SECURITY.md) for private reports.

## Development

```sh
sh tests/run.sh          # Offline suite on Linux and macOS
node tests/herdr-smoke.js # Linux, installed Herdr, isolated test home
node tests/bench.js       # Local latency and Linux file scan counts
```

To compare versions, pass another checkout's path to `node tests/bench.js`.
For manual testing, `herdr plugin link "$PWD"` links the current checkout
to your Herdr installation. See [CONTRIBUTING.md](CONTRIBUTING.md) for
fixture rules and [CHANGELOG.md](CHANGELOG.md) for release history.

Support is best-effort. Changes to Freebuff's log format or Herdr's
reporting commands can affect tracking.

## License and credits

[MIT](LICENSE). Started from [TheMetalStorm/herdr-freebuff-plugin](https://github.com/TheMetalStorm/herdr-freebuff-plugin)
with the watcher and chat binding from [1024ch/herdr-freebuff-plugin](https://github.com/1024ch/herdr-freebuff-plugin).
See [CREDITS.md](CREDITS.md).
