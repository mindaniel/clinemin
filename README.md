## Install (Windows, no admin needed)

Paste this into PowerShell. It installs bun and a portable Node.js 22 for your account only, skipping
any step that is already done, then builds clinemin.

```powershell
# Allow scripts for your account, so bun and npm can run
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force

# bun (runs this repo)
if (-not (Get-Command bun -ErrorAction SilentlyContinue)) { irm bun.sh/install.ps1 | iex }

# Node.js 22+ as a portable zip in %USERPROFILE%\node (newer LTS versions: nodejs.org/en/download)
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    $v = "v22.14.0"
    Invoke-WebRequest "https://nodejs.org/dist/$v/node-$v-win-x64.zip" -OutFile "$env:TEMP\node.zip"
    Expand-Archive "$env:TEMP\node.zip" $env:USERPROFILE -Force
    Rename-Item "$env:USERPROFILE\node-$v-win-x64" "$env:USERPROFILE\node"
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    [Environment]::SetEnvironmentVariable("Path", "$userPath;$env:USERPROFILE\node", "User")
}

# Pick up the new PATH in this terminal
$env:Path = [Environment]::GetEnvironmentVariable("Path", "User") + ";" + [Environment]::GetEnvironmentVariable("Path", "Machine")

# Get and build clinemin
git clone https://github.com/mindaniel/clinemin.git
cd clinemin
bun install
bun run build:sdk
```

`bun install` adds a `cline` command to your PowerShell profile. Open a new terminal, go to any
project and run it:

```powershell
cd path\to\your\project
cline
```

<details>
<summary><code>cline</code> not found?</summary>

Run it directly:

```powershell
bun --conditions=development "C:\path\to\clinemin\apps\cli\src\index.ts" -i
```

Or add the shortcut yourself: run `notepad $PROFILE`, paste this, then open a new terminal.

```powershell
function cline {
    bun --conditions=development "C:\path\to\clinemin\apps\cli\src\index.ts" -i @args
}
```

</details>

## Update

Cline downloads and builds updates in the background. When one is ready the status bar says so: click that line, run `/update`, or press `Opt+1`, and cline restarts in the same terminal, applies the update, and reopens the chat you were in. It waits if the agent is mid-turn, and refuses while another cline window or a `--zen` session is running, since the restart stops the hub they share.

To update by hand:

```powershell
git pull origin main
bun install
bun run build:sdk
```

## Manager mode

`/manager` runs the session as a manager: it delegates every step to the workers in `.cline/team.json` and does no work itself. `/manager <task>` goes straight in, and `/manager off` leaves again.

New workers start with PowerShell (`run_commands`) and `apply_patch`; the manager widens or narrows a worker per job with a `TOOLS:` line. Extra tools (`read_files`, `search_codebase`, web, skills) can be ticked under `/workers` → a worker → Tools.

You never wait on a worker. The manager hands a job over and its turn ends at once, so you can keep talking to it or hand out more work; each worker's reply comes back to it as the next message. Replies that land together take turns, and they wait behind anything you already queued. The manager is not told any of this: to it, a reply simply arrives. Unattended sessions (`--zen`, `cline send`) still wait for each reply. If you approve worker jobs by hand, `[f] Wait for reply` keeps that one in the turn.

