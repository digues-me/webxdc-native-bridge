import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCapabilitiesFrame } from "webxdc-native";
import { WebxdcNativeDaemon } from "../src/daemon.ts";
import { CardStore } from "../src/store.ts";
import type { BridgeTransport } from "../src/deltachat.ts";
import type { DaemonPaths } from "../src/protocol.ts";

function makePaths(dir: string): DaemonPaths {
  return {
    dataDir: dir,
    dbPath: join(dir, "state.sqlite"),
    socketPath: join(dir, "bridge.sock"),
    pidPath: join(dir, "bridge.pid"),
    dcDir: join(dir, "dc"),
    xdcDir: join(dir, "xdc"),
    approvalsPath: join(dir, "approvals.json"),
  };
}

function makeFakeTransport(): BridgeTransport {
  return {
    async sendText() { return 1; },
    async sendAskCard() { return 2; },
    async sendAskUpdate() {},
    async sendPresenceChannelCard() { return 77; },
    async sendBotAvatarPack() { return 3; },
    async advertiseRealtime() {},
    async sendRealtimeData() {},
    async fetchWebxdcUpdates() { return []; },
    async startAndSync() {},
    async close() {},
  };
}

test("daemon caches advisory peer capabilities per device sid with monotonic n and TTL expiry", () => {
  const dir = mkdtempSync(join(tmpdir(), "wnb-caps-"));
  try {
    let nowMs = 10_000;
    const store = new CardStore(join(dir, "state.sqlite"));
    const owner = { accountId: 1, contactId: 10, chatId: 42, displayName: "Owner", pairedAt: "2026-12-31T00:00:00Z" };
    store.setOwner(owner);
    store.setRealtimeAnchorMsgId(owner, 77);

    const daemon = new WebxdcNativeDaemon({
      paths: makePaths(dir),
      store,
      transport: makeFakeTransport(),
      now: () => nowMs,
    });

    const sidA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const sidB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // Wrong msgId is ignored
    daemon.handleRealtimeData(
      999,
      encodeCapabilitiesFrame(sidA, 0, { v: 1, t: "capabilities", controls: { secret: [1] }, ttlMs: 60_000 }),
    );
    assert.deepEqual(daemon.getPeerCapabilities(), {});

    // Valid frame from device A
    daemon.handleRealtimeData(
      77,
      encodeCapabilitiesFrame(sidA, 0, { v: 1, t: "capabilities", controls: { ask: [1], secret: [1], html: [1] }, ttlMs: 120_000 }),
    );
    // Duplicate n=0 from device A is ignored
    daemon.handleRealtimeData(
      77,
      encodeCapabilitiesFrame(sidA, 0, { v: 1, t: "capabilities", controls: { ask: [1] }, ttlMs: 120_000 }),
    );
    // Valid frame from device B with shorter TTL
    daemon.handleRealtimeData(
      77,
      encodeCapabilitiesFrame(sidB, 0, { v: 1, t: "capabilities", controls: { ask: [1], form: [1] }, ttlMs: 60_000 }),
    );

    assert.deepEqual(daemon.getPeerCapabilities(), {
      ask: [1],
      form: [1],
      html: [1],
      secret: [1],
    });

    // Advance past device B expiry (60s) while device A is still active
    nowMs += 70_000;
    assert.deepEqual(daemon.getPeerCapabilities(), {
      ask: [1],
      html: [1],
      secret: [1],
    });

    // Advance past device A expiry
    nowMs += 60_000;
    assert.deepEqual(daemon.getPeerCapabilities(), {});
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
