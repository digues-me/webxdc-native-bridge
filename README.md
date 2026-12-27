# webxdc-native-bridge

local bridge between your ai agents and your phone over encrypted 1:1 Delta Chat, using [webxdc-native](https://github.com/digues-me/webxdc-native) cards (starting with `ask` v1, draft)

one local daemon owns the account and card state, with no AI provider keys and no framework lock-in

## architecture

```mermaid
%%{init: {"flowchart": {"htmlLabels": false}}}%%
flowchart TD
  mcp["🔌 MCP\nstdio"]
  cli["⌨️ CLI\n+ SKILL.md"]
  hook["🛡️ hooks\napprovals"]
  sock(["🔒 Unix socket"])
  daemon["⚙️ local daemon\nsqlite + rpc"]
  phone["📱 your device\nDigues / Parla\nDelta Chat"]

  mcp & cli & hook --> sock
  sock --> daemon
  daemon <--> phone

  classDef violet fill:#8b5cf62e,stroke:#8b5cf6,stroke-width:1.5px
  classDef green fill:#10b9812e,stroke:#10b981,stroke-width:1.5px
  classDef amber fill:#f59e0b2e,stroke:#f59e0b,stroke-width:1.5px
  classDef slate fill:#64748b2e,stroke:#94a3b8,stroke-width:1.2px
  classDef blue fill:#3b82f633,stroke:#3b82f6,stroke-width:1.5px
  classDef cyan fill:#06b6d433,stroke:#06b6d4,stroke-width:1.5px

  class mcp violet
  class cli green
  class hook amber
  class sock slate
  class daemon blue
  class phone cyan
```

the daemon starts on demand over a private `0600` socket, so several agent sessions can share one account without lock collisions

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

### cli + skill

copy `skills/webxdc-native/SKILL.md` into your agent's skills folder. best option if your agent has a shell

### MCP stdio

run `webxdc-native mcp` for MCP-only clients (`owner_send`, `owner_ask`, `owner_request_approval`, `owner_wait`, `owner_cancel`)

### approval hooks

these block the tool call unless you approve it on your phone. set `timeout: 1260` on all of them (and `onFailure: "block"` where supported)

- `webxdc-native hook --mode claude-permission` for Claude Code `PermissionRequest`
- `webxdc-native hook --mode claude-pretool` for Claude Code `PreToolUse`
- `webxdc-native hook --mode codex-pretool` for Codex `PreToolUse`

## security

calling `owner_request_approval` from MCP or CLI is advisory. real blocking comes from hooks or a harness gate, and an agent with shell as the same OS user can still edit hooks or stop the daemon
