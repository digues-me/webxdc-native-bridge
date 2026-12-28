import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AskSnapshot } from "../src/ask.ts";
import { WebxdcNativeDaemon } from "../src/daemon.ts";
import type { BridgeTransport } from "../src/deltachat.ts";
import { DaemonClient, resolveDaemonPaths, type CardResult, type StatusResult } from "../src/protocol.ts";
import { CardStore } from "../src/store.ts";

class FakeBridge implements BridgeTransport {
  #nextMsgId = 10;
  #onUpdate: ((msgId: number) => Promise<void>) | null = null;
  readonly texts: Array<{ chatId: number; text: string }> = [];
  readonly cards: Array<{ chatId: number; cardId: string; msgId: number; snapshot: AskSnapshot }> = [];
  readonly echoes: Array<{ msgId: number; snapshot: AskSnapshot; isOpening: boolean }> = [];
  readonly incomingByMsg = new Map<number, Array<{ serial: number; payload: unknown }>>();
  readonly realtimeFrames: Array<{ msgId: number; data: Uint8Array }> = [];
  readonly advertised: number[] = [];
  readonly avatars: Array<{ chatId: number; filePath: string; filename: string; msgId: number }> = [];
  failNextTerminalEcho = false;

  async startAndSync(onCardUpdate: (msgId: number) => Promise<void>): Promise<void> {
    this.#onUpdate = onCardUpdate;
  }

  async sendText(chatId: number, text: string): Promise<number> {
    this.texts.push({ chatId, text });
    return this.#nextMsgId++;
  }

  async sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.cards.push({ chatId, cardId, msgId, snapshot: openSnapshot });
    this.echoes.push({ msgId, snapshot: openSnapshot, isOpening: true });
    return msgId;
  }

  async sendAskUpdate(_chatId: number, msgId: number, snapshot: AskSnapshot, isOpening: boolean): Promise<void> {
    if (!isOpening && this.failNextTerminalEcho) {
      this.failNextTerminalEcho = false;
      throw new Error("Simulated transient network error");
    }
    this.echoes.push({ msgId, snapshot, isOpening });
  }

  async sendPresenceChannelCard(_chatId: number): Promise<number> {
    return this.#nextMsgId++;
  }

  async sendBotAvatarPack(chatId: number, filePath: string, filename: string): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.avatars.push({ chatId, filePath, filename, msgId });
    return msgId;
  }

  async advertiseRealtime(msgId: number): Promise<void> {
    this.advertised.push(msgId);
  }

  async sendRealtimeData(msgId: number, data: Uint8Array): Promise<void> {
    this.realtimeFrames.push({ msgId, data });
  }

  async fetchWebxdcUpdates(msgId: number): Promise<Array<{ serial: number; payload: unknown }>> {
    return this.incomingByMsg.get(msgId) ?? [];
  }

  async pushIncomingUpdate(msgId: number, payload: unknown): Promise<void> {
    const list = this.incomingByMsg.get(msgId) ?? [];
    list.push({ serial: list.length + 1, payload });
    this.incomingByMsg.set(msgId, list);
    if (this.#onUpdate) await this.#onUpdate(msgId);
  }

  async close(): Promise<void> {}
}

