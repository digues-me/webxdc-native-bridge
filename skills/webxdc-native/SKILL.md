---
name: webxdc-native
description: >-
  Talk to the paired human owner over encrypted 1:1 Delta Chat / Digues using
  native interactive `webxdc-native` cards (starting with `ask` v1: single
  question, 2-4 question `1/N` batches, and approvals) via the local
  `webxdc-native` CLI.
---

# webxdc-native (Delta Chat / Digues owner bridge)

Use the local `webxdc-native` CLI whenever you need a decision, structured choice, or short status update with the human owner on their phone.

## Rules

- **Never put secrets, tokens, passwords, or private keys** in messages or cards — WebXDC updates stay in the encrypted chat history.
- Keep text concise and phone-friendly. Prefer structured `ask` cards over multi-paragraph prose.
- Always pass `--key <idempotencyKey>` with a unique key per distinct question/action (reusing a key with different content fails with a conflict error).
- For shell tools with short command timeouts, pass `--wait 30` and resume with `webxdc-native wait --card <cardId> --wait 30` until `status` is no longer `pending`.
- Remember: `webxdc-native approve` called by an agent is **advisory**; real tool-level enforcement comes from configuring `webxdc-native hook` in Claude Code or Codex.

## Commands

Send a short plain-text update:
```bash
webxdc-native send --text "Build passed. Ready to deploy."
```

Ask a single question and wait for the answer:
```bash
webxdc-native ask --key deploy-env-1 --json '{
  "title": "Deploy",
  "prompt": "Which environment should I deploy to?",
  "options": [
    {"id": "staging", "label": "Staging", "style": "primary"},
    {"id": "prod", "label": "Production"}
  ]
}'
```

Ask a 2-4 question `1/N` batch card (atomic submit):
```bash
webxdc-native ask --key setup-batch-1 --json '{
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

Resume waiting on a pending card handle:
```bash
webxdc-native wait --card c_7f34... --wait 300
```

Cancel an open card:
```bash
webxdc-native cancel --card c_7f34...
```
