# webxdc-native-bridge

Reach the AI agent you already use from your phone. It can ask you questions, wait for your tap before it runs a command, and show what it is doing, all over encrypted Delta Chat

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
    <img src="assets/architecture-light.svg" width="820" alt="Your agent reaches webxdc-native-bridge, a local daemon, over a 0600 Unix socket; the daemon sends 1:1 encrypted cards to your phone, where you answer them in Digues or any Delta Chat client">
  </picture>
</p>

Works with Claude Code, Codex, Hermes, OpenClaw, Cursor and any agent that can run a command or an MCP server. You answer in [Digues](https://digues.me) (iOS and macOS; Android in early alpha), which draws each card natively, or in any [Delta Chat](https://delta.chat) client, which runs the same card as a webxdc app

The bridge never calls a model, so it needs no API keys. It talks only to the one person who pairs with it

## Quick start

Needs Node.js 22.18+ on macOS or Linux, and Digues or any Delta Chat client on your phone

### Let your agent install it

Paste this into Claude Code, Codex, Hermes or OpenClaw:

```text
Install https://github.com/digues-me/webxdc-native-bridge in ~/.local/share/webxdc-native-bridge (requires Node.js 22.18+ on macOS or Linux).
Run `npm ci && npm run build && npm link` and verify `webxdc-native-bridge --help` is on PATH.
Install `skills/webxdc-native-bridge` into your user skills folder without overwriting other skills.
Run `webxdc-native-bridge setup`, show me the printed invite links so I can pair my device, and once paired send one test question with a Yes button.
Do not enable MCP or approval hooks unless I ask.
```

### Or install it yourself

```sh
git clone https://github.com/digues-me/webxdc-native-bridge.git ~/.local/share/webxdc-native-bridge
cd ~/.local/share/webxdc-native-bridge
npm ci && npm run build && npm link

# Pair your phone as the only owner (prints a Digues link and a Delta Chat link)
webxdc-native-bridge setup

# Send a test card and wait up to 60 s for your answer
webxdc-native-bridge ask --wait 60 --json '{
  "title": "Ping",
  "prompt": "Did this reach you?",
  "options": [{"id": "yes", "label": "Yes", "style": "primary"}]
}'
```

- `setup` creates a dedicated account on `nine.testrun.org` by default (override with `--account-uri` or `DC_ACCOUNT_URI`)
- From agent shell tools, pass `--wait 60` so the call ends before the tool's timeout. If it returns `pending`, resume with `webxdc-native-bridge wait --card <cardId> --wait 60`

## Connect your agent

Pick one or more. The skill teaches a shell agent the CLI, MCP gives any agent typed tools, and hooks make the agent stop until you answer

### Skill

```sh
npx skills add digues-me/webxdc-native-bridge
```

Or copy `skills/webxdc-native-bridge` into `~/.claude/skills/` (Claude Code), `~/.agents/skills/` (Codex and OpenClaw) or `${HERMES_HOME:-$HOME/.hermes}/skills/` (Hermes)

### MCP server

```sh
# Claude Code
claude mcp add --scope user --transport stdio webxdc-native-bridge -- webxdc-native-bridge mcp

# Codex
codex mcp add webxdc-native-bridge -- webxdc-native-bridge mcp
```

For Cursor or any `mcpServers` JSON config, use `"command": "webxdc-native-bridge"` and `"args": ["mcp"]`. If the app does not inherit your `PATH`, use the absolute path from `command -v webxdc-native-bridge`

| Job | Tools |
| --- | --- |
| Message and ask | `owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait`, `owner_cancel` |
| Live status | `owner_presence`, `owner_set_avatar`, `owner_sync` |
| Task progress | `owner_task_start`, `owner_task_update`, `owner_task_tick`, `owner_task_get`, `owner_task_wait_stop` |
| Settings card | `owner_config_publish`, `owner_config_get`, `owner_config_wait`, `owner_config_close` |

Cards and actions wait 50 s by default

### Approval hooks

A hook runs before the agent uses a tool and holds the call until you answer on your phone. If you deny it, or the card expires, the call is blocked

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/approval-hook-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/approval-hook-light.svg">
    <img src="assets/approval-hook-light.svg" width="820" alt="Approval hook sequence: the agent fires PreToolUse before npm test and pauses, the bridge sends an approval card to your phone, you tap Approve once, the bridge answers allow and the command runs. Deny, timeout, cancel or bad input block the call">
  </picture>
</p>

Use the absolute path from `command -v webxdc-native-bridge` and set `timeout` to `1260` so the agent waits longer than the card lives (20 minutes by default). Always allow covers that command in that project folder only, and is never offered for risky ones such as `git push`, `rm` or `sudo`

<details>
<summary>Claude Code (<code>~/.claude/settings.json</code>)</summary>

Use `PermissionRequest` with `--mode claude-permission` to ask only when Claude Code would already ask, or `PreToolUse` with `--mode claude-pretool` and `"matcher": "^(Bash|Write|Edit)$"` to stop every matching call. Pick one, or you will get two prompts. On Claude Code v2.1.295+, add `"onFailure": "block"`

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": "^Bash$",
        "hooks": [
          {
            "type": "command",
            "command": "/ABS/PATH/TO/webxdc-native-bridge hook --mode claude-permission",
            "timeout": 1260
          }
        ]
      }
    ]
  }
}
```

</details>

<details>
<summary>Codex (<code>~/.codex/hooks.json</code>)</summary>

After saving, open `/hooks` in Codex and mark the hook trusted. Codex skips untrusted hooks

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          {
            "type": "command",
            "command": "/ABS/PATH/TO/webxdc-native-bridge hook --mode codex-pretool",
            "timeout": 1260
          }
        ]
      }
    ]
  }
}
```