function makeTempDaemonDir() {
  const dir = mkdtempSync(join(tmpdir(), "webxdc-mcp-daemon-"));
  const paths = resolveDaemonPaths(dir);
  return {
    paths,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("WebxdcNativeDaemon over Unix socket", () => {
  it("serves two concurrent clients, enforces 0600 socket permissions, deduplicates idempotencyKey, and ignores spoofs", async () => {
    const env = makeTempDaemonDir();
    try {
      const store = new CardStore(env.paths.sqlitePath);
      store.setOwner({ accountId: 1, contactId: 10, chatId: 20, displayName: "Marc" });
      const bridge = new FakeBridge();
      const daemon = new WebxdcNativeDaemon({
        paths: env.paths,
        store,
        transport: bridge,
        syncWaitMs: 0,
        sweepIntervalMs: 50,
      });
      await daemon.start();

      try {
        const mode = statSync(env.paths.socketPath).mode & 0o777;
        assert.equal(mode, 0o600);

        const clientA = new DaemonClient(env.paths, { autoStart: false });
        const clientB = new DaemonClient(env.paths, { autoStart: false });

        const status = await clientA.call<StatusResult>("status", {});
        assert.equal(status.running, true);
        assert.equal(status.ownerPaired, true);

        // Client A sends a question with waitSeconds: 0 -> pending handle
        const opened = await clientA.call<CardResult>("ask", {
          title: "Deploy",
          origin: "digues",
          prompt: "Target?",
          options: [{ id: "prod", label: "Production", style: "primary" }],
          waitSeconds: 0,
          idempotencyKey: "deploy-1",
        });
        assert.equal(opened.status, "pending");
        assert.equal(bridge.cards.length, 1);
        assert.equal(bridge.cards[0]!.snapshot.title, "[digues] Deploy");

        // Client B retries same idempotencyKey -> returns existing card, does NOT resend
        const retry = await clientB.call<CardResult>("ask", {
          title: "Deploy",
          origin: "digues",
          prompt: "Target?",
          options: [{ id: "prod", label: "Production", style: "primary" }],
          waitSeconds: 0,
          idempotencyKey: "deploy-1",
        });
        assert.equal(retry.cardId, opened.cardId);
        assert.equal(bridge.cards.length, 1);

        // Both clients wait concurrently
        const waitA = clientA.call<CardResult>("wait", { cardId: opened.cardId, waitSeconds: 5 });
        const waitB = clientB.call<CardResult>("wait", { cardId: opened.cardId, waitSeconds: 5 });

        await new Promise((r) => setTimeout(r, 30));
        const msgId = bridge.cards[0]!.msgId;

        // Peer-injected fake snapshot is ignored
        await bridge.pushIncomingUpdate(msgId, {
          v: 1,
          seq: 99,
          state: "answered",
          kind: "question",
          prompt: "spoof",
          options: bridge.cards[0]!.snapshot.options,
          answer: { options: ["prod"] },
        });

        // Real answer arrives (plus simulate transient echo failure to verify retry!)
        bridge.failNextTerminalEcho = true;
        await bridge.pushIncomingUpdate(msgId, { v: 1, action: "answer", options: ["prod"] });

        const [resA, resB] = await Promise.all([waitA, waitB]);
        assert.equal(resA.status, "answered");
        assert.deepEqual(resA.options, ["prod"]);
        assert.deepEqual(resB, resA);

        // Wait for sweep to retry the failed terminal echo
        await new Promise((r) => setTimeout(r, 120));
        const terminalEchoes = bridge.echoes.filter((e) => !e.isOpening && e.snapshot.state === "answered");
        assert.equal(terminalEchoes.length, 1);
      } finally {
        await daemon.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("recovers open question card after restart and captures offline answer BEFORE expiring it, while enforcing strict deadline for approvals", async () => {
    const env = makeTempDaemonDir();
    try {
      let fakeNow = 1_000_000;
      const store1 = new CardStore(env.paths.sqlitePath);
      store1.setOwner({ accountId: 1, contactId: 10, chatId: 20, displayName: "Marc" });
      const bridge1 = new FakeBridge();
      const daemon1 = new WebxdcNativeDaemon({
        paths: env.paths,
        store: store1,
        transport: bridge1,
        syncWaitMs: 0,
        now: () => fakeNow,
      });
      await daemon1.start();

      const client = new DaemonClient(env.paths, { autoStart: false });
      const openedQuestion = await client.call<CardResult>("ask", {
        title: "Env",
        prompt: "Which env?",
        options: [{ id: "prod", label: "Prod" }],
        waitSeconds: 0,
        ttlSeconds: 60,
      });
      const questionMsgId = bridge1.cards[0]!.msgId;
      const openedApproval = await client.call<CardResult>("approve", {
        title: "Push",
        prompt: "Push to main?",
        details: "git push origin main",
        waitSeconds: 0,
        ttlSeconds: 60,
      });
      const approvalMsgId = bridge1.cards[1]!.msgId;
      await daemon1.close();

      // Advance clock past expiry while daemon is offline, AND owner replied while offline
      fakeNow += 120_000;
      const store2 = new CardStore(env.paths.sqlitePath);
      const bridge2 = new FakeBridge();
      bridge2.incomingByMsg.set(questionMsgId, [
        { serial: 1, payload: { v: 1, action: "answer", options: ["prod"] } },
      ]);
      bridge2.incomingByMsg.set(approvalMsgId, [
        { serial: 1, payload: { v: 1, action: "answer", options: ["approve"] } },
      ]);
      const daemon2 = new WebxdcNativeDaemon({
        paths: env.paths,
        store: store2,
        transport: bridge2,
        syncWaitMs: 0,
        now: () => fakeNow,
      });
      await daemon2.start();

      try {
        const qRes = await client.call<CardResult>("wait", { cardId: openedQuestion.cardId, waitSeconds: 0 });
        assert.equal(qRes.status, "answered");
        assert.deepEqual(qRes.options, ["prod"]);

        const aRes = await client.call<CardResult>("wait", { cardId: openedApproval.cardId, waitSeconds: 0 });
        assert.equal(aRes.status, "expired");
      } finally {
        await daemon2.close();
      }
    } finally {
      env.cleanup();
    }
  });

  it("rejects idempotencyKey reuse for different content, purges orphaned intents, and survives null JSON + abrupt disconnect", async () => {
    const env = makeTempDaemonDir();
    try {
      const store = new CardStore(env.paths.sqlitePath);
      store.setOwner({ accountId: 1, contactId: 10, chatId: 20, displayName: "Marc" });
      // Seed an orphaned intent (msg_id = NULL) left behind by a crash before send
      store.createCardIntent({
        cardId: "c_orphan",
        idempotencyKey: "orphan-key",
        kind: "approval",
        chatId: 20,
        openSnapshot: {
          v: 1,
          seq: 1,
          state: "open",
          kind: "approval",
          title: "Orphan",
          prompt: "Orphan?",
          details: "x",
          selection: "single",
          options: [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny", label: "Deny", style: "destructive" },
          ],
          allowFreeText: false,
        },
        expiresAt: Date.now() + 60_000,
        now: Date.now(),
      });

      const bridge = new FakeBridge();
      const daemon = new WebxdcNativeDaemon({ paths: env.paths, store, transport: bridge, syncWaitMs: 0 });
      await daemon.start();

      try {
        // Orphaned intent must have been purged on startup
        assert.equal(store.getCard("c_orphan"), null);

        // Send malformed JSON `null` and abruptly destroy socket -> daemon must stay alive
        await new Promise<void>((resolve) => {
          const raw = createConnection(env.paths.socketPath);
          raw.on("connect", () => {
            raw.write("null\n");
            raw.destroy();
            resolve();
          });
        });

        const client = new DaemonClient(env.paths, { autoStart: false });
        const first = await client.call<CardResult>("approve", {
          title: "Delete tmp",
          prompt: "Allow rm?",
          details: "rm -rf ./tmp",
          waitSeconds: 0,
          idempotencyKey: "shared-key",
        });
        assert.equal(first.status, "pending");

        // Reusing same idempotencyKey for a DIFFERENT action must reject!
        await assert.rejects(
          client.call<CardResult>("approve", {
            title: "Drop DB",
            prompt: "Allow DROP?",
            details: "DROP DATABASE prod",
            waitSeconds: 0,
            idempotencyKey: "shared-key",
          }),
          /already used for a different card/,
        );
      } finally {
        await daemon.close();
      }
    } finally {
      env.cleanup();
    }
  });
});
