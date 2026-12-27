# webxdc-native-bridge

a local bridge between your agents and your phone over encrypted 1:1 Delta Chat, using [webxdc-native](https://github.com/digues-me/webxdc-native) cards (starting with `ask` v1, draft)

one local daemon owns the account and card state  no AI provider keys, no framework lock-in

## architecture

```mermaid
flowchart TD
  mcp["🔌 MCP\nstdio"]
  cli["⌨️ CLI\n+ SKILL.md"]
  hook["🛡️ hooks\napprovals"]
  sock(["🔒 Unix socket"])
  daemon["⚙️ local daemon\nsqlite + deltachat"]
  phone["📱 your phone\nDigues / Delta Chat"]

  mcp & cli & hook --> sock
  sock --> daemon
  daemon <--> phone

  classDef box fill:#8b949e1f,stroke:#8b949e,stroke-width:1px
  classDef main fill:#388bfd26,stroke:#388bfd,stroke-width:1.5px
  class mcp,cli,hook,sock box
  class daemon,phone main
```

the daemon starts on demand over a private `0600` socket, so multiple agent sessions can share one account without lock collisions

## quick start

needs Node.js 22.18+

```bash
npm install
npm run build

# pair your phone as sole owner via SecureJoin QR
npx webxdc-native setup

# send a test card
npx webxdc-native ask --json '{"title":"Ping","prompt":"Works on mobile?","options":[{"id":"yes","label":"Yes","style":"primary"}]}'
```

## ways to connect

- **CLI + skill:** drop `skills/webxdc-native/SKILL.md` into your agent's skills folder. best option if your agent has a shell
- **MCP stdio:** run `webxdc-native mcp` for MCP-only clients (`owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait`, `owner_cancel`)
- **approval hooks (fail-closed):** set `timeout: 1260` (and `onFailure: "block"` where supported)
  - `webxdc-native hook --mode claude-permission` (Claude Code `PermissionRequest`)
  - `webxdc-native hook --mode claude-pretool` (Claude Code `PreToolUse`)
  - `webxdc-native hook --mode codex-pretool` (Codex `PreToolUse`)

## security

`owner_request_approval` from MCP or CLI is advisory  real blocking comes from hooks or a harness gate, and an agent with shell as the same OS user can still edit hooks or stop the daemon
