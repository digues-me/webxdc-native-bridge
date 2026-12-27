# webxdc-native-bridge

a small local bridge that connects your coding agents to your phone over encrypted 1:1 Delta Chat using [webxdc-native](https://github.com/digues-me/webxdc-native) cards (starting with `ask` v1, still draft)

it ships a single local daemon plus four thin ways to talk to it: a cli, an installable `SKILL.md`, fail-closed approval hooks for Claude Code and Codex, and an MCP stdio server  no AI provider keys or agent framework lock-in

## architecture

```mermaid
flowchart LR
  subgraph agents["your agents"]
    mcp["Claude / Codex / Cursor (MCP stdio)"]
    cli["Pi / OpenClaw / t3os (CLI + SKILL.md)"]
    hook["Approval hooks (webxdc-native hook)"]
  end

  sock["private Unix socket (0600)"]

  subgraph daemon["webxdc-native daemon (1 per account)"]
    db["node:sqlite (cards and owner binding)"]
    dc["deltachat-rpc-server (bot mode)"]
  end

  phone["your phone (Digues / Delta Chat, 1:1 E2EE)"]

  mcp --> sock
  cli --> sock
  hook --> sock
  sock --> daemon
  daemon <--> phone
```

one local daemon owns the Delta Chat account (`accounts.lock`) and card state, so multiple agent sessions can ask you questions at the same time without fighting over locks

## quick start

needs Node.js 22.18+ (uses built-in `node:sqlite`)

```bash
npm install
npm run build

# pair your phone as the sole owner via SecureJoin QR
npx webxdc-native setup

# send a test question card
npx webxdc-native ask --json '{"title":"Ping","prompt":"Works on mobile?","options":[{"id":"yes","label":"Yes","style":"primary"}]}'
```

## how to plug it into your agents

- cli + skill (recommended if your agent has a shell): copy `skills/webxdc-native/SKILL.md` into your agent's skills folder. avoids MCP timeouts and keeps your prompt light
- MCP stdio (for MCP-only clients): point the client at `webxdc-native` with arg `mcp`. exposes `owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait`, and `owner_cancel`
- hard approval hooks (fail-closed):
  - Claude Code `PermissionRequest` (best default): `webxdc-native hook --mode claude-permission` with `timeout: 1260` and `onFailure: "block"` (Claude Code 2.1.295+)
  - Claude Code `PreToolUse`: `webxdc-native hook --mode claude-pretool` with `timeout: 1260` and `onFailure: "block"` (exit 0 still follows Claude's normal permission flow)
  - Codex `PreToolUse`: `webxdc-native hook --mode codex-pretool` with `timeout: 1260` (Codex asks you to review and trust project hooks first)

## security note

calling `owner_request_approval` from MCP or the cli is only advisory because the model chooses whether to call it. real blocking happens in hooks (`webxdc-native hook`) or a harness gate

also keep in mind that an agent running with unrestricted shell as the same OS user could still edit hooks or stop the daemon. hooks catch mistakes, they do not contain a hostile agent with equal OS permissions
