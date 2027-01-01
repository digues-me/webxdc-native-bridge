# Agent Guidelines for webxdc-native-bridge

## Ecosystem parity with `agent-chat-controls`, `webxdc-native`, `minai`, and `digues`
- This bridge consumes `agent-chat-controls` (transport-agnostic primitives) and `webxdc-native` (WebXDC transport binding + canonical `.xdc` packs), both pinned by git tag. Do not re-introduce a `vendor/` tree.
- Keep bridge-only CLI, MCP, hooks, `AlwaysAllowStore`, and `SKILL.md` aligned with how `/Volumes/development/projects/digues` renders cards natively and `/Volumes/development/projects/minai` publishes them.
- **Bundle opening WebXDC status updates in a single email:** any `.xdc` card that requires an opening snapshot (`seq: 1`, such as `ask`, `secret`, `bot-config`, `assistant-task`, or any future interactive card) MUST be sent via `sendBundledWebxdcCard` (`miscSetDraft` -> `getDraft` -> `sendWebxdcStatusUpdate` on `draft.id` -> `miscSendDraft`, serialized per `chatId`). Never call `sendMsg` followed by `sendWebxdcStatusUpdate` for the opening snapshot — that sends two separate emails and causes clients to flash the raw `.xdc` attachment before `seq: 1` arrives.

## Security invariants
- **Owner-only `Always allow` grants:** Never accept caller-supplied `approvalKey`, `approvalLabel`, or `allowAlwaysLabel` over MCP (`owner_request_approval`) or CLI (`approve`). Permanent grants may only be derived inside the daemon from raw tool payloads via `hook_approve` (`deriveHookApprovalScope`) and granted when the owner explicitly taps `approve_always` on a card.
- **Bridge kill-switch visibility:** `bot-config` snapshots must always preserve bridge-owned `Always allow` permissions and the `bridge_always_allow` toggle even when an external agent passes `replaceAll: true`, and must reject reserved IDs (`bridge_*`, `allow_*`) from external input.
- **`bot-config` reducer & concurrency:** Serialize all `bot-config` mutations through the daemon's queue, enforce at most one accepted action per snapshot `seq` (spec §4), and never let bridge-initiated refreshes drop pending external actions.
- **Avatar validation:** Reject animated PNGs (APNG `acTL`), oversized images (`> 512x512` or `> 32` WebP frames), and Lottie `.json`/`.tgs` assets referencing external URLs.

## Verification
- Always run `npm run typecheck && npm run build && npm test` before finishing.
