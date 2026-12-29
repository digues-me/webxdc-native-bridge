---
name: webxdc-native-bridge
description: >-
  Talk to the paired human owner over encrypted 1:1 Delta Chat using
  webxdc-native v1 primitives (ask cards, approvals with Always allow, live
  presence, bot-avatar packs, silent bot-config cards, live assistant-task
  progress cards, and /sync anchor recovery) through the local
  webxdc-native-bridge CLI
---

# webxdc-native-bridge

use the local `webxdc-native-bridge` cli when you need a quick answer, a choice, or a short update with the owner on their device

## rules

- never put secrets, tokens, passwords, or private keys in messages or cards, since webxdc updates stay in the chat history
- keep messages short for a phone screen. use `ask` cards instead of long option lists in plain text
- pass a unique `--key <idempotencyKey>` per `ask` or `approve` call so retries reuse the same card (reusing a key with different content fails)
- if your shell tool has a short timeout, pass `--wait 30` and resume with `webxdc-native-bridge wait --card <cardId> --wait 30` until `status` is no longer `pending`
- `webxdc-native-bridge approve` is advisory; real tool blocking comes from `webxdc-native-bridge hook`

## commands

send a short text update:
```bash
webxdc-native-bridge send --text "build passed, ready to deploy"
```

ask one question and wait:
```bash
webxdc-native-bridge ask --key deploy-env-1 --wait 60 --json '{
  "title": "Deploy",
  "prompt": "Which environment should I deploy to?",
  "options": [
    {"id": "staging", "label": "Staging", "style": "primary"},
    {"id": "prod", "label": "Production"}
  ]
}'
```

ask 2 to 4 questions in a single `1/N` card (submitted together):
```bash
webxdc-native-bridge ask --key setup-batch-1 --wait 60 --json '{
  "title": "Project setup",
  "questions": [
    {
      "id": "db",
      "prompt": "Database?",
      "options": [{"id": "sqlite", "label": "SQLite", "style": "primary"}, {"id": "pg", "label": "PostgreSQL"}]
    },
    {
      "id": "env",
      "prompt": "Targets?",
      "selection": "multiple",
      "allowFreeText": true,
      "options": [{"id": "docker", "label": "Docker"}, {"id": "vps", "label": "VPS"}]
    }
  ]
}'
```

keep waiting on a pending card:
```bash
webxdc-native-bridge wait --card c_7f34... --wait 60
```

cancel an open card:
```bash
webxdc-native-bridge cancel --card c_7f34...
```

send ephemeral live activity (`presence` v1 over `webxdc_realtime`; status frames are ephemeral after a one-time tiny anchor message):
```bash
webxdc-native-bridge presence --kind thinking --label "Checking tests..." --ttl-ms 8000
webxdc-native-bridge presence --kind idle
```

upload a custom animated avatar pack (`bot-avatar` v1):
```bash
webxdc-native-bridge avatar --file /path/to/bot.avatar.xdc
```

publish or update a silent `bot-config` v1 card (bridge-owned `Always allow` permissions, bridge settings, and `/sync` command are merged automatically unless `--replace-all` is passed):
```bash
webxdc-native-bridge config publish --json '{
  "title": "Agent Settings",
  "documents": [{"id": "soul", "name": "SOUL.md", "rev": "r1", "editable": true, "content": "Be concise."}],
  "commands": [{"name": "status", "description": "Show current task status"}]
}'
webxdc-native-bridge config wait --wait 60
```

inspect or revoke `Always allow` permissions, or re-sync anchors (`/sync`):
```bash
webxdc-native-bridge approvals list
webxdc-native-bridge approvals revoke --target "Bash: git status"
webxdc-native-bridge sync
```

track a background job with a live `assistant-task` v1 card (persistent checkpoints via `task update`/`done`/`fail`/`stop`, ephemeral realtime ticks via `task tick`, and user stop polling via `task wait-stop`):
```bash
webxdc-native-bridge task start --json '{
  "title": "Review webclient login",
  "statusLine": "Checking network logs",
  "canStop": true,
  "steps": [
    {"id": "s1", "label": "Inspect logs", "state": "running"},
    {"id": "s2", "label": "Run tests", "state": "pending"}
  ]
}'
webxdc-native-bridge task tick --task t_1234... --status "Tracing session cookies" --progress 0.45
webxdc-native-bridge task wait-stop --task t_1234... --wait 30
webxdc-native-bridge task done --task t_1234... --status "Completed" --result "All login checks passed" --notify
```
