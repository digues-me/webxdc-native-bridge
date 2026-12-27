# webxdc-native-bridge

**Your AI agent has a question. Answer it from Delta Chat.**

Send updates, ask a single question or 2–4 questions in one card, and approve tool calls over encrypted 1:1 Delta Chat using the [webxdc-native](https://github.com/digues-me/webxdc-native) protocol (`ask` v1, draft). Renders natively in [Digues](https://github.com/digues-me/digues-ios) (builds with `ask` v1 support) and falls back to an interactive WebXDC app in [Parla](https://github.com/trufae/parla) and [Delta Chat](https://delta.chat).

No AI provider keys. No framework lock-in. One local daemon owns the account and card state over a private `0600` Unix socket. Looking for a complete self-hosted personal agent instead? See [minai](https://github.com/digues-me/minai).

[Paste to your agent](#paste-this-into-your-agent) · [Quick start](#quick-start) · [Skills](#cli--skill) · [MCP](#mcp-stdio) · [Approval hooks](#approval-hooks) · [Architecture](#architecture) · [MIT License](LICENSE)

## Paste this into your agent

Copy this into **Claude Code**, **Codex**, **Hermes**, or **OpenClaw** to set everything up for you:

```text
Install https://github.com/digues-me/webxdc-native-bridge in ~/.local/share/webxdc-native-bridge (requires Node.js 22.18+ on macOS or Linux).
Run `npm ci && npm run build && npm link` and verify `webxdc-native-bridge --help` is on PATH.
Install `skills/webxdc-native-bridge` into your user skills folder without overwriting other skills.
Run `webxdc-native-bridge setup`, show me the printed invite links so I can pair my device, and once paired send one test question with a Yes button.
Do not enable MCP or approval hooks unless I ask.
```

## Quick start

Requires **Node.js 22.18+** on **macOS or Linux**, and **Digues**, **Parla**, or **Delta Chat** on your device.

```bash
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
```

- `webxdc-native-bridge setup` creates a dedicated bot account on `nine.testrun.org` by default (override with `--account-uri` / `DC_ACCOUNT_URI`) and prints two invite links (one for Digues, one for Parla and Delta Chat). Open either link on your device to complete SecureJoin pairing.
- Always pass `--wait 60` (or shorter) from agent shell tools so they do not hit their command timeout; if the command returns `{"status":"pending","cardId":"..."}`, resume with `webxdc-native-bridge wait --card <cardId> --wait 60`.

## Connect your agent

### CLI + Skill

Best option if your agent has a shell. Drop the bundled `skills/webxdc-native-bridge/SKILL.md` into your agent's skills folder:

<details open>
<summary><strong>Install skill (multi-agent / Claude Code / Codex / OpenClaw / Hermes)</strong></summary>

```bash
# Multi-agent skills installer
npx skills add digues-me/webxdc-native-bridge
```

Or copy directly from your checkout:

```bash
# Claude Code
mkdir -p ~/.claude/skills
cp -R ~/.local/share/webxdc-native-bridge/skills/webxdc-native-bridge ~/.claude/skills/

# Codex and OpenClaw
mkdir -p ~/.agents/skills
cp -R ~/.local/share/webxdc-native-bridge/skills/webxdc-native-bridge ~/.agents/skills/

# Hermes
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/skills"
cp -R ~/.local/share/webxdc-native-bridge/skills/webxdc-native-bridge "${HERMES_HOME:-$HOME/.hermes}/skills/"
```

</details>

### MCP stdio

Exposes `owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait`, and `owner_cancel`. Calls default to a 50 s wait and return `{ "status": "pending", "cardId": "..." }` so the agent can continue with `owner_wait`.

<details>
<summary><strong>Claude Code / Codex / Cursor &amp; generic <code>mcpServers</code></strong></summary>

**Claude Code**

```bash
claude mcp add --scope user --transport stdio webxdc-native-bridge -- webxdc-native-bridge mcp
```

**Codex**

```bash
codex mcp add webxdc-native-bridge -- webxdc-native-bridge mcp
```

**Cursor or any `mcpServers` JSON config** (`.cursor/mcp.json`, etc.)

```json
{
  "mcpServers": {
    "webxdc-native-bridge": {
      "command": "webxdc-native-bridge",
      "args": ["mcp"]
    }
  }
}
```

If a GUI client does not inherit your shell `PATH`, pass the absolute path returned by `command -v webxdc-native-bridge`.

</details>

### Approval hooks

Route shell or edit approvals to your device as an `ask` approval card. Use an absolute command path (from `command -v webxdc-native-bridge`) and set `timeout` above `--ttl` (default 1200 s → `timeout: 1260`) so the harness does not time out before the card expires.

<details>
<summary><strong>Claude Code (<code>~/.claude/settings.json</code>)</strong></summary>

**Recommended (`PermissionRequest`)** — fires only when Claude Code would already prompt you:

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

**Strict (`PreToolUse`)** — intercepts every matching tool call (choose one or the other to avoid double prompts; add `"onFailure": "block"` on Claude Code v2.1.295+):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^(Bash|Write|Edit)$",
        "hooks": [
          {
            "type": "command",
            "command": "/ABS/PATH/TO/webxdc-native-bridge hook --mode claude-pretool",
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
<summary><strong>Codex (<code>~/.codex/hooks.json</code>)</strong></summary>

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

After adding the hook, open `/hooks` in Codex and mark it trusted (untrusted hooks are skipped). Test denial on a harmless command before relying on it.

</details>

## Architecture

```mermaid
%%{init: {"flowchart": {"htmlLabels": false}}}%%
flowchart LR
  mcp["MCP stdio"]
  cli["CLI + SKILL.md"]
  hook["Approval hooks"]
  sock(["Unix socket 0600"])
  daemon["Local daemon\nSQLite + Delta Chat RPC"]
  device["Your device\nDigues · Parla · Delta Chat"]

  mcp & cli & hook --> sock
  sock --> daemon
  daemon <-->|Encrypted 1:1| device
```

The daemon starts on demand over a `0600` Unix socket, so multiple agent sessions share one Delta Chat account without SQLite or RPC lock collisions.

## Configuration

| Setting | Default | Override |
| --- | --- | --- |
| Data directory (SQLite, account, socket) | `~/.webxdc-native` | `--data-dir`, `WEBXDC_NATIVE_BRIDGE_DIR`, or `WEBXDC_NATIVE_DIR` |
| Chatmail relay | `dcaccount:https://nine.testrun.org/new` | `--account-uri` or `DC_ACCOUNT_URI` |
| Bot display name | `Agent Bridge` | `--bot-name` or `DC_BOT_NAME` |

## Security

- `webxdc-native-bridge approve` (CLI) and `owner_request_approval` (MCP) are **advisory**: real tool blocking comes from hooks or a harness gate.
- The bridge itself fails closed (denies on timeout, cancel, or malformed input), but a harness can still fail open if the hook binary is missing from `PATH`, untrusted, or hits a harness timeout shorter than `--ttl`.
- An agent running with shell access as the same OS user can edit hook configs or stop the daemon.
- Never send secrets, tokens, or passwords through `ask` cards; tool arguments and working directories sent by hooks are stored in encrypted chat history.

## License

[MIT](LICENSE) © 2026 Digues