Busy workers show in a panel on the right (above the input on a narrow terminal). To see what one is actually doing, run `/watch` (`Opt+3`) for a new terminal tab that follows every worker live, or `/watch <worker>` for one. `/watch auto` opens a tab per worker by itself when it starts a job, and `/watch off` stops that. From any terminal, `cline watch [worker]` does the same. `/stopworker [worker]` stops background work (all of it, or one worker's), and the manager is told.

A worker added or renamed in `/workers` while a manager is running is picked up the first time a job is sent to it; no restart needed.

Every manager session writes a readable timeline to `~/.cline/data/logs/team/<sessionId>.log`: which worker started on which provider and model, each task, every tool call and result on both sides, what each one said back, and every error. Send that file when reporting a bug. `CLINE_TEAM_LOG=off` turns it off. A llama.cpp server's own output is in `~/.cline/llamacpp/server-<port>.log`.

Both directions rebuild the system prompt, and a system prompt is fixed for the life of a session — so each switch restarts the session and clears the conversation. `/manager off` asks first. Start a manager at the top of a chat, not halfway through one.

## Keyboard shortcuts

No need to memorize these: `Ctrl+P` opens the command palette, which lists every command with its shortcut, and `Alt+K` opens help. On Windows and Linux, `Opt` means `Alt`.

While the agent is running, `Esc` aborts it — except when you have a queued message selected or are editing one, where `Esc` belongs to the queue. Use `Ctrl+X` to halt the run at any time; the queued-message hint line says so too.

| Shortcut | Action | Shortcut | Action |
|---|---|---|---|
| `Opt+S` | Settings | `Opt+Z` | Auto-compaction limit (`/autocompact`) |
| `Opt+M` | Change model | `Opt+J` | Manager mode (`/manager`) |
| `Opt+P` | Change provider | `Opt+O` | Workers (`/workers`) |
| `Opt+C` | MCP servers | `Opt+I` | Find web chat (`/findchat`) |
| `Opt+G` | Plugins | `Opt+V` | Paste model reply (`/paste`) |
| `Opt+A` | Account | `Opt+N` | Continuation note (`/note`) |
| `Opt+X` | Compact context | `Opt+E` | Browser profile (`/profile`) |
| `Opt+W` | Skills | `Opt+T` | Telegram (`/telegram`) |
| `Opt+R` | Fork session | `Opt+H` | Session history |
| `Opt+U` | Restore checkpoint | `Opt+K` | Help |
| `Opt+L` | New session | `Opt+Q` | Exit |
| `Opt+Y` | Keep awake (`/awake`) | `Opt+1` | Restart into update (`/update`) |
| `Opt+2` | Log in to web provider (`/login`) | `Opt+3` | Watch workers (`/watch`) |
| `Opt+4` | Stop background workers (`/stopworker`) | | |

## Using llama.cpp

Open the provider picker (`Ctrl+P` → Change Provider), select **llama.cpp**. First prompt triggers the download (binary + a small default model, one-time). To point it at your own models: `Ctrl+P` → Change Provider, then set `LLAMACPP_MODEL_PATH`.

Config lives in `~/.cline/llamacpp/` (binary, default model, server state). Advanced overrides (binary path, port, extra `llama-server` flags, autostart toggle) via env vars: `LLAMACPP_BINARY_PATH`, `LLAMACPP_PORT`, `LLAMACPP_ARGS`, `LLAMACPP_AUTO_START`.

## Web providers (DeepSeek, Qwen, ChatGPT, Claude, Gemini, Kimi, Grok)

These drive a real Chrome window. On first use, or after `/profile` creates a new profile, run `/login` (`Opt+2`): it opens that provider's Chrome on its site, visibly, so you can sign in before sending anything. The login stays in the profile.

`Tab` switches the browser between hidden and visible. The setting is kept per profile, so two terminals on two profiles can run one hidden and one visible.

A profile browser that no turn has used for 15 minutes is closed, and the next turn opens it fresh. `CLINE_BROWSER_IDLE_CLOSE_MINUTES` changes the time, and 0 turns closing off.

## Batch runs from the command line

`--runbatch` opens the TUI, turns `/runbatch` on, applies the settings, loads the prompt and every `.txt` batch in the folder that has no `_reply` file yet, then types `go`:

```bash
cline --runbatch "D:\path\to\batches" --batch-prompt "D:\path\to\prompt.txt" \
  -P claude-web -m claude-auto --profiles default,nn,m,mm
```

| Option | Meaning |
|---|---|
| `--runbatch <folder>` | Folder of batch files. Repeat it to queue more folders. |
| `--batch-prompt <file>` | Required. Sent first in every new chat. |
| `-P <provider>`, `-m <model>` | Provider and model, as for any session. `cline models web` lists the ids. |
| `--profiles a,b,c` | Browser profiles to rotate through when one hits its usage limit. |
| `--rotate-at <1-100>` | Usage % at which the next profile takes over (default 90). Only for a provider that reports usage, now Claude; the others rotate on their own limit notice. |
| `--fresh <N\|auto>` | Open a new chat every N batches, or decide automatically. |
| `--esc <new\|same>` | After an Esc stop, `go` opens a new chat (`new`, default) or carries on (`same`). |

Replies are saved next to each batch as `<name>_reply.txt`. The log is in `~/.cline/data/logs/runbatch.log`. A bad option prints an error and exits with code 1. The run needs a terminal, because it runs in the TUI.

**From the phone:** send the same line as a message in the phone app (`/setupweb`), starting with `cline --runbatch`. The bridge checks it with the same rules, opens the run in a new terminal on the PC, and replies with what it started or why it did not. Relative paths are read from the chat's folder. Only `--runbatch` and its options, `-P` and `-m` are accepted from the phone. Phone autocorrect is undone: a leading `—` counts as `--`, and curly quotes count as straight ones.

## Other providers

Anthropic, OpenAI, Gemini, Bedrock, Vertex, OpenRouter, Ollama, LM Studio, and any OpenAI-compatible endpoint all still work — pick from the same provider list.

## Rules, skills, MCP

Project-specific rules in `.clinerules/`. Skills let the model load specific instructions on demand. MCP servers connect to databases, APIs, or custom tools — manage with `cline mcp`.

## Multi-agent, scheduling, chat integrations

```bash
cline --team-name auth-sprint "Plan and implement user authentication with tests"
cline schedule create "PR summary" --cron "0 9 * * MON-FRI" --prompt "List all open PRs" --workspace /path/to/repo
cline connect telegram -k $BOT_TOKEN
```

## Headless / CI

```bash
cline "Run tests and fix any failures"
git diff origin/main | cline "Review these changes for issues"
cline --json "List all TODO comments" | jq -r 'select(.type == "agent_event" and .event.text) | .event.text'
```

### Scripting a multi-turn conversation

A script can hold one conversation across many runs. The first run's `run_result`
line carries `sessionId`; pass it back with `--id` and the run continues that
session (history reloaded, one turn, exit) instead of opening the TUI:

```bash
cline -P deepseek-web-v2 -m deepseek-chat --json "Remember: kiwi"          # -> run_result.sessionId
echo "What did I ask you to remember?" | cline -P deepseek-web-v2 --json --id <sessionId> "Answer below."
```

On a web provider the resumed turn goes into the **same browser chat**, so the
model keeps its memory and only the new message is sent. Notes:

- Long input goes through stdin (Windows caps a command line at 32k chars). With
  `--json`, cline still wants a quoted prompt argument of more than one word; it
  is joined in front of stdin.
- `--zen` + `--id` is refused; steer a zen session with `cline send` instead.
- `-s "<system prompt>"` replaces the coding system prompt, which makes cline a
  plain chat client (no tool contract).
- Worked example: the PDF idea-map scripts in
  `OneDrive - University of St Andrews/idea-map/` (`common.py` drives this).


## License

[Apache 2.0 © 2026 Cline Bot Inc.](./LICENSE)
