---
name: webxdc-native
description: >-
  Talk to the paired human owner over encrypted 1:1 Delta Chat / Digues using
  native interactive webxdc-native cards (starting with ask v1: single question,
  2-4 question 1/N batches, and approvals) via the local webxdc-native CLI.
---

# webxdc-native

use the local `webxdc-native` cli when you need a quick answer, a structured choice, or a short status update with the human owner on their phone

## rules

- never put secrets, tokens, passwords, or private keys in messages or cards, since webxdc updates stay in the encrypted chat history
- keep messages short and easy to read on a phone screen. use structured `ask` cards instead of long lists in plain text
- always pass a unique `--key <idempotencyKey>` per distinct question or action so retries reuse the same card (reusing a key with different content fails with a conflict error)
- if your shell tool has a short timeout, pass `--wait 30` and resume with `webxdc-native wait --card <cardId> --wait 30` until `status` is no longer `pending`
- calling `webxdc-native approve` directly is advisory; real tool blocking comes from `webxdc-native hook`

## commands

send a short text update:
```bash
webxdc-native send --text "build passed, ready to deploy"
```

ask one question and wait:
```bash
webxdc-native ask --key deploy-env-1 --wait 60 --json '{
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
webxdc-native ask --key setup-batch-1 --wait 60 --json '{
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
webxdc-native wait --card c_7f34... --wait 60
```

cancel an open card:
```bash
webxdc-native cancel --card c_7f34...
```
