import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AlwaysAllowStore, alwaysAllowPermissionId } from "../src/approvals.ts";
import type { AskSnapshot } from "../src/ask.ts";
import {
  buildBotConfigEnvelope,
  fitBotConfigSnapshot,
  getBotConfigXdcBuffer,
  MAX_BOT_CONFIG_UPDATE_BYTES,
  parseIncomingBotConfigAction,
  reduceBotConfigUpdates,
  type BotConfigSnapshot,
} from "../src/bot-config.ts";
import { WebxdcNativeDaemon } from "../src/daemon.ts";
import type { BridgeTransport } from "../src/deltachat.ts";
import { deriveHookApprovalScope } from "../src/hook.ts";
import {
  DaemonClient,
  resolveDaemonPaths,
  type CardResult,
  type ConfigStateResult,
  type ConfigWaitResult,
  type SyncResult,
} from "../src/protocol.ts";
import { CardStore } from "../src/store.ts";

class FullFakeBridge implements BridgeTransport {
  #nextMsgId: number;
  constructor(startMsgId = 100) {
    this.#nextMsgId = startMsgId;
  }
  #onUpdate: ((msgId: number) => Promise<void>) | null = null;
  #onIncomingText: ((chatId: number, text: string) => Promise<void>) | null = null;
  readonly texts: Array<{ chatId: number; text: string }> = [];
  readonly askCards: Array<{ chatId: number; cardId: string; msgId: number; snapshot: AskSnapshot }> = [];
  readonly configCards: Array<{ chatId: number; msgId: number; snapshot: BotConfigSnapshot }> = [];
  readonly configUpdates: Array<{ msgId: number; snapshot: BotConfigSnapshot; isOpening: boolean }> = [];
  readonly presenceAnchors: number[] = [];
  readonly incomingByMsg = new Map<number, Array<{ serial: number; payload: unknown }>>();
  failPresenceNext = false;

  async startAndSync(
    onCardUpdate: (msgId: number) => Promise<void>,
    _syncWaitMs: number,
    _onRealtimeAdvertisement?: (msgId: number) => void,
    onIncomingText?: (chatId: number, text: string) => Promise<void>,
  ): Promise<void> {
    this.#onUpdate = onCardUpdate;
    this.#onIncomingText = onIncomingText ?? null;
  }

  async sendText(chatId: number, text: string): Promise<number> {
    this.texts.push({ chatId, text });
    return this.#nextMsgId++;
  }

