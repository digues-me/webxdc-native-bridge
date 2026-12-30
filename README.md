<h1 align="center">webxdc-native-bridge</h1>

<p align="center">
  <strong>Connect existing AI agents to encrypted Delta Chat</strong><br>
  Answer questions and approve tool calls from <a href="https://github.com/digues-me/digues-ios">Digues</a>, <a href="https://github.com/trufae/parla">Parla</a> or any <a href="https://delta.chat">Delta Chat</a> client
</p>

<p align="center">
  <sub>Node.js 22.18+ &nbsp;·&nbsp; TypeScript &nbsp;·&nbsp; CLI / MCP / Hooks &nbsp;·&nbsp; MIT</sub>
</p>

<p align="center">
  <a href="#paste-this-into-your-agent">Paste to agent</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#connect-your-agent">Connect</a> &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;·&nbsp;
  <a href="#security">Security</a> &nbsp;·&nbsp;
  <a href="#credits">Credits</a>
</p>

## About

A local single-owner bridge that lets your agents send updates, ask a single question or 2-4 questions in one card, request tool approvals (with optional revocable `Always allow` rules), emit live ephemeral `presence` v1 states over `webxdc_realtime`, publish animated `bot-avatar` v1 packs, stream `assistant-task` v1 background progress cards, and manage live silent `bot-config` v1 settings/documents/routines/permissions/commands using [chat-primitives](https://github.com/digues-me/chat-primitives) over the [webxdc-native](https://github.com/digues-me/webxdc-native) transport binding. All five v1 primitives render natively in Digues, with automatic WebXDC `index.html` fallback in Parla and Delta Chat

No AI provider keys and no framework lock-in. One local daemon owns the Delta Chat account and card state over a private `0600` Unix socket. Looking for a complete self-hosted personal agent instead? See [minai](https://github.com/digues-me/minai)

## Paste this into your agent

Drop this prompt into **Claude Code**, **Codex**, **Hermes** or **OpenClaw** to install and pair everything:

```text
Install https://github.com/digues-me/webxdc-native-bridge in ~/.local/share/webxdc-native-bridge (requires Node.js 22.18+ on macOS or Linux).
Run `npm ci && npm run build && npm link` and verify `webxdc-native-bridge --help` is on PATH.
Install `skills/webxdc-native-bridge` into your user skills folder without overwriting other skills.
Run `webxdc-native-bridge setup`, show me the printed invite links so I can pair my device, and once paired send one test question with a Yes button.
Do not enable MCP or approval hooks unless I ask.
```

## Quick start

Needs **Node.js 22.18+** on **macOS or Linux**, and **Digues**, **Parla** or **Delta Chat** on your device

```sh
git clone https://github.com/digues-me/webxdc-native-bridge.git ~/.local/share/webxdc-native-bridge
cd ~/.local/share/webxdc-native-bridge
npm ci && npm run build && npm link

# Pair your device as the sole owner (prints Digues and Delta Chat invite links)
webxdc-native-bridge setup

# Send a test card and wait up to 60 s for the answer
webxdc-native-bridge ask --wait 60 --json '{
  "title": "Ping",
  "prompt": "Did this reach you?",
  "options": [{"id": "yes", "label": "Yes", "style": "primary"}]
}'

# Send ephemeral live activity (status frames are ephemeral over webxdc_realtime; a tiny anchor card is sent once per chat)
webxdc-native-bridge presence --kind thinking --label "Running tests..." --ttl-ms 10000
webxdc-native-bridge presence --kind idle

# Publish an animated bot-avatar v1 pack (also syncs bot profile photo from poster on a best-effort basis)
webxdc-native-bridge avatar --file /path/to/bot.avatar.xdc

# Publish or update a live silent bot-config v1 card (documents, routines, permissions, settings, slash commands)
webxdc-native-bridge config publish --json '{
  "title": "Agent Settings",
  "documents": [{"id": "soul", "name": "SOUL.md", "rev": "r1", "editable": true, "content": "Be concise."}],
  "commands": [{"name": "status", "description": "Show current task status"}]
}'

# Wait for owner edits/actions on the bot-config card (bridge-owned permissions & settings are handled automatically)
webxdc-native-bridge config wait --wait 60

# Inspect or revoke Always allow hook permissions
webxdc-native-bridge approvals list
webxdc-native-bridge approvals revoke --target "Bash: git status"

# Rotate presence anchor, re-publish cached avatar pack, and refresh bot-config (owner can also send /sync in chat)
webxdc-native-bridge sync
```

- `setup` creates a dedicated account on `nine.testrun.org` by default (`--account-uri` / `DC_ACCOUNT_URI` to override) and prints two invite links (one for Digues, one for Parla and Delta Chat)
- Pass `--wait 60` from agent shell tools so they stay under their timeout; if a call returns `pending`, resume with `webxdc-native-bridge wait --card <cardId> --wait 60`

## Connect your agent

### Skill (recommended when your agent has a shell)

```sh
# Multi-agent installer
npx skills add digues-me/webxdc-native-bridge
```

Or copy `skills/webxdc-native-bridge` directly into `~/.claude/skills/` (Claude Code), `~/.agents/skills/` (Codex / OpenClaw) or `${HERMES_HOME:-$HOME/.hermes}/skills/` (Hermes)

### MCP stdio

Exposes `owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait`, `owner_cancel`, `owner_presence`, `owner_set_avatar`, `owner_config_publish`, `owner_config_get`, `owner_config_wait`, `owner_config_close` and `owner_sync` (50 s default wait for cards/actions)

```sh
# Claude Code
claude mcp add --scope user --transport stdio webxdc-native-bridge -- webxdc-native-bridge mcp

# Codex
codex mcp add webxdc-native-bridge -- webxdc-native-bridge mcp
```

For Cursor or any `mcpServers` JSON config, use `"command": "webxdc-native-bridge"` and `"args": ["mcp"]` (or the absolute path from `command -v webxdc-native-bridge` if the GUI does not inherit `PATH`)

### Approval hooks

Route shell or edit approvals to your device. Use an absolute path from `command -v webxdc-native-bridge` and set `timeout: 1260` (above the 1200 s default `--ttl`)

<details>
<summary>Claude Code (<code>~/.claude/settings.json</code>)</summary>

Use `PermissionRequest` (only when Claude Code would already prompt) or `PreToolUse` with `--mode claude-pretool` and `"matcher": "^(Bash|Write|Edit)$"` (pick one to avoid double prompts; add `"onFailure": "block"` on Claude Code v2.1.295+):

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

After saving, open `/hooks` in Codex and mark the hook trusted (untrusted hooks are skipped):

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

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
    <img src="assets/architecture-light.svg" width="820" alt="Your agent connects via Unix socket to webxdc-native-bridge local daemon, which talks 1:1 encrypted to Digues, Parla, or Delta Chat">
  </picture>
</p>

The daemon starts on demand over a `0600` Unix socket, so multiple agent sessions share one Delta Chat account without SQLite or RPC lock collisions

## Configuration

| Setting | Default | Override |
| --- | --- | --- |
| Data directory (SQLite, account, socket) | `~/.webxdc-native` | `--data-dir`, `WEBXDC_NATIVE_BRIDGE_DIR` or `WEBXDC_NATIVE_DIR` |
| Chatmail relay | `dcaccount:https://nine.testrun.org/new` | `--account-uri` or `DC_ACCOUNT_URI` |
| Bot display name | `Agent Bridge` | `--bot-name` or `DC_BOT_NAME` |

## Security

- `webxdc-native-bridge approve` (CLI) and `owner_request_approval` (MCP) are advisory; real tool blocking comes from hooks or a harness gate
- The bridge fails closed on timeout, cancel or malformed input, but a harness can still fail open if the hook binary is missing from `PATH`, untrusted or hits a harness timeout shorter than `--ttl`
- An agent with shell access as the same OS user can edit hook configs or stop the daemon
- Never send secrets, tokens or passwords through `ask` cards; tool arguments and working directories sent by hooks stay in encrypted chat history

## Credits

Made by Marc Güell Segarra in Valls with ❤️ and the help of AI ([ondori.dev](https://ondori.dev/))

Implements [chat-primitives](https://github.com/digues-me/chat-primitives) over [webxdc-native](https://github.com/digues-me/webxdc-native). The messaging layer is [chatmail core](https://github.com/chatmail/core) via `@deltachat/stdio-rpc-server`, by the chatmail and [Delta Chat](https://delta.chat) contributors

webxdc-native-bridge is independent and not affiliated with Delta Chat

## License

Licensed under the [MIT License](LICENSE)
