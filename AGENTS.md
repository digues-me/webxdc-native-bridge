# Agent Guidelines for webxdc-native-bridge

## Ecosystem parity with `webxdc-native`, `minai`, and `digues`
- This bridge must stay aligned with all stable `webxdc-native` v1 types (`ask`, `presence`, `bot-avatar`, `bot-config`) and with how `/Volumes/development/projects/digues` renders them natively and `/Volumes/development/projects/minai` publishes them.
- Keep `vendor/` fallbacks and conformance fixtures synced with `/Volumes/development/projects/webxdc-native` and record the upstream commit in each `vendor/<type>/UPSTREAM.md`.

## Security invariants
- **Owner-only `Always allow` grants:** Never accept caller-supplied `approvalKey`, `approvalLabel`, or `allowAlwaysLabel` over MCP (`owner_request_approval`) or CLI (`approve`). Permanent grants may only be derived inside the daemon from raw tool payloads via `hook_approve` (`deriveHookApprovalScope`) and granted when the owner explicitly taps `approve_always` on a card.
- **Bridge kill-switch visibility:** `bot-config` snapshots must always preserve bridge-owned `Always allow` permissions and the `bridge_always_allow` toggle even when an external agent passes `replaceAll: true`, and must reject reserved IDs (`bridge_*`, `allow_*`) from external input.
- **`bot-config` reducer & concurrency:** Serialize all `bot-config` mutations through the daemon's queue, enforce at most one accepted action per snapshot `seq` (spec §4), and never let bridge-initiated refreshes drop pending external actions.
- **Avatar validation:** Reject animated PNGs (APNG `acTL`), oversized images (`> 512x512` or `> 32` WebP frames), and Lottie `.json`/`.tgs` assets referencing external URLs.

## Verification
- Always run `npm run typecheck && npm run build && npm test` before finishing.