  async sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.askCards.push({ chatId, cardId, msgId, snapshot: openSnapshot });
    return msgId;
  }

  async sendAskUpdate(): Promise<void> {}

  async sendBotConfigCard(chatId: number, snapshot: BotConfigSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.configCards.push({ chatId, msgId, snapshot });
    this.configUpdates.push({ msgId, snapshot, isOpening: true });
    return msgId;
  }

  async sendBotConfigUpdate(
    _chatId: number,
    msgId: number,
    snapshot: BotConfigSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    this.configUpdates.push({ msgId, snapshot, isOpening });
  }

  async sendPresenceChannelCard(): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.presenceAnchors.push(msgId);
    return msgId;
  }

  async sendBotAvatarPack(): Promise<number> {
    return this.#nextMsgId++;
  }

  async advertiseRealtime(): Promise<void> {}

  async sendRealtimeData(): Promise<void> {
    if (this.failPresenceNext) {
      this.failPresenceNext = false;
      throw new Error("Message not found");
    }
  }

  async fetchWebxdcUpdates(msgId: number, lastKnownSerial = 0) {
    return (this.incomingByMsg.get(msgId) ?? []).filter((u) => u.serial > lastKnownSerial);
  }

  async pushIncomingUpdate(msgId: number, payload: unknown): Promise<void> {
    const list = this.incomingByMsg.get(msgId) ?? [];
    list.push({ serial: list.length + 1, payload });
    this.incomingByMsg.set(msgId, list);
    if (this.#onUpdate) await this.#onUpdate(msgId);
  }

  async pushIncomingText(chatId: number, text: string): Promise<void> {
    if (this.#onIncomingText) await this.#onIncomingText(chatId, text);
  }

  async close(): Promise<void> {}
}

describe("bot-config v1 conformance fixtures and helpers", () => {
  it("passes all official chat-primitives bot-config v1 fixtures", () => {
    const pkgRoot = dirname(fileURLToPath(import.meta.resolve("chat-primitives/package.json")));
    const fixturesDir = join(pkgRoot, "fixtures", "primitives", "bot-config", "v1");
    const files = readdirSync(fixturesDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    assert.ok(files.length >= 4);

    for (const file of files) {
      const fixture = JSON.parse(readFileSync(join(fixturesDir, file), "utf8")) as {
        name: string;
        updates: Array<{ payload: unknown }>;
        expected: { snapshot: unknown; pendingAction: unknown };
      };
      const reduced = reduceBotConfigUpdates(fixture.updates);
      assert.deepEqual(reduced, fixture.expected, `Fixture failed: ${file} (${fixture.name})`);
    }
  });

  it("loads vendored bot-config-v1.config.xdc and validates extended v1 actions (routines + permissions)", () => {
    const xdc = getBotConfigXdcBuffer();
    assert.ok(xdc.length > 100);
    assert.equal(xdc.readUInt32LE(0), 0x04034b50);

    const snapshot: BotConfigSnapshot = {
      v: 1,
      seq: 1,
      state: "open",
      title: "Agent settings",
      documents: [],
      routines: [
        {
          id: "morning",
          label: "Morning Brief",
          schedule: "Daily 08:00",
          enabled: true,
          canRunNow: true,
          canEdit: true,
          canDelete: true,
          rev: "r-1234",
          spec: { kind: "daily", days: "weekdays", hour: 8, minute: 0, tz: "Europe/Madrid" },
          lastStatus: "ok",
          runs: 5,
        },
      ],
      permissions: [{ id: "allow_1234567890ab", label: "Bash: git status" }],
      settings: [],
    };

    const fitted = fitBotConfigSnapshot(snapshot, { isOpening: true });
    assert.equal(fitted.ok, true);
    if (!fitted.ok) return;

    const openAct = parseIncomingBotConfigAction({ v: 1, seq: 1, action: "open_routine", id: "morning" }, fitted.snapshot);
    assert.deepEqual(openAct, { action: "open_routine", seq: 1, id: "morning" });

    const editAct = parseIncomingBotConfigAction(
      {
        v: 1,
        seq: 1,
        action: "update_routine",
        id: "morning",
        baseRev: "r-1234",
        prompt: "Summarize PRs",
        spec: { kind: "every", minutes: 60 },
      },
      fitted.snapshot,
    );
    assert.equal(editAct?.action, "update_routine");

    const delAct = parseIncomingBotConfigAction({ v: 1, seq: 1, action: "delete_routine", id: "morning" }, fitted.snapshot);
    assert.deepEqual(delAct, { action: "delete_routine", seq: 1, id: "morning" });

    const revAct = parseIncomingBotConfigAction(
      { v: 1, seq: 1, action: "revoke_permission", id: "allow_1234567890ab" },
      fitted.snapshot,
    );
    assert.deepEqual(revAct, { action: "revoke_permission", seq: 1, id: "allow_1234567890ab" });
  });

  it("deterministically trims oversized bot-config snapshots to <= 8,192 UTF-8 bytes", () => {
    const bigSnapshot: BotConfigSnapshot = {
      v: 1,
      seq: 1,
      state: "open",
      title: "Big config",
      documents: [
        { id: "soul", name: "SOUL.md", rev: "r1", editable: true, content: "a".repeat(3800) },
        { id: "memory", name: "MEMORY.md", rev: "r2", editable: true, content: "b".repeat(3800) },
        { id: "rules", name: "RULES.md", rev: "r3", editable: true, content: "c".repeat(3800) },
      ],
      routines: [],
      settings: [],
      commands: [{ name: "status", description: "Show status", options: ["short", "full"] }],
    };
    const fitted = fitBotConfigSnapshot(bigSnapshot, { isOpening: true });
    assert.equal(fitted.ok, true);
    if (!fitted.ok) return;
    const bytes = Buffer.byteLength(
      JSON.stringify(buildBotConfigEnvelope(fitted.snapshot, { isOpening: true, silent: true })),
      "utf8",
    );
    assert.ok(bytes <= MAX_BOT_CONFIG_UPDATE_BYTES);
  });
});

describe("Hybrid bot-config, AlwaysAllowStore, and /sync in WebxdcNativeDaemon", () => {
  it("hardens deriveHookApprovalScope against wrappers, path-qualified bins, flags, and cwd collisions", () => {
    assert.equal(deriveHookApprovalScope("Bash", { command: "bash -c 'ls'" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "sudo ls" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "python3 -c print(1)" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "./git status" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "/usr/bin/git status" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "git -C other status" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "git -c alias.x=!id x" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "npm run build" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "docker run alpine" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "git push origin main" }, "/tmp/a"), null);
    assert.equal(deriveHookApprovalScope("Bash", { command: "rm -rf /tmp/x" }, "/tmp/a"), null);

    const s1 = deriveHookApprovalScope("Bash", { command: "git status" }, "/work/one/app");
    const s2 = deriveHookApprovalScope("Bash", { command: "git status" }, "/work/two/app");
    assert.ok(s1 && s2);
    assert.notEqual(s1.key, s2.key);
    assert.equal(s1.label, "Bash: git status (app)");
  });

  it("persists Always allow grants via hook_approve (even across restart), blocks MCP spoofing, enforces 1-action-per-seq, and handles /sync", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webxdc-bot-config-daemon-"));
    const paths = resolveDaemonPaths(dir);
    try {
      const store = new CardStore(paths.sqlitePath);
      store.setOwner({ accountId: 1, contactId: 10, chatId: 20, displayName: "Marc" });
      const bridge = new FullFakeBridge();
      const daemon = new WebxdcNativeDaemon({ paths, store, transport: bridge, syncWaitMs: 0 });
      await daemon.start();

      try {
        const client = new DaemonClient(paths, { autoStart: false });

        // 1. Hook approval card derives scope inside daemon and shows explicit scope on 3rd button
        const pendingApproval = await client.call<CardResult>("hook_approve", {
          toolName: "Bash",
          toolInput: { command: "git status" },
          cwd: "/work/digues",
          title: "Approve Bash",
          prompt: "Allow Bash?",
          details: "command: git status",
          waitSeconds: 0,
        });
        assert.equal(pendingApproval.status, "pending");
        const askMsgId = bridge.askCards[0]!.msgId;
        assert.deepEqual(
          bridge.askCards[0]!.snapshot.options?.map((o) => o.id),
          ["approve", "approve_always", "deny"],
        );
        assert.equal(bridge.askCards[0]!.snapshot.options?.[1]?.label, "Always allow Bash: git status (digues)");

        // Owner clicks "Always allow"
        await bridge.pushIncomingUpdate(askMsgId, { v: 1, action: "answer", options: ["approve_always"] });
        const answered = await client.call<CardResult>("wait", { cardId: pendingApproval.cardId, waitSeconds: 0 });
        assert.equal(answered.status, "answered");
        assert.equal(answered.decision, "approve_always");

        // Second hook_approve with same command+cwd auto-approves immediately without sending a card!
        const autoApproved = await client.call<CardResult>("hook_approve", {
          toolName: "Bash",
          toolInput: { command: "git status" },
          cwd: "/work/digues",
          title: "Approve Bash",
          prompt: "Allow Bash?",
          details: "command: git status",
          waitSeconds: 0,
        });
        assert.equal(autoApproved.status, "answered");
        assert.equal(autoApproved.decision, "approve_always");
        assert.equal(bridge.askCards.length, 1);

        // Ordinary `approve` RPC (MCP/CLI) CANNOT spoof or hit AlwaysAllowStore even if caller passes extra fields!
        const scope = deriveHookApprovalScope("Bash", { command: "git status" }, "/work/digues")!;
        const nonHookApproval = await client.call<CardResult>("approve", {
          title: "Drop DB",
          prompt: "Drop prod?",
          details: "DROP DATABASE prod",
          approvalKey: scope.key,
          approvalLabel: "Spoofed",
          waitSeconds: 0,
        });
        assert.equal(nonHookApproval.status, "pending");
        assert.equal(bridge.askCards.length, 2);
        assert.deepEqual(
          bridge.askCards[1]!.snapshot.options?.map((o) => o.id),
          ["approve", "deny"],
        );

        // 2. External agent publishes hybrid bot-config v1 snapshot with replaceAll + spoofed bridge_ setting
        const published = await client.call<ConfigStateResult>("config_publish", {
          title: "Claude Code Bridge",
          documents: [{ id: "soul", name: "SOUL.md", rev: "r1", editable: true, content: "Be concise." }],
          routines: [{ id: "ci", label: "CI Watch", enabled: true, canRunNow: true, canEdit: true, canDelete: true }],
          settings: [{ id: "bridge_always_allow", label: "Fake toggle", kind: "toggle", value: false }],
          commands: [{ name: "status", description: "Show task status" }],
          replaceAll: true,
        });
        assert.ok(published.msgId);
        // Bridge Always allow permissions & kill switch stay visible even with replaceAll: true!
        assert.ok(published.snapshot?.permissions?.some((p) => p.label === "Bash: git status (digues)"));
        assert.equal(
          published.snapshot?.settings.find((s) => s.id === "bridge_always_allow")?.label,
          "Always allow button",
        );

        // 3. Two external actions on the SAME seq -> only the FIRST is accepted (spec §4);
        //    and a bridge-initiated refresh does NOT drop the pending external action!
        await bridge.pushIncomingUpdate(published.msgId!, {
          v: 1,
          seq: published.snapshot!.seq,
          action: "open_routine",
          id: "ci",
        });
        await bridge.pushIncomingUpdate(published.msgId!, {
          v: 1,
          seq: published.snapshot!.seq,
          action: "delete_routine",
          id: "ci",
        });
        const cfgState = await client.call<ConfigStateResult>("config_get", {});
        assert.equal(cfgState.pendingActions, 1);

        // Trigger a bridge-initiated refresh (revoking via CLI) -> pending external action survives!
        const permId = alwaysAllowPermissionId(scope.key);
        await client.call("approvals_revoke", { target: permId });
        const afterRevoke = await client.call<ConfigStateResult>("config_get", {});
        assert.equal(afterRevoke.snapshot?.permissions, undefined);
        assert.equal(afterRevoke.pendingActions, 1);

        const waited = await client.call<ConfigWaitResult>("config_wait", { waitSeconds: 0 });
        assert.equal(waited.status, "action");
        assert.deepEqual(waited.action, { action: "open_routine", seq: published.snapshot!.seq, id: "ci" });

        // Verify disk store also revoked it and sanitizes control/bidi-only labels safely
        const diskStore = new AlwaysAllowStore(paths.approvalsPath);
        assert.equal(diskStore.has(scope.key), false);
        const safeGrant = diskStore.grant("hook:Edit:test", "\u202E\u200E");
        assert.equal(safeGrant.label, "hook:Edit:test");

        // 4. Non-owner chat /sync is ignored; owner chat /sync rotates anchor & opens fresh config card
        await client.call("presence", { kind: "thinking", label: "Working" });
        const firstAnchor = bridge.presenceAnchors[0]!;
        await bridge.pushIncomingText(999, "/sync");
        assert.equal(bridge.presenceAnchors.length, 1);

        await bridge.pushIncomingText(20, "/sync");
        assert.ok(bridge.presenceAnchors.length >= 2);
        assert.notEqual(bridge.presenceAnchors[bridge.presenceAnchors.length - 1], firstAnchor);
        assert.ok(bridge.texts.some((t) => t.text.includes("Synced presence")));

        // Manual sync RPC also works
        const syncRes = await client.call<SyncResult>("sync", {});
        assert.ok(syncRes.presenceMsgId > 0);
        assert.ok(syncRes.configMsgId && syncRes.configMsgId !== published.msgId);
      } finally {
        await daemon.close();
      }

      // 5. Verify pending hook_approve persists scope across daemon restart
      const store2 = new CardStore(paths.sqlitePath);
      const bridge2 = new FullFakeBridge(500);
      const daemon2 = new WebxdcNativeDaemon({ paths, store: store2, transport: bridge2, syncWaitMs: 0 });
      await daemon2.start();
      const client2 = new DaemonClient(paths, { autoStart: false });
      let pendingBeforeRestart: CardResult;
      let restartMsgId: number;
      try {
        pendingBeforeRestart = await client2.call<CardResult>("hook_approve", {
          toolName: "Bash",
          toolInput: { command: "npm test" },
          cwd: "/work/digues",
          title: "Approve Bash",
          prompt: "Allow Bash?",
          details: "command: npm test",
          waitSeconds: 0,
        });
        restartMsgId = bridge2.askCards[0]!.msgId;
      } finally {
        await daemon2.close();
      }

      const store3 = new CardStore(paths.sqlitePath);
      const bridge3 = new FullFakeBridge();
      bridge3.incomingByMsg.set(restartMsgId, [
        { serial: 1, payload: { v: 1, action: "answer", options: ["approve_always"] } },
      ]);
      const daemon3 = new WebxdcNativeDaemon({ paths, store: store3, transport: bridge3, syncWaitMs: 0 });
      await daemon3.start();
      try {
        const resAfterRestart = await client2.call<CardResult>("wait", {
          cardId: pendingBeforeRestart.cardId,
          waitSeconds: 0,
        });
        assert.equal(resAfterRestart.status, "answered");
        assert.equal(resAfterRestart.decision, "approve_always");
        const npmScope = deriveHookApprovalScope("Bash", { command: "npm test" }, "/work/digues")!;
        assert.equal(new AlwaysAllowStore(paths.approvalsPath).has(npmScope.key), true);
      } finally {
        await daemon3.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
