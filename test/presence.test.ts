import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildPresenceEvent,
  encodeControlFrame,
  FRAME_TYPE_CONTROL,
  REALTIME_HEADER_BYTES,
  validateBotAvatarXdcFile,
} from "../src/presence.ts";
import { CardStore } from "../src/store.ts";

// Valid 1x1 PNG bytes (with standard 8-byte PNG signature + IHDR chunk).
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

describe("presence v1 and bot-avatar v1 helpers", () => {
  it("validates and encodes presence control frames with 21-byte binary header", () => {
    const res = buildPresenceEvent({
      kind: "thinking",
      label: "  Checking\u2028 tests\u200E ",
      ttlMs: 7000,
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.event.kind, "thinking");
    assert.equal(res.event.label, "Checking tests");
    assert.equal(res.event.ttlMs, 7000);

    const frame = encodeControlFrame("0123456789abcdef0123456789abcdef", 42, res.event);
    assert.equal(frame[0], FRAME_TYPE_CONTROL);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    assert.equal(view.getUint32(17, false), 42);
    const body = JSON.parse(new TextDecoder().decode(frame.subarray(REALTIME_HEADER_BYTES)));
    assert.deepEqual(body, res.event);
  });

  it("rejects invalid presence kinds and ttlMs out of range", () => {
    assert.equal(buildPresenceEvent({ kind: "dancing" }).ok, false);
    assert.equal(buildPresenceEvent({ kind: "thinking", ttlMs: 500 }).ok, false);
    assert.equal(buildPresenceEvent({ kind: "thinking", ttlMs: 20000 }).ok, false);
  });

  it("validates a real .avatar.xdc zip archive and rejects missing index.html or invalid PNG bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "webxdc-avatar-test-"));
    try {
      const validPath = join(dir, "bot.avatar.xdc");
      writeFileSync(join(dir, "manifest.toml"), 'name = "Bot Avatar"\n');
      writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>Avatar</body></html>");
      writeFileSync(join(dir, "native.json"), JSON.stringify({ schema: 1, type: "bot-avatar", version: 1 }));
      writeFileSync(
        join(dir, "avatar.json"),
        JSON.stringify({
          v: 1,
          rev: 2,
          poster: "idle.png",
          states: {
            idle: { file: "idle.json", loop: true },
            thinking: { file: "thinking.json", loop: true },
          },
        }),
      );
      writeFileSync(join(dir, "idle.png"), VALID_PNG);
      writeFileSync(join(dir, "idle.json"), JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 128, h: 128, layers: [] }));
      writeFileSync(join(dir, "thinking.json"), JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 128, h: 128, layers: [] }));
      execFileSync(
        "zip",
        ["-q", "-X", validPath, "manifest.toml", "index.html", "native.json", "avatar.json", "idle.png", "idle.json", "thinking.json"],
        { cwd: dir },
      );

      const valid = validateBotAvatarXdcFile(validPath);
      assert.equal(valid.ok, true);
      if (valid.ok) {
        assert.equal(valid.pack.rev, 2);
        assert.equal(valid.pack.stateCount, 2);
      }

      // Missing index.html must be rejected.
      const missingHtmlPath = join(dir, "missing-html.avatar.xdc");
      execFileSync(
        "zip",
        ["-q", "-X", missingHtmlPath, "manifest.toml", "native.json", "avatar.json", "idle.png", "idle.json", "thinking.json"],
        { cwd: dir },
      );
      assert.equal(validateBotAvatarXdcFile(missingHtmlPath).ok, false);

      // Invalid PNG bytes must be rejected.
      writeFileSync(join(dir, "idle.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const badPngPath = join(dir, "bad-png.avatar.xdc");
      execFileSync(
        "zip",
        ["-q", "-X", badPngPath, "manifest.toml", "index.html", "native.json", "avatar.json", "idle.png", "idle.json", "thinking.json"],
        { cwd: dir },
      );
      assert.equal(validateBotAvatarXdcFile(badPngPath).ok, false);

      // Oversized PNG dimensions (> 512x512) must be rejected.
      const bigPng = Buffer.from(VALID_PNG);
      bigPng.writeUInt32BE(513, 16);
      writeFileSync(join(dir, "idle.png"), bigPng);
      const bigPngPath = join(dir, "big-png.avatar.xdc");
      execFileSync(
        "zip",
        ["-q", "-X", bigPngPath, "manifest.toml", "index.html", "native.json", "avatar.json", "idle.png", "idle.json", "thinking.json"],
        { cwd: dir },
      );
      assert.equal(validateBotAvatarXdcFile(bigPngPath).ok, false);

      // APNG (PNG with acTL chunk) must be rejected (spec requires static 1-frame PNG).
      const acTlChunk = Buffer.alloc(20);
      acTlChunk.writeUInt32BE(8, 0);
      acTlChunk.write("acTL", 4, "ascii");
      acTlChunk.writeUInt32BE(2, 8);
      const apng = Buffer.concat([VALID_PNG.subarray(0, 33), acTlChunk, VALID_PNG.subarray(33)]);
      writeFileSync(join(dir, "idle.png"), apng);
      const apngPath = join(dir, "apng.avatar.xdc");
      execFileSync(
        "zip",
        ["-q", "-X", apngPath, "manifest.toml", "index.html", "native.json", "avatar.json", "idle.png", "idle.json", "thinking.json"],
        { cwd: dir },
      );
      assert.equal(validateBotAvatarXdcFile(apngPath).ok, false);

      // Lottie JSON referencing an external URL must be rejected.
      writeFileSync(join(dir, "idle.png"), VALID_PNG);
      writeFileSync(
        join(dir, "idle.json"),
        JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 128, h: 128, assets: [{ id: "a", u: "https://evil.test/", p: "x.png" }], layers: [] }),
      );
      const extUrlPath = join(dir, "ext-url.avatar.xdc");
      execFileSync(
        "zip",
        ["-q", "-X", extUrlPath, "manifest.toml", "index.html", "native.json", "avatar.json", "idle.png", "idle.json", "thinking.json"],
        { cwd: dir },
      );
      assert.equal(validateBotAvatarXdcFile(extUrlPath).ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scopes realtime anchor to owner and clears it on re-pairing", () => {
    const dir = mkdtempSync(join(tmpdir(), "webxdc-anchor-test-"));
    try {
      const store = new CardStore(join(dir, "state.sqlite"));
      const ownerA = { accountId: 1, contactId: 10, chatId: 20, displayName: "A" };
      const ownerB = { accountId: 1, contactId: 11, chatId: 21, displayName: "B" };
      store.setOwner(ownerA);
      store.setRealtimeAnchorMsgId(ownerA, 99);
      assert.equal(store.getRealtimeAnchorMsgId(ownerA), 99);
      assert.equal(store.getRealtimeAnchorMsgId(ownerB), null);

      store.setOwner(ownerB);
      assert.equal(store.getRealtimeAnchorMsgId(ownerA), null);
      assert.equal(store.getRealtimeAnchorMsgId(ownerB), null);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
