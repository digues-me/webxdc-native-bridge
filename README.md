# webxdc-native-bridge

a small local bridge that connects your coding agents to your phone over encrypted 1:1 Delta Chat using [webxdc-native](https://github.com/digues-me/webxdc-native) cards (starting with `ask` v1, still draft)

one local daemon talks to your phone, and your agents reach it in three ways: a cli with an installable `SKILL.md`, an MCP stdio server, or fail-closed approval hooks for Claude Code and Codex. no AI provider keys and no agent framework lock-in

## architecture

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 20, "rankSpacing": 36, "padding": 14}}}%%
flowchart TD
  mcp["<b>MCP</b><br/>over stdio"]
  cli["<b>CLI</b><br/>+ SKILL.md"]
  hook["<b>hooks</b><br/>approvals"]
  sock(["private Unix socket (0600)"])
  daemon["<b>one local daemon</b><br/>node:sqlite state<br/>deltachat-rpc-server"]
  phone["<b>your phone</b><br/>Digues / Delta Chat<br/>encrypted 1:1 chat<br/>webxdc-native cards"]

  mcp & cli & hook --> sock
  sock --> daemon
  daemon <--> phone

  classDef box fill:#8b949e1f,stroke:#8b949e,stroke-width:1px,rx:8,ry:8
  classDef pill fill:#8b949e1f,stroke:#8b949e,stroke-width:1px
  classDef main fill:#388bfd26,stroke:#388bfd,stroke-width:1.5px,rx:8,ry:8
  class mcp,cli,hook box
  class sock pill
  class daemon,phone main
```

the daemon starts by itself the first time something needs it. it owns the Delta Chat account (`accounts.lock`) and the card state, so several agent sessions can ask you things at the same time without fighting over locks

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

### cli + skill

best option if your agent has a shell. copy `skills/webxdc-native/SKILL.md` into your agent's skills folder. it avoids MCP timeouts and keeps your prompt light

### MCP stdio

for MCP-only clients. run `webxdc-native` with arg `mcp`, which exposes `owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait` and `owner_cancel`

### approval hooks

these block the tool call unless you approve it on your phone. set `timeout: 1260` on all of them, and `onFailure: "block"` on the Claude Code ones (2.1.295+)

- Claude Code `PermissionRequest` (best default): `webxdc-native hook --mode claude-permission`
- Claude Code `PreToolUse`: `webxdc-native hook --mode claude-pretool`. after you approve, Claude's normal permission flow still applies
- Codex `PreToolUse`: `webxdc-native hook --mode codex-pretool`. Codex asks you to review and trust project hooks first

## security note

calling `owner_request_approval` from MCP or the cli is only advisory because the model chooses whether to call it. real blocking happens in hooks (`webxdc-native hook`) or a harness gate

also keep in mind that an agent running with unrestricted shell as the same OS user could still edit hooks or stop the daemon. hooks catch mistakes, they do not contain a hostile agent with equal OS permissions
