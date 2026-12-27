# webxdc-native-bridge

Local single-owner Delta Chat daemon, CLI, installable `SKILL.md`, Claude/Codex approval hook, and MCP stdio server for [`webxdc-native`](https://github.com/digues-me/webxdc-native) (starting with `ask` v1, draft).

Connect **any** agent (Claude Code, Codex, Pi, OpenCode, Cursor, OpenClaw, or a `t3os` worker) to your phone over encrypted 1:1 Delta Chat / Digues with native interactive cards (single question, 2-4 question `1/N` batches, and Approve/Deny cards) — with zero AI provider lock-in.

## Architecture

```text
Claude / Codex / Cursor ── MCP stdio (webxdc-native mcp) ──┐
Pi / OpenClaw / t3os ───── CLI + SKILL.md ─────────────────┼── Unix socket (0600) ── daemon ── deltachat-rpc-server
Claude / Codex hooks ───── webxdc-native hook ─────────────┘                           └── node:sqlite (cards)
```

One local daemon owns the Delta Chat account (`accounts.lock`) and card state so multiple concurrent agent sessions share the same encrypted 1:1 owner chat without locking collisions.

## Quick start

Requires Node.js >= 22.18 (built-in `node:sqlite` and native TypeScript).

```bash
npm install
# 1. Pair your phone as the sole owner via SecureJoin QR:
npx webxdc-native setup

# 2. Send a test question card:
npx webxdc-native ask --json '{"title":"Ping","prompt":"Works on mobile?","options":[{"id":"yes","label":"Yes","style":"primary"}]}'
```

## Using with agents

- **CLI + Skill (recommended for shell agents):** install `skills/webxdc-native/SKILL.md` into your agent's skills folder. No MCP timeout limits, minimal context usage.
- **MCP stdio (for MCP-only clients):** configure command `webxdc-native` with arg `mcp`. Exposes `owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait`, `owner_cancel`.
- **Hard approval hooks (fail-closed):**
  - Claude Code `PermissionRequest` (recommended): `webxdc-native hook --mode claude-permission` with `timeout: 1260` and `onFailure: "block"` (Claude Code >= 2.1.295).
  - Claude Code `PreToolUse`: `webxdc-native hook --mode claude-pretool` with `timeout: 1260` and `onFailure: "block"` (note: exit 0 still continues Claude's normal permission flow).
  - Codex `PreToolUse`: `webxdc-native hook --mode codex-pretool` with `timeout: 1260` (Codex prompts you to review and trust project hooks before running them).

## Security note

An MCP approval tool is advisory (the model chooses whether to call it). Real enforcement comes from hooks (`webxdc-native hook`) or a harness gate (`beforeTool`). Note that an agent with unrestricted shell access as the same OS user could still modify hooks or stop the daemon — hooks prevent mistakes, not a hostile agent with equal OS privileges.
