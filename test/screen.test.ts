import assert from "node:assert/strict";
import test from "node:test";
import {
  buildScreenActionEnvelope,
  buildScreenEnvelope,
  buildWaitingScreenSnapshot,
  decodeJpegFrame,
  encodeJpegFrame,
  getScreenXdcBuffer,
  reduceScreenUpdates,
} from "../src/screen.ts";

test("webxdc-native-bridge screen v1 helpers, pack, and 0x04 framing", () => {
  const pack = getScreenXdcBuffer();
  assert.ok(pack.byteLength > 100 && pack.byteLength < 64 * 1024);

  const waiting = buildWaitingScreenSnapshot({
    title: "Sign in",
    reason: "Manual CAPTCHA required",
    target: { id: "tab-1", kind: "browser-tab", label: "Browser" },
    viewport: { width: 1280, height: 800 },
    expiresAt: 1798395600,
  });
  assert.equal(waiting.ok, true);
  if (!waiting.ok) return;

  const env = buildScreenEnvelope(waiting.snapshot, { isOpening: true });
  assert.ok(env.notify?.["*"]);

  const sid = "0123456789abcdef0123456789abcdef";
  const actEnv = buildScreenActionEnvelope({ action: "connect", sid, mode: "control" });
  const reduced = reduceScreenUpdates([{ payload: waiting.snapshot }, { payload: actEnv.payload }]);
  assert.equal(reduced.snapshot?.state, "waiting");
  assert.deepEqual(reduced.pendingAction, { action: "connect", sid, mode: "control" });

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const decoded = decodeJpegFrame(encodeJpegFrame(sid, 1, jpeg));
  assert.ok(decoded);
  assert.deepEqual(Array.from(decoded.body), Array.from(jpeg));
});
