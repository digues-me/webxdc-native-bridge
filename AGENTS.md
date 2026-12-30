# Agent Guidelines for webxdc-native-bridge

## Ecosystem parity with `chat-primitives`, `minai`, and `digues`
- This bridge consumes the shared `chat-primitives` SDK (`chat-primitives/primitives` and `chat-primitives/webxdc`, pinned by git tag) for all stable v1 primitives (`ask`, `presence`, `bot-avatar`, `bot-config`, `assistant-task`), canonical `.xdc` packs, and conformance fixtures. Do not re-introduce a `vendor/` tree.
- Keep bridge-only CLI, MCP, hooks, `AlwaysAllowStore`, and `SKILL.md` aligned with how `/Volumes/development/projects/digues` renders cards natively and `/Volumes/development/projects/minai` publishes them.

## Security invariants
- **Owner-only `Always allow` grants:** Never accept caller-supplied `approvalKey`, `approvalLabel`, or `allowAlwaysLabel` over MCP (`owner_request_approval`) or CLI (`approve`). Permanent grants may only be derived inside the daemon from raw tool payloads via `hook_approve` (`deriveHookApprovalScope`) and granted when the owner explicitly taps `approve_always` on a card.
- **Bridge kill-switch visibility:** `bot-config` snapshots must always preserve bridge-owned `Always allow` permissions and the `bridge_always_allow` toggle even when an external agent passes `replaceAll: true`, and must reject reserved IDs (`bridge_*`, `allow_*`) from external input.
- **`bot-config` reducer & concurrency:** Serialize all `bot-config` mutations through the daemon's queue, enforce at most one accepted action per snapshot `seq` (spec §4), and never let bridge-initiated refreshes drop pending external actions.
- **Avatar validation:** Reject animated PNGs (APNG `acTL`), oversized images (`> 512x512` or `> 32` WebP frames), and Lottie `.json`/`.tgs` assets referencing external URLs.

## Verification
- Always run `npm run typecheck && npm run build && npm test` before finishing.