</details>

## Commands

Run `webxdc-native-bridge --help` for every flag

### Ask and tell

```sh
webxdc-native-bridge send --text "Build passed, ready to deploy"
webxdc-native-bridge approve --title "Deploy" --prompt "Ship v1.4 to production?" --wait 60
webxdc-native-bridge cancel --card <cardId>
webxdc-native-bridge status
```

### Show what the agent is doing

```sh
# Live status line; never stored in chat history
webxdc-native-bridge presence --kind thinking --label "Running tests..." --ttl-ms 10000
webxdc-native-bridge presence --kind idle

# Progress card for a longer job
webxdc-native-bridge task start --json '{
  "title": "Review login flow",
  "statusLine": "Checking network logs",
  "canStop": true,
  "steps": [
    {"id": "s1", "label": "Inspect logs", "state": "running"},
    {"id": "s2", "label": "Run tests", "state": "pending"}
  ]
}'
webxdc-native-bridge task tick --task <taskId> --status "Tracing session cookies" --progress 0.45
webxdc-native-bridge task done --task <taskId> --result "All login checks passed" --notify

# Animated avatar pack (its poster also becomes the bot's profile photo)
webxdc-native-bridge avatar --file /path/to/bot.avatar.xdc
```

### Settings card

```sh
# Publish or update a live card with documents, routines, permissions, settings and slash commands
webxdc-native-bridge config publish --json '{
  "title": "Agent Settings",
  "documents": [{"id": "soul", "name": "SOUL.md", "rev": "r1", "editable": true, "content": "Be concise."}],
  "commands": [{"name": "status", "description": "Show current task status"}]
}'

# Wait for your edits or actions on it
webxdc-native-bridge config wait --wait 60
```

### Maintenance

```sh
# Inspect or revoke Always allow grants
webxdc-native-bridge approvals list
webxdc-native-bridge approvals revoke --target "Bash: git status"

# Replace the presence anchor, re-publish the avatar pack and refresh the settings card
# (you can also send /sync in the chat)
webxdc-native-bridge sync
```

## How it works

- The first command starts a daemon that owns the Delta Chat account. Every agent session talks to it over a `0600` Unix socket, so several sessions share one account without SQLite or RPC lock collisions
- Each card is a webxdc message whose state updates in place. Questions, answers and task checkpoints are stored in the chat; live status frames are not
- The daemon only accepts actions from the paired owner in the 1:1 encrypted chat

## Configuration

| Setting | Default | Override (highest first) |
| --- | --- | --- |
| Data directory (SQLite, account, socket) | `~/.webxdc-native` | `--data-dir`, `WEBXDC_NATIVE_BRIDGE_DIR`, `WEBXDC_NATIVE_DIR` |
| Chatmail relay | `dcaccount:https://nine.testrun.org/new` | `--account-uri`, `DC_ACCOUNT_URI` |
| Bot display name | `Agent Bridge` | `--bot-name`, `DC_BOT_NAME` |

## Security

- `approve` (CLI) and `owner_request_approval` (MCP) only help if the agent chooses to wait for the answer. To block a tool call until you tap Approve, use the approval hooks
- Permanent `Always allow` grants are derived by the daemon from raw hook payloads and only granted when you tap `Always allow` on a card; callers cannot inject scopes over CLI or MCP
- The hook denies on timeout, cancel or bad input. The agent can still let the call through if the hook binary is missing, the hook is not trusted, or the agent's own hook timeout is shorter than the card's
- Any process running as the same OS user, including an agent with shell access, can edit hook configs or stop the daemon
- Never send secrets, tokens or passwords through `ask` cards. Tool arguments and working directories sent by hooks stay in your encrypted chat history

## How the repos fit

```text
agent-chat-controls   how an agent asks, reports and hands control to a human, for any chat app
webxdc-native         how those controls travel over Delta Chat, as webxdc (.xdc) messages
webxdc-native-bridge  a CLI and MCP server so an agent you already use can send them
minai                 a complete personal agent built on them
```

Want a complete self-hosted personal agent instead? See [minai](https://github.com/digues-me/minai)

## Credits

Made by Marc Güell Segarra in Valls with ❤️ and the help of AI ([ondori.dev](https://ondori.dev/))

Implements [agent-chat-controls](https://github.com/digues-me/agent-chat-controls) over [webxdc-native](https://github.com/digues-me/webxdc-native). The messaging layer is [chatmail core](https://github.com/chatmail/core) via `@deltachat/stdio-rpc-server`, by the chatmail and [Delta Chat](https://delta.chat) contributors. webxdc-native-bridge is independent and not affiliated with Delta Chat

## License

Licensed under the [MIT License](LICENSE)
