import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import {
  CAPABILITIES_DEFAULT_TTL_MS,
  mergeActiveDeviceCapabilities,
  type DeviceCapabilityEntry,
} from "agent-chat-controls";
import { decodeCapabilitiesFrame } from "webxdc-native";
import { AlwaysAllowStore, isAlwaysAllowPermissionId } from "./approvals.ts";
import {
  buildOpenApprovalSnapshot,
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildTerminalSnapshot,
  formatOriginTitle,
  parseIncomingAction,
  sliceCodePoints,
  type AskSnapshot,
  type TerminalOutcome,
} from "./ask.ts";
import {
  buildAssistantTaskSnapshot,
  buildAssistantTaskTick,
  isAssistantTaskTerminalState,
  parseIncomingAssistantTaskStopAction,
  type AssistantTaskSnapshotInput,
} from "./assistant-task.ts";
import {
  fitBotConfigSnapshot,
  parseIncomingBotConfigAction,
  type BotConfigCommand,
  type BotConfigPermission,
  type BotConfigSetting,
  type BotConfigSnapshot,
  type BotConfigSnapshotInput,
} from "./bot-config.ts";
import type { BridgeTransport } from "./deltachat.ts";
import { deriveHookApprovalScope } from "./hook.ts";
import {
  buildPresenceEvent,
  encodeControlFrame,
  type PresenceEvent,
  validateBotAvatarXdcFile,
} from "./presence.ts";
import { BridgeSecretBroker } from "./secret.ts";
import type {
  ApprovalsClearResult,
  ApprovalsListResult,
  ApprovalsRevokeParams,
  SecretCheckParams,
  SecretCheckResult,
  SecretHttpRequestParams,
  SecretHttpRequestResult,
  SecretRequestParams,
  SecretRequestResult,
  ApprovalsRevokeResult,
  ApproveParams,
  AskParams,
  AvatarParams,
  AvatarResult,
  CancelParams,
  CardResult,
  ConfigPublishParams,
  ConfigStateResult,
  ConfigWaitParams,
  ConfigWaitResult,
  DaemonPaths,
  HookApproveParams,
  PresenceParams,
  PresenceResult,
  RpcRequest,
  RpcResponse,
  SendParams,
  StatusResult,
  SyncResult,
  TaskGetParams,
  TaskResult,
  TaskStartParams,
  TaskTickParams,
  TaskTickResult,
  TaskUpdateParams,
  TaskWaitStopParams,
  TaskWaitStopResult,
  WaitParams,
} from "./protocol.ts";
import {
  CardStore,
  type StoredBotConfigState,
  type StoredCardRow,
  type StoredConfigActionRow,
  type StoredTaskRow,
} from "./store.ts";

export interface DaemonOptions {
  readonly paths: DaemonPaths;
  readonly store: CardStore;
  readonly transport: BridgeTransport;
  readonly syncWaitMs?: number;
  readonly sweepIntervalMs?: number;
  readonly now?: () => number;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}

export class WebxdcNativeDaemon {
  readonly #paths: DaemonPaths;
  readonly #store: CardStore;
  readonly #approvals: AlwaysAllowStore;
  readonly #secrets = new BridgeSecretBroker();
  readonly #transport: BridgeTransport;
  readonly #events = new EventEmitter();
  readonly #sockets = new Set<Socket>();
  readonly #now: () => number;
  readonly #syncWaitMs: number;
  readonly #sweepIntervalMs: number;
  readonly #cardLastSerial = new Map<number, number>();
  readonly #lastTaskTickFrame = new Map<number, Uint8Array>();
  readonly #peerCapabilities = new Map<string, DeviceCapabilityEntry>();
  readonly #lastCapsSeqBySid = new Map<string, number>();
  #botConfigQueue: Promise<unknown> = Promise.resolve();
  #taskQueue: Promise<unknown> = Promise.resolve();
  #server: Server | null = null;
  #sweepTimer: NodeJS.Timeout | null = null;
  #closed = false;
  readonly #realtimeSid = randomBytes(16).toString("hex");
  #realtimeSeq = 0;
  readonly #advertisedMsgIds = new Set<number>();
  #anchorPromise: Promise<number> | null = null;
  #lastPresenceSentAt = 0;
  #lastPresenceKey = "";
  #presenceGen = 0;
  #activePresence: { msgId: number; event: PresenceEvent; frame: Uint8Array; startedAt: number } | null = null;
  #presenceRefreshTimer: NodeJS.Timeout | null = null;
  #presenceBurstTimers: NodeJS.Timeout[] = [];
  #warmJoinTimer: NodeJS.Timeout | null = null;

  constructor(options: DaemonOptions) {
    this.#paths = options.paths;
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#approvals = new AlwaysAllowStore(options.paths.approvalsPath, { now: this.#now });
    this.#transport = options.transport;
    this.#syncWaitMs = options.syncWaitMs ?? 2_000;
    this.#sweepIntervalMs = options.sweepIntervalMs ?? 5_000;
    this.#events.setMaxListeners(128);
  }

  async start(): Promise<void> {
    mkdirSync(dirname(this.#paths.socketPath), { recursive: true, mode: 0o700 });

    // 1. Acquire Delta Chat accounts.lock and sync BEFORE touching the socket,
    // so a competing `serve` that fails the lock never unlinks a live daemon's socket.
    await this.#transport.startAndSync(
      async (msgId) => {
        try {
          await this.processUpdatesForMsg(msgId);
        } catch {
          // Never crash the daemon on transient RPC read errors.
        }
      },
      this.#syncWaitMs,
      (msgId) => {
        this.#handleRealtimeAdvertisement(msgId);
      },
      async (chatId, text) => {
        try {
          await this.#handleIncomingText(chatId, text);
        } catch {
          // Never crash the daemon on incoming chat commands.
        }
      },
      (msgId, data) => {
        this.handleRealtimeData(msgId, data);
      },
    );

    this.#warmJoinPersistedAnchor();

    // 2. Purge any orphaned card intents left behind by a crash before send completed.
    this.#store.purgeOrphanedIntents();

    // 3. Re-read updates for all open cards, active tasks, and live bot-config card to capture offline owner responses.
    for (const card of this.#store.getOpenCards()) {
      if (card.msgId !== null) {
        try {
          await this.processUpdatesForMsg(card.msgId);
        } catch {
          // Continue startup even if one message fails to fetch.
        }
      }
    }
    for (const task of this.#store.getActiveTasks()) {
      if (task.msgId !== null) {
        try {
          await this.#processTaskUpdates(task.msgId);
        } catch {
          // Continue startup even if one task fails to fetch.
        }
      }
    }
    const ownerOnStart = this.#store.getOwner();
    if (ownerOnStart) {
      const cfg = this.#store.getBotConfigState(ownerOnStart);
      if (cfg && cfg.snapshot.state === "open") {
        try {
          await this.#processBotConfigUpdates(cfg.msgId);
        } catch {
          // Continue startup even if bot-config update fetch fails.
        }
      }
    }

    // 4. Retry any terminal echoes that did not complete before a previous crash.
    await this.#retryPendingEchoes();

    // 5. Sweep expired cards after initial sync.
    await this.#sweepExpiredCards();

    this.#sweepTimer = setInterval(() => {
      void this.#sweepExpiredCards();
      void this.#retryPendingEchoes();
    }, this.#sweepIntervalMs);
    this.#sweepTimer.unref();

    // 6. Only now unlink any stale socket file and start listening.
    if (existsSync(this.#paths.socketPath)) {
      try {
        unlinkSync(this.#paths.socketPath);
      } catch {
        // Ignore stale socket removal errors.
      }
    }

    await new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => this.#handleSocket(socket));
      server.once("error", reject);
      server.listen(this.#paths.socketPath, () => {
        try {
          chmodSync(this.#paths.socketPath, 0o600);
        } catch {
          // Ignore chmod error on non-POSIX systems.
        }
        this.#server = server;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    this.#clearPresenceTimers();
    if (this.#warmJoinTimer) {
      clearTimeout(this.#warmJoinTimer);
      this.#warmJoinTimer = null;
    }
    for (const socket of this.#sockets) {
      socket.destroy();
    }
    this.#sockets.clear();
    if (this.#server) {
      await new Promise<void>((resolve) => this.#server!.close(() => resolve()));
      this.#server = null;
    }
    if (existsSync(this.#paths.socketPath)) {
      try {
        unlinkSync(this.#paths.socketPath);
      } catch {
        // Ignore unlink errors.
      }
    }
    await this.#transport.close();
    this.#secrets.stop();
    this.#store.close();
  }

  async processUpdatesForMsg(msgId: number): Promise<void> {
    const owner = this.#store.getOwner();
    if (owner) {
      const pendingSecret = this.#secrets.getPendingByMsgId(msgId);
      if (pendingSecret && pendingSecret.chatId === owner.chatId) {
        const lastSerial = this.#cardLastSerial.get(msgId) ?? 0;
        const updates = await this.#transport.fetchWebxdcUpdates(msgId, lastSerial);
        for (const u of updates) {
          if (u.serial > (this.#cardLastSerial.get(msgId) ?? 0)) {
            this.#cardLastSerial.set(msgId, u.serial);
          }
          const res = this.#secrets.handleClientAction(owner.chatId, msgId, u.payload, this.#now());
          if (res.status === "ignored") continue;
          if (res.status === "retry") {
            await this.#transport.sendSecretUpdate?.(owner.chatId, msgId, res.retrySnapshot, false);
            continue;
          }
          await this.#transport.sendSecretUpdate?.(owner.chatId, msgId, res.terminalSnapshot, false);
          this.#events.emit(`secret:${res.cardId}`, res);
          break;
        }
        return;
      }
      const cfg = this.#store.getBotConfigState(owner);
      if (cfg && cfg.msgId === msgId) {
        await this.#processBotConfigUpdates(msgId);
        return;
      }
    }

    const task = this.#store.getTaskByMsgId(msgId);
    if (task) {
      await this.#processTaskUpdates(msgId);
      return;
    }

    const card = this.#store.getCardByMsgId(msgId);
    if (!card || card.status !== "pending") return;
    if (owner && card.chatId !== owner.chatId) return;
    // Enforce strict expiry deadline for approvals so stale taps after timeout never approve.
    if (card.kind === "approval" && this.#now() >= card.expiresAt) return;

    const lastSerial = this.#cardLastSerial.get(msgId) ?? 0;
    const updates = await this.#transport.fetchWebxdcUpdates(msgId, lastSerial);
    for (const u of updates) {
      if (u.serial > (this.#cardLastSerial.get(msgId) ?? 0)) {
        this.#cardLastSerial.set(msgId, u.serial);
      }
      const action = parseIncomingAction(u.payload, card.openSnapshot);
      if (!action) continue;

      let outcome: TerminalOutcome;
      if (action.action === "dismiss") {
        outcome = { state: "cancelled" };
      } else if (Array.isArray(action.answers)) {
        outcome = { state: "answered", answers: action.answers };
      } else {
        outcome = {
          state: "answered",
          options: action.options,
          text: action.text,
        };
      }

      if (
        card.kind === "approval" &&
        outcome.state === "answered" &&
        outcome.options?.[0] === "approve_always"
      ) {
        const canGrant =
          this.#store.getBridgeSettings().alwaysAllowEnabled &&
          Boolean(card.approvalKey) &&
          Boolean(card.approvalLabel);
        let granted = false;
        if (canGrant && card.approvalKey && card.approvalLabel) {
          try {
            this.#approvals.grant(card.approvalKey, card.approvalLabel);
            granted = true;
          } catch {
            granted = false;
          }
        }
        if (granted && card.approvalLabel) {
          void this.#refreshLiveBotConfig(`Always allowed: ${card.approvalLabel}`).catch(() => {});
        } else {
          outcome = { state: "answered", options: ["approve"] };
        }
      }

      const { transitioned, card: updated } = this.#store.recordTerminalOutcome(
        card.cardId,
        outcome,
        this.#now(),
      );
      if (transitioned && updated) {
        this.#cardLastSerial.delete(msgId);
        this.#events.emit(`card:${card.cardId}`, updated);
        await this.#sendTerminalEcho(updated);
      }
      return;
    }
  }

  async #sendTerminalEcho(card: StoredCardRow): Promise<void> {
    if (card.msgId === null || !card.outcome || card.echoSent) return;
    try {
      const terminal = buildTerminalSnapshot(card.openSnapshot, card.outcome);
      await this.#transport.sendAskUpdate(card.chatId, card.msgId, terminal, false);
      this.#store.markEchoSent(card.cardId, this.#now());
    } catch {
      // Leave echo_sent = 0 so the sweep retries idempotently.
    }
  }

  async #retryPendingEchoes(): Promise<void> {
    for (const card of this.#store.getPendingEchoes()) {
      await this.#sendTerminalEcho(card);
    }
  }

  async #sweepExpiredCards(): Promise<void> {
    const now = this.#now();
    for (const card of this.#store.getOpenCards()) {
      if (now < card.expiresAt) continue;

      // Re-read updates right before expiring for ordinary questions (handles Mac sleep/wake).
      // Approvals have a strict deadline and never accept answers after expiresAt.
      if (card.kind !== "approval" && card.msgId !== null) {
        try {
          await this.processUpdatesForMsg(card.msgId);
        } catch {
          // Ignore transient read failure and proceed to check state.
        }
      }
      const refreshed = this.#store.getCard(card.cardId);
      if (!refreshed || refreshed.status !== "pending") continue;

      const { transitioned, card: updated } = this.#store.recordTerminalOutcome(
        card.cardId,
        { state: "expired" },
        now,
      );
      if (transitioned && updated) {
        this.#events.emit(`card:${card.cardId}`, updated);
        await this.#sendTerminalEcho(updated);
      }
    }
  }

  #handleSocket(socket: Socket): void {
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {
      // Swallow client EPIPE/ECONNRESET so one client can never crash the daemon.
      this.#sockets.delete(socket);
    });
    socket.on("close", () => {
      this.#sockets.delete(socket);
    });

    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          void this.#dispatchLine(socket, line);
        }
        nl = buffer.indexOf("\n");
      }
    });
  }

  async #dispatchLine(socket: Socket, line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#writeResponse(socket, { id: "0", ok: false, error: "Invalid JSON request" });
      return;
    }

    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>).method !== "string"
    ) {
      this.#writeResponse(socket, { id: "0", ok: false, error: "Malformed RPC request" });
      return;
    }

    const req = parsed as RpcRequest;
    const reqId = typeof req.id === "string" ? req.id : "0";
    try {
      const result = await this.#handleMethod(req);
      this.#writeResponse(socket, { id: reqId, ok: true, result });
    } catch (err) {
      this.#writeResponse(socket, { id: reqId, ok: false, error: formatError(err) });
    }
  }

  #writeResponse(socket: Socket, resp: RpcResponse): void {
    if (!socket.destroyed && socket.writable) {
      try {
        socket.write(`${JSON.stringify(resp)}\n`);
      } catch {
        // Ignore write error on closing socket.
      }
    }
  }

  #requireOwner() {
    const owner = this.#store.getOwner();
    if (!owner) {
      throw new Error("No owner paired yet. Run `webxdc-native-bridge setup` first.");
    }
    return owner;
  }

  #checkIdempotencyConflict(
    existing: StoredCardRow,
    expectedKind: "question" | "approval",
    expectedSnapshot: AskSnapshot,
  ): void {
    if (
      existing.kind !== expectedKind ||
      JSON.stringify(existing.openSnapshot) !== JSON.stringify(expectedSnapshot)
    ) {
      throw new Error(
        `idempotencyKey "${existing.idempotencyKey}" was already used for a different card`,
      );
    }
  }

  async #handleMethod(req: RpcRequest): Promise<unknown> {
    const params = (req.params ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case "status": {
        const owner = this.#store.getOwner();
        const cfg = owner ? this.#store.getBotConfigState(owner) : null;
        const res: StatusResult = {
          running: true,
          ownerPaired: owner !== null,
          ownerDisplayName: owner?.displayName,
          openCards: this.#store.getOpenCards().length,
          activeTasks: this.#store.getActiveTasks().length,
          configMsgId: cfg && cfg.snapshot.state === "open" ? cfg.msgId : null,
          pendingConfigActions: this.#store.countPendingConfigActions(),
          alwaysAllowCount: this.#approvals.list().length,
          peerCapabilities: this.getPeerCapabilities(),
          socketPath: this.#paths.socketPath,
        };
        return res;
      }

      case "shutdown": {
        setTimeout(() => void this.close(), 10);
        return { ok: true };
      }

      case "send": {
        const sendParams = params as unknown as SendParams;
        const owner = this.#requireOwner();
        const text = typeof sendParams.text === "string" ? sendParams.text.toWellFormed().trim() : "";
        if (!text) throw new Error("text must be non-empty");
        const messageId = await this.#transport.sendText(owner.chatId, text);
        if (this.#activePresence) {
          void this.#handlePresence({ kind: "idle" }).catch(() => {});
        }
        return { messageId };
      }

      case "ask": {
        return this.#handleAsk(params as unknown as AskParams);
      }

      case "approve": {
        return this.#handleApprove(params as unknown as ApproveParams);
      }

      case "hook_approve": {
        return this.#handleHookApprove(params as unknown as HookApproveParams);
      }

      case "secret_request": {
        return this.#handleSecretRequest(params as unknown as SecretRequestParams);
      }

      case "secret_http_request": {
        return this.#handleSecretHttpRequest(params as unknown as SecretHttpRequestParams);
      }

      case "secret_check_available": {
        const p = params as unknown as SecretCheckParams;
        if (typeof p.ref !== "string" || !p.ref.trim()) throw new Error("ref is required");
        const res: SecretCheckResult = this.#secrets.checkAvailable(p.ref.trim(), p.host, this.#now());
        return res;
      }

      case "wait": {
        const waitParams = params as unknown as WaitParams;
        if (typeof waitParams.cardId !== "string" || !waitParams.cardId) {
          throw new Error("cardId is required");
        }
        const card = this.#store.getCard(waitParams.cardId);
        if (!card) throw new Error(`Unknown cardId: ${waitParams.cardId}`);
        const waited = await this.#waitForCard(card, waitParams.waitSeconds ?? 50);
        return this.#formatCardResult(waited);
      }

      case "cancel": {
        const cancelParams = params as unknown as CancelParams;
        if (typeof cancelParams.cardId !== "string" || !cancelParams.cardId) {
          throw new Error("cardId is required");
        }
        const card = this.#store.getCard(cancelParams.cardId);
        if (!card) throw new Error(`Unknown cardId: ${cancelParams.cardId}`);
        const { transitioned, card: updated } = this.#store.recordTerminalOutcome(
          card.cardId,
          { state: "cancelled" },
          this.#now(),
        );
        const finalCard = updated ?? card;
        if (transitioned) {
          this.#events.emit(`card:${card.cardId}`, finalCard);
          await this.#sendTerminalEcho(finalCard);
        }
        return this.#formatCardResult(finalCard);
      }

      case "presence": {
        return this.#handlePresence(params as unknown as PresenceParams);
      }

      case "avatar": {
        return this.#handleAvatar(params as unknown as AvatarParams);
      }

      case "config_publish": {
        return this.#handleConfigPublish(params as unknown as ConfigPublishParams);
      }

      case "config_get": {
        return this.#handleConfigGet();
      }

      case "config_wait": {
        return this.#handleConfigWait(params as unknown as ConfigWaitParams);
      }

      case "config_close": {
        return this.#handleConfigClose();
      }

      case "approvals_list": {
        const res: ApprovalsListResult = { entries: this.#approvals.list() };
        return res;
      }

      case "approvals_revoke": {
        const revokeParams = params as unknown as ApprovalsRevokeParams;
        const target = typeof revokeParams.target === "string" ? revokeParams.target.trim() : "";
        if (!target) throw new Error("target is required");
        const outcome = this.#approvals.revoke(target);
        if (outcome.ok) {
          void this.#refreshLiveBotConfig(`Revoked ${outcome.entry.label}`).catch(() => {});
          const res: ApprovalsRevokeResult = { revoked: true, entry: outcome.entry };
          return res;
        }
        const res: ApprovalsRevokeResult = { revoked: false, reason: outcome.reason };
        return res;
      }

      case "approvals_clear": {
        const cleared = this.#approvals.clear();
        if (cleared > 0) {
          void this.#refreshLiveBotConfig(`Revoked ${cleared} always-allow permission(s)`).catch(() => {});
        }
        const res: ApprovalsClearResult = { cleared };
        return res;
      }

      case "task_start": {
        return this.#handleTaskStart(params as unknown as TaskStartParams);
      }

      case "task_update": {
        return this.#handleTaskUpdate(params as unknown as TaskUpdateParams);
      }

      case "task_tick": {
        return this.#handleTaskTick(params as unknown as TaskTickParams);
      }

      case "task_get": {
        return this.#handleTaskGet(params as unknown as TaskGetParams);
      }

      case "task_wait_stop": {
        return this.#handleTaskWaitStop(params as unknown as TaskWaitStopParams);
      }

      case "sync": {
        return this.#handleSync();
      }

      default:
        throw new Error(`Unknown RPC method: ${String((req as { method: unknown }).method)}`);
    }
  }

  async #handleAsk(params: AskParams): Promise<CardResult> {
    const owner = this.#requireOwner();
    const title = formatOriginTitle(params.title, params.origin);
    const built = Array.isArray(params.questions)
      ? buildOpenBatchQuestionSnapshot({
          title,
          questions:
            params.questions.length === 1 && params.questions[0]
              ? [{ ...params.questions[0], title: formatOriginTitle(params.questions[0].title ?? params.title, params.origin) }]
              : params.questions,
        })
      : params.prompt && Array.isArray(params.options)
        ? buildOpenQuestionSnapshot({
            title,
            prompt: params.prompt,
            details: params.details,
            selection: params.selection,
            options: params.options,
            allowFreeText: params.allowFreeText,
          })
        : { ok: false as const, error: "Provide either prompt+options or questions[] (2-4 items)" };

    if (!built.ok) throw new Error(built.error);

    if (params.idempotencyKey) {
      const existing = this.#store.findByIdempotencyKey(params.idempotencyKey);
      if (existing) {
        this.#checkIdempotencyConflict(existing, "question", built.snapshot);
        const waited = await this.#waitForCard(existing, params.waitSeconds ?? 50);
        return this.#formatCardResult(waited);
      }
    }

    const now = this.#now();
    const ttlMs = Math.max(10, params.ttlSeconds ?? 1_200) * 1000;
    const cardId = `c_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    this.#store.createCardIntent({
      cardId,
      idempotencyKey: params.idempotencyKey ?? null,
      kind: "question",
      chatId: owner.chatId,
      openSnapshot: built.snapshot,
      expiresAt: now + ttlMs,
      now,
    });

    let stored: StoredCardRow;
    try {
      const msgId = await this.#transport.sendAskCard(owner.chatId, cardId, built.snapshot);
      stored = this.#store.attachCardMsgId(cardId, msgId, this.#now());
    } catch (err) {
      this.#store.deleteUnsentIntent(cardId);
      throw err;
    }

    const waited = await this.#waitForCard(stored, params.waitSeconds ?? 50);
    return this.#formatCardResult(waited);
  }

  async #handleApprove(params: ApproveParams): Promise<CardResult> {
    const owner = this.#requireOwner();
    const title = formatOriginTitle(params.title, params.origin) ?? "Approval";
    const built = buildOpenApprovalSnapshot({
      title,
      prompt: params.prompt,
      details: params.details,
      approveLabel: params.approveLabel,
      denyLabel: params.denyLabel,
    });
    if (!built.ok) throw new Error(built.error);

    if (params.idempotencyKey) {
      const existing = this.#store.findByIdempotencyKey(params.idempotencyKey);
      if (existing) {
        this.#checkIdempotencyConflict(existing, "approval", built.snapshot);
        const waited = await this.#waitForCard(existing, params.waitSeconds ?? 50);
        return this.#formatCardResult(waited);
      }
    }

    const now = this.#now();
    const ttlMs = Math.max(10, params.ttlSeconds ?? 1_200) * 1000;
    const cardId = `c_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    this.#store.createCardIntent({
      cardId,
      idempotencyKey: params.idempotencyKey ?? null,
      kind: "approval",
      chatId: owner.chatId,
      openSnapshot: built.snapshot,
      expiresAt: now + ttlMs,
      now,
    });

    let stored: StoredCardRow;
    try {
      const msgId = await this.#transport.sendAskCard(owner.chatId, cardId, built.snapshot);
      stored = this.#store.attachCardMsgId(cardId, msgId, this.#now());
    } catch (err) {
      this.#store.deleteUnsentIntent(cardId);
      throw err;
    }

    const waited = await this.#waitForCard(stored, params.waitSeconds ?? 50);
    return this.#formatCardResult(waited);
  }

  async #handleHookApprove(params: HookApproveParams): Promise<CardResult> {
    const owner = this.#requireOwner();
    const toolName = typeof params.toolName === "string" ? params.toolName.trim() : "";
    if (!toolName) throw new Error("toolName is required");
    const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : undefined;

    const bridgeSettings = this.#store.getBridgeSettings();
    const scope = bridgeSettings.alwaysAllowEnabled
      ? deriveHookApprovalScope(toolName, params.toolInput, cwd)
      : null;

    if (scope && this.#approvals.has(scope.key)) {
      return {
        cardId: "always_allow",
        status: "answered",
        decision: "approve_always",
        expiresAt: new Date(this.#now()).toISOString(),
      };
    }

    const title = formatOriginTitle(params.title, params.origin) ?? "Approval";
    const allowAlwaysLabel = scope
      ? sliceCodePoints(`Always allow ${scope.label}`, 60)
      : undefined;
    const built = buildOpenApprovalSnapshot({
      title,
      prompt: params.prompt,
      details: params.details,
      approveLabel: params.approveLabel,
      allowAlwaysLabel,
      denyLabel: params.denyLabel,
    });
    if (!built.ok) throw new Error(built.error);

    if (params.idempotencyKey) {
      const existing = this.#store.findByIdempotencyKey(params.idempotencyKey);
      if (existing) {
        this.#checkIdempotencyConflict(existing, "approval", built.snapshot);
        const waited = await this.#waitForCard(existing, params.waitSeconds ?? 50);
        return this.#formatCardResult(waited);
      }
    }

    const now = this.#now();
    const ttlMs = Math.max(10, params.ttlSeconds ?? 1_200) * 1000;
    const cardId = `c_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    this.#store.createCardIntent({
      cardId,
      idempotencyKey: params.idempotencyKey ?? null,
      kind: "approval",
      chatId: owner.chatId,
      openSnapshot: built.snapshot,
      approvalKey: scope?.key ?? null,
      approvalLabel: scope?.label ?? null,
      expiresAt: now + ttlMs,
      now,
    });

    let stored: StoredCardRow;
    try {
      const msgId = await this.#transport.sendAskCard(owner.chatId, cardId, built.snapshot);
      stored = this.#store.attachCardMsgId(cardId, msgId, this.#now());
    } catch (err) {
      this.#store.deleteUnsentIntent(cardId);
      throw err;
    }

    const waited = await this.#waitForCard(stored, params.waitSeconds ?? 50);
    return this.#formatCardResult(waited);
  }

  async #ensureRealtimeAnchorMsgId(): Promise<number> {
    const owner = this.#requireOwner();
    const existing = this.#store.getRealtimeAnchorMsgId(owner);
    if (existing !== null) return existing;
    if (this.#anchorPromise) return this.#anchorPromise;

    this.#anchorPromise = (async () => {
      try {
        const msgId = await this.#transport.sendPresenceChannelCard(owner.chatId);
        this.#store.setRealtimeAnchorMsgId(owner, msgId);
        return msgId;
      } finally {
        this.#anchorPromise = null;
      }
    })();
    return this.#anchorPromise;
  }

  #clearPresenceTimers(): void {
    if (this.#presenceRefreshTimer) {
      clearInterval(this.#presenceRefreshTimer);
      this.#presenceRefreshTimer = null;
    }
    for (const timer of this.#presenceBurstTimers) {
      clearTimeout(timer);
    }
    this.#presenceBurstTimers = [];
  }

  #scheduleRetransmitBurst(msgId: number, frame: Uint8Array, gen: number, delaysMs: number[]): void {
    for (const delayMs of delaysMs) {
      const timer = setTimeout(() => {
        if (this.#closed || this.#presenceGen !== gen) return;
        void this.#transport.sendRealtimeData(msgId, frame).catch(() => {});
      }, delayMs);
      timer.unref();
      this.#presenceBurstTimers.push(timer);
    }
  }

  handleRealtimeData(msgId: number, data: Uint8Array): void {
    const owner = this.#store.getOwner();
    if (!owner) return;
    const anchorMsgId = this.#store.getRealtimeAnchorMsgId(owner);
    if (anchorMsgId === null || msgId !== anchorMsgId) return;

    const decoded = decodeCapabilitiesFrame(data);
    if (!decoded) return;
    const prev = this.#lastCapsSeqBySid.get(decoded.sidHex);
    if (prev !== undefined && decoded.n <= prev) return;

    const nowMs = this.#now();
    const ttlMs = decoded.event.ttlMs ?? CAPABILITIES_DEFAULT_TTL_MS;
    this.#lastCapsSeqBySid.set(decoded.sidHex, decoded.n);
    this.#peerCapabilities.set(decoded.sidHex, {
      deviceId: decoded.sidHex,
      controls: decoded.event.controls,
      receivedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    });
  }

  getPeerCapabilities(): Record<string, number[]> {
    const nowMs = this.#now();
    for (const [sid, entry] of this.#peerCapabilities) {
      if (entry.expiresAtMs <= nowMs) {
        this.#peerCapabilities.delete(sid);
      }
    }
    return mergeActiveDeviceCapabilities(this.#peerCapabilities.values(), nowMs);
  }

  #handleRealtimeAdvertisement(msgId: number): void {
    const active = this.#activePresence;
    if (active && active.msgId === msgId) {
      this.#scheduleRetransmitBurst(active.msgId, active.frame, this.#presenceGen, [500, 1_500, 3_000]);
      return;
    }
    const taskFrame = this.#lastTaskTickFrame.get(msgId);
    if (taskFrame && !this.#closed) {
      void this.#transport.sendRealtimeData(msgId, taskFrame).catch(() => {});
    }
  }

  #warmJoinPersistedAnchor(): void {
    const owner = this.#store.getOwner();
    if (!owner) return;
    const anchorMsgId = this.#store.getRealtimeAnchorMsgId(owner);
    if (anchorMsgId === null) return;
    const idleBuilt = buildPresenceEvent({ kind: "idle" });
    if (!idleBuilt.ok) return;
    const idleFrame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, idleBuilt.event);
    void this.#transport.sendRealtimeData(anchorMsgId, idleFrame).catch(() => {});
    this.#warmJoinTimer = setTimeout(() => {
      this.#warmJoinTimer = null;
      if (this.#closed) return;
      void this.#transport
        .advertiseRealtime(anchorMsgId)
        .then(() => {
          this.#advertisedMsgIds.add(anchorMsgId);
        })
        .catch(() => {});
    }, 3_000);
    this.#warmJoinTimer.unref();
  }

  #evictStaleAnchorIfMissing(msgId: number, err: unknown): void {
    const msg = formatError(err);
    this.#advertisedMsgIds.delete(msgId);
    if (/not found|does not exist|no such/i.test(msg)) {
      this.#store.clearRealtimeAnchor();
    }
  }

  async #handlePresence(params: PresenceParams): Promise<PresenceResult> {
    this.#requireOwner();
    const built = buildPresenceEvent({
      kind: params.kind,
      label: params.label,
      ttlMs: params.ttlMs,
    });
    if (!built.ok) throw new Error(built.error);

    const bridgeSettings = this.#store.getBridgeSettings();
    if (!bridgeSettings.presenceEnabled && built.event.kind !== "idle") {
      return {
        sent: false,
        throttled: false,
        msgId: 0,
        kind: built.event.kind,
        ...(built.event.label ? { label: built.event.label } : {}),
        ttlMs: built.event.ttlMs,
      };
    }

    const msgId = await this.#ensureRealtimeAnchorMsgId();
    const now = this.#now();
    const key = `${built.event.kind}:${built.event.label ?? ""}`;
    const isTerminal =
      built.event.kind === "idle" || built.event.kind === "done" || built.event.kind === "error";
    const isImmediate = isTerminal || key !== this.#lastPresenceKey;

    if (!isImmediate && this.#lastPresenceSentAt > 0 && now - this.#lastPresenceSentAt < 3_000) {
      return {
        sent: false,
        throttled: true,
        msgId,
        kind: built.event.kind,
        ...(built.event.label ? { label: built.event.label } : {}),
        ttlMs: built.event.ttlMs,
      };
    }

    const gen = ++this.#presenceGen;
    this.#clearPresenceTimers();

    if (!this.#advertisedMsgIds.has(msgId)) {
      try {
        await this.#transport.advertiseRealtime(msgId);
      } catch (err) {
        this.#evictStaleAnchorIfMissing(msgId, err);
        throw err;
      }
      if (this.#presenceGen !== gen || this.#closed) {
        return {
          sent: false,
          throttled: false,
          msgId,
          kind: built.event.kind,
          ...(built.event.label ? { label: built.event.label } : {}),
          ttlMs: built.event.ttlMs,
        };
      }
      this.#advertisedMsgIds.add(msgId);
    }

    const frame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, built.event);
    try {
      await this.#transport.sendRealtimeData(msgId, frame);
    } catch (err) {
      this.#evictStaleAnchorIfMissing(msgId, err);
      throw err;
    }
    if (this.#presenceGen !== gen || this.#closed) {
      return {
        sent: true,
        msgId,
        kind: built.event.kind,
        ...(built.event.label ? { label: built.event.label } : {}),
        ttlMs: built.event.ttlMs,
      };
    }
    this.#lastPresenceSentAt = this.#now();
    this.#lastPresenceKey = key;

    if (isTerminal) {
      this.#activePresence = null;
      if (built.event.kind === "done" || built.event.kind === "error") {
        this.#scheduleRetransmitBurst(msgId, frame, gen, [500, 1_500]);
      }
    } else {
      const startedAt = this.#now();
      this.#activePresence = { msgId, event: built.event, frame, startedAt };
      this.#scheduleRetransmitBurst(msgId, frame, gen, [500, 1_500, 3_000]);
      // Only run periodic keep-alive when ttlMs >= 4000 (spec: at most once every 3s, so shorter TTLs expire naturally).
      if (built.event.ttlMs >= 4_000) {
        const refreshMs = Math.max(3_000, Math.floor(built.event.ttlMs * 0.5));
        this.#presenceRefreshTimer = setInterval(() => {
          if (this.#closed || this.#presenceGen !== gen) {
            this.#clearPresenceTimers();
            return;
          }
          if (this.#now() - startedAt > 5 * 60_000) {
            this.#clearPresenceTimers();
            this.#activePresence = null;
            return;
          }
          const refreshFrame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, built.event);
          if (this.#activePresence) {
            this.#activePresence = { ...this.#activePresence, frame: refreshFrame };
          }
          void this.#transport.sendRealtimeData(msgId, refreshFrame).catch(() => {});
        }, refreshMs);
        this.#presenceRefreshTimer.unref();
      }
    }

    return {
      sent: true,
      msgId,
      kind: built.event.kind,
      ...(built.event.label ? { label: built.event.label } : {}),
      ttlMs: built.event.ttlMs,
    };
  }

  async #handleAvatar(params: AvatarParams): Promise<AvatarResult> {
    const owner = this.#requireOwner();
    const filePath = typeof params.file === "string" ? params.file.trim() : "";
    const validated = validateBotAvatarXdcFile(filePath);
    if (!validated.ok) throw new Error(validated.error);

    const messageId = await this.#transport.sendBotAvatarPack(
      owner.chatId,
      validated.pack.filePath,
      validated.pack.filename,
    );
    // Cache the last published pack under dataDir so /sync can re-publish it without an external file path.
    try {
      if (resolve(validated.pack.filePath) !== resolve(this.#paths.cachedAvatarPackPath)) {
        mkdirSync(dirname(this.#paths.cachedAvatarPackPath), { recursive: true, mode: 0o700 });
        const tmp = `${this.#paths.cachedAvatarPackPath}.tmp-${process.pid}`;
        copyFileSync(validated.pack.filePath, tmp);
        renameSync(tmp, this.#paths.cachedAvatarPackPath);
      }
    } catch {
      // Best-effort avatar pack caching.
    }
    // Keep the bot's Delta Chat profile photo in sync with `flat` when present (otherwise `poster`) for fallback clients.
    let selfAvatarSynced = false;
    if (this.#transport.setSelfAvatar) {
      try {
        mkdirSync(this.#paths.tempDir, { recursive: true });
        const selfFilename = validated.pack.flatFilename ?? validated.pack.posterFilename;
        const selfBytes = validated.pack.flatBytes ?? validated.pack.posterBytes;
        const ext = extname(selfFilename) || ".png";
        const avatarPath = join(this.#paths.tempDir, `bot-avatar-self${ext}`);
        writeFileSync(avatarPath, selfBytes);
        await this.#transport.setSelfAvatar(avatarPath);
        selfAvatarSynced = true;
      } catch {
        selfAvatarSynced = false;
      }
    }
    // Keep the dedicated 3 KB `.presence.xdc` anchor separate from `.avatar.xdc`.

    return {
      messageId,
      rev: validated.pack.rev,
      stateCount: validated.pack.stateCount,
      selfAvatarSynced,
    };
  }

  #runBotConfigSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#botConfigQueue.then(fn, fn);
    this.#botConfigQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #buildMergedBotConfigSnapshot(
    seq: number,
    externalInput: BotConfigSnapshotInput | null,
    opts?: { notice?: string; state?: "open" | "closed"; replaceAll?: boolean; isOpening?: boolean },
  ): BotConfigSnapshot {
    const title = externalInput?.title ?? "Agent Bridge settings";
    const state = opts?.state ?? externalInput?.state ?? "open";
    const notice = opts?.notice;
    if (state === "closed") {
      const closed: BotConfigSnapshot = {
        v: 1,
        seq,
        state: "closed",
        title,
        ...(notice ? { notice } : {}),
        documents: [],
        routines: [],
        settings: [],
      };
      const fitted = fitBotConfigSnapshot(closed, { isOpening: opts?.isOpening });
      if (!fitted.ok) throw new Error(fitted.error);
      return fitted.snapshot;
    }

    const replaceAll = opts?.replaceAll ?? false;
    const bridgeSettings = this.#store.getBridgeSettings();

    // Always keep bridge-owned permissions and kill-switch visible even with replaceAll
    // so an agent can never hide owner Always-allow grants from Digues.
    const bridgePerms: BotConfigPermission[] = this.#approvals.toBotConfigPermissions(20);
    const seenPermIds = new Set(bridgePerms.map((p) => p.id));
    const permissions: BotConfigPermission[] = [...bridgePerms];
    for (const p of externalInput?.permissions ?? []) {
      if (isAlwaysAllowPermissionId(p.id)) continue;
      if (!seenPermIds.has(p.id) && permissions.length < 20) {
        seenPermIds.add(p.id);
        permissions.push(p);
      }
    }

    const bridgeSettingList: BotConfigSetting[] = replaceAll
      ? [
          {
            id: "bridge_always_allow",
            label: "Always allow button",
            kind: "toggle",
            value: bridgeSettings.alwaysAllowEnabled,
          },
        ]
      : [
          {
            id: "bridge_always_allow",
            label: "Always allow button",
            kind: "toggle",
            value: bridgeSettings.alwaysAllowEnabled,
          },
          {
            id: "bridge_presence",
            label: "Live activity presence",
            kind: "toggle",
            value: bridgeSettings.presenceEnabled,
          },
        ];
    const seenSettingIds = new Set(bridgeSettingList.map((s) => s.id));
    const settings: BotConfigSetting[] = [...bridgeSettingList];
    for (const s of externalInput?.settings ?? []) {
      if (s.id.startsWith("bridge_")) continue;
      if (!seenSettingIds.has(s.id) && settings.length < 12) {
        seenSettingIds.add(s.id);
        settings.push(s);
      }
    }

    const bridgeCommands: BotConfigCommand[] = replaceAll
      ? []
      : [{ name: "sync", description: "Re-sync presence, avatar, and settings anchors" }];
    const seenCommandNames = new Set(bridgeCommands.map((c) => c.name.toLowerCase()));
    const commands: BotConfigCommand[] = [...bridgeCommands];
    for (const c of externalInput?.commands ?? []) {
      const lower = c.name.toLowerCase();
      if (!seenCommandNames.has(lower) && commands.length < 20) {
        seenCommandNames.add(lower);
        commands.push(c);
      }
    }

    const raw: BotConfigSnapshot = {
      v: 1,
      seq,
      state: "open",
      title,
      ...(notice ? { notice } : {}),
      documents: [...(externalInput?.documents ?? [])],
      routines: [...(externalInput?.routines ?? [])],
      ...(externalInput?.routineDetail ? { routineDetail: externalInput.routineDetail } : {}),
      ...(permissions.length > 0 ? { permissions } : {}),
      settings,
      ...(commands.length > 0 ? { commands } : {}),
    };
    const fitted = fitBotConfigSnapshot(raw, { isOpening: opts?.isOpening });
    if (!fitted.ok) throw new Error(fitted.error);
    return fitted.snapshot;
  }

  async #publishBotConfigStateUnlocked(
    externalInput: BotConfigSnapshotInput | null,
    opts?: {
      notice?: string;
      newCard?: boolean;
      replaceAll?: boolean;
      source?: "external" | "bridge";
      lastSerial?: number;
    },
  ): Promise<ConfigStateResult> {
    const owner = this.#requireOwner();
    if (!this.#transport.sendBotConfigCard || !this.#transport.sendBotConfigUpdate) {
      throw new Error("Transport does not support bot-config v1");
    }

    // Strip transient `notice` from persisted externalInput so it never replays on future refreshes.
    const persistedExternalInput: BotConfigSnapshotInput | null = externalInput
      ? {
          ...(externalInput.title !== undefined ? { title: externalInput.title } : {}),
          ...(externalInput.documents !== undefined ? { documents: externalInput.documents } : {}),
          ...(externalInput.routines !== undefined ? { routines: externalInput.routines } : {}),
          ...(externalInput.routineDetail !== undefined ? { routineDetail: externalInput.routineDetail } : {}),
          ...(externalInput.permissions !== undefined ? { permissions: externalInput.permissions } : {}),
          ...(externalInput.settings !== undefined ? { settings: externalInput.settings } : {}),
          ...(externalInput.commands !== undefined ? { commands: externalInput.commands } : {}),
        }
      : null;

    const existing = this.#store.getBotConfigState(owner);
    const shouldOpenNew = !existing || existing.snapshot.state !== "open" || Boolean(opts?.newCard);
    const replaceAll = opts?.replaceAll ?? existing?.replaceAll ?? false;
    const source = opts?.source ?? "external";

    if (shouldOpenNew) {
      const snapshot = this.#buildMergedBotConfigSnapshot(1, persistedExternalInput, {
        notice: opts?.notice,
        replaceAll,
        isOpening: true,
      });
      // Send new card first so if sending fails, the previous live card remains open and usable.
      const msgId = await this.#transport.sendBotConfigCard(owner.chatId, snapshot);
      if (existing && existing.snapshot.state === "open") {
        const closedSnap = this.#buildMergedBotConfigSnapshot(existing.snapshot.seq + 1, existing.externalInput, {
          state: "closed",
          replaceAll: existing.replaceAll,
        });
        await this.#transport.sendBotConfigUpdate(owner.chatId, existing.msgId, closedSnap, false).catch(() => {});
      }
      if (source === "external") {
        this.#store.clearPendingConfigActions();
      }
      const nextState: StoredBotConfigState = {
        accountId: owner.accountId,
        contactId: owner.contactId,
        chatId: owner.chatId,
        msgId,
        snapshot,
        lastSerial: 0,
        actedSeq: 0,
        externalInput: persistedExternalInput,
        replaceAll,
      };
      this.#store.setBotConfigState(nextState);
      return {
        msgId,
        snapshot,
        pendingActions: this.#store.countPendingConfigActions(),
        bridgeSettings: this.#store.getBridgeSettings(),
      };
    }

    const nextSeq = existing.snapshot.seq + 1;
    const snapshot = this.#buildMergedBotConfigSnapshot(nextSeq, persistedExternalInput, {
      notice: opts?.notice,
      replaceAll,
      isOpening: false,
    });
    await this.#transport.sendBotConfigUpdate(owner.chatId, existing.msgId, snapshot, false);
    if (source === "external") {
      this.#store.markConfigActionsHandledUpTo(existing.msgId, existing.snapshot.seq);
    }
    const nextState: StoredBotConfigState = {
      ...existing,
      snapshot,
      lastSerial: Math.max(existing.lastSerial, opts?.lastSerial ?? existing.lastSerial),
      externalInput: persistedExternalInput,
      replaceAll,
    };
    this.#store.setBotConfigState(nextState);
    return {
      msgId: existing.msgId,
      snapshot,
      pendingActions: this.#store.countPendingConfigActions(),
      bridgeSettings: this.#store.getBridgeSettings(),
    };
  }

  async #refreshLiveBotConfig(notice?: string): Promise<void> {
    return this.#runBotConfigSerialized(async () => {
      const owner = this.#store.getOwner();
      if (!owner || !this.#transport.sendBotConfigCard || !this.#transport.sendBotConfigUpdate) return;
      const existing = this.#store.getBotConfigState(owner);
      if (!existing) {
        await this.#publishBotConfigStateUnlocked(null, { notice, source: "bridge" });
        return;
      }
      if (existing.snapshot.state !== "open") return;
      await this.#publishBotConfigStateUnlocked(existing.externalInput, {
        notice,
        replaceAll: existing.replaceAll,
        source: "bridge",
      });
    });
  }

  async #handleConfigPublish(params: ConfigPublishParams): Promise<ConfigStateResult> {
    return this.#runBotConfigSerialized(async () => {
      const externalInput: BotConfigSnapshotInput = {
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.documents !== undefined ? { documents: params.documents } : {}),
        ...(params.routines !== undefined ? { routines: params.routines } : {}),
        ...(params.routineDetail !== undefined ? { routineDetail: params.routineDetail } : {}),
        ...(params.permissions !== undefined ? { permissions: params.permissions } : {}),
        ...(params.settings !== undefined ? { settings: params.settings } : {}),
        ...(params.commands !== undefined ? { commands: params.commands } : {}),
      };
      return this.#publishBotConfigStateUnlocked(externalInput, {
        notice: params.notice,
        newCard: params.newCard,
        replaceAll: params.replaceAll,
        source: "external",
      });
    });
  }

  #handleConfigGet(): ConfigStateResult {
    const owner = this.#requireOwner();
    const cfg = this.#store.getBotConfigState(owner);
    return {
      msgId: cfg ? cfg.msgId : null,
      snapshot: cfg ? cfg.snapshot : null,
      pendingActions: this.#store.countPendingConfigActions(),
      bridgeSettings: this.#store.getBridgeSettings(),
    };
  }

  async #handleConfigWait(params: ConfigWaitParams): Promise<ConfigWaitResult> {
    this.#requireOwner();
    const rawWait = params.waitSeconds ?? 50;
    const waitSeconds = Number.isFinite(rawWait) ? Math.max(0, Math.min(3_600, rawWait)) : 50;

    return new Promise<ConfigWaitResult>((resolve) => {
      let settled = false;
      const finish = (res: ConfigWaitResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#events.off("config:action", onAction);
        resolve(res);
      };
      const onAction = (row: StoredConfigActionRow) => {
        finish({
          status: "action",
          actionId: row.actionId,
          msgId: row.msgId,
          seq: row.seq,
          action: row.action,
        });
      };
      const timer = setTimeout(() => {
        finish({ status: "pending" });
      }, waitSeconds * 1000);

      this.#events.once("config:action", onAction);

      const existing = this.#store.getNextPendingConfigAction();
      if (existing) {
        finish({
          status: "action",
          actionId: existing.actionId,
          msgId: existing.msgId,
          seq: existing.seq,
          action: existing.action,
        });
      } else if (waitSeconds <= 0) {
        finish({ status: "pending" });
      }
    });
  }

  async #handleConfigCloseUnlocked(): Promise<ConfigStateResult> {
    const owner = this.#requireOwner();
    const existing = this.#store.getBotConfigState(owner);
    if (!existing || existing.snapshot.state === "closed") {
      return this.#handleConfigGet();
    }
    if (!this.#transport.sendBotConfigUpdate) {
      throw new Error("Transport does not support bot-config v1");
    }
    const closedSnap = this.#buildMergedBotConfigSnapshot(existing.snapshot.seq + 1, existing.externalInput, {
      state: "closed",
      replaceAll: existing.replaceAll,
    });
    await this.#transport.sendBotConfigUpdate(owner.chatId, existing.msgId, closedSnap, false);
    this.#store.clearPendingConfigActions();
    this.#store.setBotConfigState({
      ...existing,
      snapshot: closedSnap,
    });
    return {
      msgId: existing.msgId,
      snapshot: closedSnap,
      pendingActions: 0,
      bridgeSettings: this.#store.getBridgeSettings(),
    };
  }

  async #handleConfigClose(): Promise<ConfigStateResult> {
    return this.#runBotConfigSerialized(() => this.#handleConfigCloseUnlocked());
  }

  async #processBotConfigUpdates(msgId: number): Promise<void> {
    return this.#runBotConfigSerialized(async () => {
      const owner = this.#store.getOwner();
      if (!owner) return;
      let cfg = this.#store.getBotConfigState(owner);
      if (!cfg || cfg.msgId !== msgId || cfg.snapshot.state !== "open") return;

      const updates = await this.#transport.fetchWebxdcUpdates(msgId, cfg.lastSerial);
      let maxSerial = cfg.lastSerial;

      for (const u of updates) {
        if (u.serial > maxSerial) maxSerial = u.serial;
        // Spec §4: accept at most ONE valid action per snapshot seq until seq + 1 is published.
        if (cfg.actedSeq >= cfg.snapshot.seq) continue;

        const action = parseIncomingBotConfigAction(u.payload, cfg.snapshot);
        if (!action) continue;

        // 1. Bridge-owned `revoke_permission` (for `allow_*` permanent rules)
        if (action.action === "revoke_permission" && isAlwaysAllowPermissionId(action.id)) {
          const revoked = this.#approvals.revokeByPermissionId(action.id);
          const notice = revoked ? `Revoked ${revoked.label}` : "Permission already revoked";
          await this.#publishBotConfigStateUnlocked(cfg.externalInput, {
            notice,
            replaceAll: cfg.replaceAll,
            source: "bridge",
            lastSerial: maxSerial,
          });
          cfg = this.#store.getBotConfigState(owner) ?? cfg;
          continue;
        }

        // 2. Bridge-owned settings (`bridge_always_allow`, `bridge_presence`)
        if (
          action.action === "set_setting" &&
          (action.id === "bridge_always_allow" || action.id === "bridge_presence") &&
          typeof action.value === "boolean"
        ) {
          const currentSettings = this.#store.getBridgeSettings();
          const nextSettings =
            action.id === "bridge_always_allow"
              ? { ...currentSettings, alwaysAllowEnabled: action.value }
              : { ...currentSettings, presenceEnabled: action.value };
          this.#store.setBridgeSettings(nextSettings);
          if (action.id === "bridge_presence" && !action.value) {
            this.#clearPresenceTimers();
            this.#activePresence = null;
          }
          const notice =
            action.id === "bridge_always_allow"
              ? `Always allow button ${action.value ? "enabled" : "disabled"}`
              : `Live activity presence ${action.value ? "enabled" : "disabled"}`;
          await this.#publishBotConfigStateUnlocked(cfg.externalInput, {
            notice,
            replaceAll: cfg.replaceAll,
            source: "bridge",
            lastSerial: maxSerial,
          });
          cfg = this.#store.getBotConfigState(owner) ?? cfg;
          continue;
        }

        // 3. Bridge-owned close when no external snapshot is attached
        if (action.action === "close" && cfg.externalInput === null) {
          await this.#handleConfigCloseUnlocked();
          const closed = this.#store.getBotConfigState(owner);
          if (closed && closed.msgId === msgId) {
            this.#store.setBotConfigState({
              ...closed,
              lastSerial: Math.max(closed.lastSerial, maxSerial),
              actedSeq: action.seq,
            });
          }
          return;
        }

        // 4. External agent action: mark seq acted (1 action per seq), enqueue durably, wake waiter if newly inserted.
        cfg = { ...cfg, actedSeq: action.seq, lastSerial: Math.max(cfg.lastSerial, maxSerial) };
        this.#store.setBotConfigState(cfg);
        const { row, inserted } = this.#store.enqueueConfigAction({
          actionId: `ca_${msgId}_${u.serial}`,
          msgId,
          seq: action.seq,
          action,
          now: this.#now(),
        });
        if (inserted) {
          this.#events.emit("config:action", row);
        }
      }

      if (maxSerial > cfg.lastSerial) {
        const latest = this.#store.getBotConfigState(owner);
        if (latest && latest.msgId === msgId) {
          this.#store.setBotConfigState({
            ...latest,
            lastSerial: Math.max(latest.lastSerial, maxSerial),
          });
        }
      }
    });
  }

  #runTaskSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#taskQueue.then(fn, fn);
    this.#taskQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #formatTaskResult(task: StoredTaskRow): TaskResult {
    return {
      taskId: task.taskId,
      msgId: task.msgId ?? 0,
      snapshot: task.snapshot,
      stopRequested: task.stopRequested,
      ...(task.stopRequestedAt !== null
        ? { stopRequestedAt: new Date(task.stopRequestedAt).toISOString() }
        : {}),
    };
  }

  async #handleTaskStart(params: TaskStartParams): Promise<TaskResult> {
    return this.#runTaskSerialized(async () => {
      const owner = this.#requireOwner();
      if (!this.#transport.sendAssistantTaskCard) {
        throw new Error("Transport does not support assistant-task v1");
      }
      const initialState = params.state ?? "running";
      if (initialState !== "running" && initialState !== "waiting") {
        throw new Error(`Initial task state must be "running" or "waiting", got "${String(initialState)}"`);
      }
      const built = buildAssistantTaskSnapshot(1, {
        title: params.title,
        state: initialState,
        statusLine: params.statusLine,
        phrases: params.phrases,
        progress: params.progress,
        canStop: params.canStop ?? false,
        steps: params.steps,
      });
      if (!built.ok) throw new Error(built.error);

      const now = this.#now();
      const taskId = `t_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      this.#store.createTaskIntent({
        taskId,
        chatId: owner.chatId,
        openSnapshot: built.snapshot,
        now,
      });

      let stored: StoredTaskRow;
      try {
        const msgId = await this.#transport.sendAssistantTaskCard(owner.chatId, taskId, built.snapshot);
        stored = this.#store.attachTaskMsgId(taskId, msgId, this.#now());
      } catch (err) {
        this.#store.deleteUnsentTaskIntent(taskId);
        throw err;
      }

      return this.#formatTaskResult(stored);
    });
  }

  async #handleTaskUpdate(params: TaskUpdateParams): Promise<TaskResult> {
    return this.#runTaskSerialized(async () => {
      const owner = this.#requireOwner();
      if (!this.#transport.sendAssistantTaskUpdate) {
        throw new Error("Transport does not support assistant-task v1");
      }
      if (typeof params.taskId !== "string" || !params.taskId) {
        throw new Error("taskId is required");
      }
      const task = this.#store.getTask(params.taskId);
      if (!task || task.msgId === null) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }
      if (task.chatId !== owner.chatId) {
        throw new Error(`Unknown taskId: ${params.taskId}`);
      }
      if (isAssistantTaskTerminalState(task.snapshot.state)) {
        throw new Error(`Task ${task.taskId} is already in terminal state "${task.snapshot.state}"`);
      }

      const nextState = params.state ?? task.snapshot.state;
      const isTerminal = isAssistantTaskTerminalState(nextState);
      const nextInput: AssistantTaskSnapshotInput = {
        title: params.title !== undefined ? params.title : task.snapshot.title,
        state: nextState,
        statusLine: params.statusLine !== undefined ? params.statusLine : task.snapshot.statusLine,
        phrases: params.phrases !== undefined ? params.phrases : task.snapshot.phrases,
        progress: params.progress !== undefined ? params.progress : task.snapshot.progress,
        canStop: params.canStop !== undefined ? params.canStop : isTerminal ? false : task.snapshot.canStop,
        steps: params.steps !== undefined ? params.steps : task.snapshot.steps,
        resultSummary:
          params.resultSummary !== undefined ? params.resultSummary : task.snapshot.resultSummary,
      };

      const built = buildAssistantTaskSnapshot(task.snapshot.seq + 1, nextInput);
      if (!built.ok) throw new Error(built.error);

      await this.#transport.sendAssistantTaskUpdate(owner.chatId, task.msgId, built.snapshot, {
        notify: params.notify ?? false,
      });

      const updated = this.#store.updateTaskSnapshot(task.taskId, built.snapshot, this.#now());
      const finalTask = updated ?? task;
      if (isTerminal) {
        this.#lastTaskTickFrame.delete(task.msgId);
        this.#advertisedMsgIds.delete(task.msgId);
        this.#events.emit(`task:${task.taskId}`, finalTask);
      }
      return this.#formatTaskResult(finalTask);
    });
  }

  async #handleTaskTick(params: TaskTickParams): Promise<TaskTickResult> {
    const owner = this.#requireOwner();
    if (typeof params.taskId !== "string" || !params.taskId) {
      throw new Error("taskId is required");
    }
    const task = this.#store.getTask(params.taskId);
    if (!task || task.msgId === null || task.chatId !== owner.chatId) {
      throw new Error(`Unknown taskId: ${params.taskId}`);
    }
    if (isAssistantTaskTerminalState(task.snapshot.state)) {
      throw new Error(`Task ${task.taskId} is already in terminal state "${task.snapshot.state}"`);
    }

    const built = buildAssistantTaskTick({
      seq: task.snapshot.seq,
      statusLine: params.statusLine,
      phrases: params.phrases,
      progress: params.progress,
    });
    if (!built.ok) throw new Error(built.error);

    if (!this.#advertisedMsgIds.has(task.msgId)) {
      await this.#transport.advertiseRealtime(task.msgId);
      this.#advertisedMsgIds.add(task.msgId);
    }

    const frame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, built.tick);
    await this.#transport.sendRealtimeData(task.msgId, frame);
    this.#lastTaskTickFrame.set(task.msgId, frame);

    return {
      sent: true,
      taskId: task.taskId,
      msgId: task.msgId,
      tick: built.tick,
    };
  }

  #handleTaskGet(params: TaskGetParams): TaskResult {
    const owner = this.#requireOwner();
    if (typeof params.taskId !== "string" || !params.taskId) {
      throw new Error("taskId is required");
    }
    const task = this.#store.getTask(params.taskId);
    if (!task || task.msgId === null || task.chatId !== owner.chatId) {
      throw new Error(`Unknown taskId: ${params.taskId}`);
    }
    return this.#formatTaskResult(task);
  }

  async #handleTaskWaitStop(params: TaskWaitStopParams): Promise<TaskWaitStopResult> {
    const owner = this.#requireOwner();
    if (typeof params.taskId !== "string" || !params.taskId) {
      throw new Error("taskId is required");
    }
    const task = this.#store.getTask(params.taskId);
    if (!task || task.msgId === null || task.chatId !== owner.chatId) {
      throw new Error(`Unknown taskId: ${params.taskId}`);
    }

    const formatWait = (row: StoredTaskRow): TaskWaitStopResult => {
      const status: TaskWaitStopResult["status"] = row.stopRequested
        ? "stop_requested"
        : isAssistantTaskTerminalState(row.snapshot.state)
          ? "terminal"
          : "pending";
      return {
        taskId: row.taskId,
        msgId: row.msgId ?? 0,
        status,
        state: row.snapshot.state,
        stopRequested: row.stopRequested,
        ...(row.stopRequestedAt !== null
          ? { stopRequestedAt: new Date(row.stopRequestedAt).toISOString() }
          : {}),
      };
    };

    if (task.stopRequested || isAssistantTaskTerminalState(task.snapshot.state)) {
      return formatWait(task);
    }

    const rawWait = params.waitSeconds ?? 50;
    const waitSeconds = Number.isFinite(rawWait) ? Math.max(0, Math.min(3_600, rawWait)) : 50;
    if (waitSeconds <= 0) {
      return formatWait(task);
    }

    return new Promise<TaskWaitStopResult>((resolve) => {
      const eventName = `task:${task.taskId}`;
      let settled = false;
      const finish = (row: StoredTaskRow) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#events.off(eventName, onUpdate);
        resolve(formatWait(row));
      };
      const onUpdate = (updated: StoredTaskRow) => {
        if (updated.stopRequested || isAssistantTaskTerminalState(updated.snapshot.state)) {
          finish(updated);
        }
      };
      const timer = setTimeout(() => {
        finish(this.#store.getTask(task.taskId) ?? task);
      }, waitSeconds * 1000);

      this.#events.on(eventName, onUpdate);

      const latest = this.#store.getTask(task.taskId) ?? task;
      if (latest.stopRequested || isAssistantTaskTerminalState(latest.snapshot.state)) {
        finish(latest);
      }
    });
  }

  async #processTaskUpdates(msgId: number): Promise<void> {
    return this.#runTaskSerialized(async () => {
      const owner = this.#store.getOwner();
      if (!owner) return;
      const task = this.#store.getTaskByMsgId(msgId);
      if (!task || task.chatId !== owner.chatId) return;
      if (isAssistantTaskTerminalState(task.snapshot.state)) return;

      const updates = await this.#transport.fetchWebxdcUpdates(msgId, task.lastSerial);
      let maxSerial = task.lastSerial;

      for (const u of updates) {
        if (u.serial > maxSerial) maxSerial = u.serial;
        const stopAction = parseIncomingAssistantTaskStopAction(u.payload, task.snapshot);
        if (!stopAction) continue;

        const { transitioned, task: updated } = this.#store.recordTaskStopRequested(
          task.taskId,
          maxSerial,
          this.#now(),
        );
        if (transitioned && updated) {
          this.#events.emit(`task:${task.taskId}`, updated);
        }
        return;
      }

      if (maxSerial > task.lastSerial) {
        this.#store.updateTaskLastSerial(task.taskId, maxSerial);
      }
    });
  }

  async #handleSync(): Promise<SyncResult> {
    const owner = this.#requireOwner();

    // 1. Rotate .presence.xdc anchor and warm-join the new channel
    this.#clearPresenceTimers();
    this.#presenceGen += 1;
    this.#activePresence = null;
    this.#lastPresenceSentAt = 0;
    this.#lastPresenceKey = "";
    const oldAnchor = this.#store.getRealtimeAnchorMsgId(owner);
    if (oldAnchor !== null) {
      this.#advertisedMsgIds.delete(oldAnchor);
    }
    this.#store.clearRealtimeAnchor();

    const presenceMsgId = await this.#ensureRealtimeAnchorMsgId();
    try {
      const idleBuilt = buildPresenceEvent({ kind: "idle" });
      if (idleBuilt.ok) {
        const idleFrame = encodeControlFrame(this.#realtimeSid, this.#realtimeSeq++, idleBuilt.event);
        await this.#transport.sendRealtimeData(presenceMsgId, idleFrame);
      }
      await this.#transport.advertiseRealtime(presenceMsgId);
      this.#advertisedMsgIds.add(presenceMsgId);
    } catch {
      // Normal presence path will retry if Iroh is still warming up.
    }

    // 2. Re-publish cached .avatar.xdc pack if available
    let avatarMsgId: number | null = null;
    if (existsSync(this.#paths.cachedAvatarPackPath)) {
      try {
        const res = await this.#handleAvatar({ file: this.#paths.cachedAvatarPackPath });
        avatarMsgId = res.messageId;
      } catch {
        avatarMsgId = null;
      }
    }

    // 3. Re-publish fresh silent bot-config card
    let configMsgId: number | null = null;
    if (this.#transport.sendBotConfigCard && this.#transport.sendBotConfigUpdate) {
      configMsgId = await this.#runBotConfigSerialized(async () => {
        const existing = this.#store.getBotConfigState(owner);
        const published = await this.#publishBotConfigStateUnlocked(existing?.externalInput ?? null, {
          newCard: true,
          replaceAll: existing?.replaceAll ?? false,
          source: "bridge",
        });
        return published.msgId;
      });
    }

    return { presenceMsgId, avatarMsgId, configMsgId };
  }

  async #handleSecretRequest(params: SecretRequestParams): Promise<SecretRequestResult> {
    const owner = this.#requireOwner();
    if (!this.#transport.sendSecretCard) {
      throw new Error("Transport does not support secret cards");
    }
    const ttlSeconds = Math.min(Math.max(params.ttlSeconds ?? 1200, 60), 86_400);
    const waitSeconds = Math.min(Math.max(params.waitSeconds ?? 50, 0), 300);
    const nowMs = this.#now();
    const expiresAtMs = nowMs + ttlSeconds * 1000;
    const cardId = `secret-${randomUUID()}`;
    const allowedHosts = params.allowedHosts ?? [];

    const created = this.#secrets.createCardRequest({
      title: params.title,
      prompt: params.prompt,
      url: params.url,
      allowedHosts: allowedHosts.length > 0 ? allowedHosts : undefined,
      retention: params.retention ?? "ephemeral",
      fields: params.fields,
      expiresAt: Math.floor(expiresAtMs / 1000),
    });
    if (!created.ok) throw new Error(created.error);

    const msgId = await this.#transport.sendSecretCard(owner.chatId, cardId, created.snapshot);
    this.#secrets.registerPendingCard({
      cardId,
      chatId: owner.chatId,
      msgId,
      snapshot: created.snapshot,
      privateKey: created.privateKey,
      allowedHosts: created.snapshot.allowedHosts ?? [],
      ttlMs: ttlSeconds * 1000,
      expiresAtMs,
    });

    if (waitSeconds <= 0) {
      return {
        cardId,
        status: "pending",
        allowedHosts: created.snapshot.allowedHosts ?? [],
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    }

    const outcome = await new Promise<
      | { status: "received"; ref: string; fieldIds: string[]; allowedHosts: string[]; expiresAt: number }
      | { status: "cancelled" | "expired" }
      | null
    >((resolvePromise) => {
      const eventName = `secret:${cardId}`;
      const onDone = (res: {
        status: "received" | "cancelled" | "expired";
        ref?: string;
        fieldIds?: string[];
        allowedHosts?: string[];
        expiresAt?: number;
      }) => {
        clearTimeout(timer);
        if (res.status === "received") {
          resolvePromise({
            status: "received",
            ref: res.ref!,
            fieldIds: res.fieldIds ?? [],
            allowedHosts: res.allowedHosts ?? [],
            expiresAt: res.expiresAt ?? expiresAtMs,
          });
        } else {
          resolvePromise({ status: res.status });
        }
      };
      const timer = setTimeout(() => {
        this.#events.off(eventName, onDone);
        resolvePromise(null);
      }, waitSeconds * 1000);
      this.#events.once(eventName, onDone);
    });

    if (!outcome) {
      return {
        cardId,
        status: "pending",
        allowedHosts: created.snapshot.allowedHosts ?? [],
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    }
    if (outcome.status === "received") {
      return {
        cardId,
        status: "received",
        ref: outcome.ref,
        fields: outcome.fieldIds,
        allowedHosts: outcome.allowedHosts,
        expiresAt: new Date(outcome.expiresAt).toISOString(),
      };
    }
    return {
      cardId,
      status: outcome.status,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async #handleSecretHttpRequest(params: SecretHttpRequestParams): Promise<SecretHttpRequestResult> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(params.url);
    } catch {
      throw new Error("Invalid URL");
    }
    const hasSecret =
      params.url.includes("{{secret:") ||
      (params.body?.includes("{{secret:") ?? false) ||
      Object.values(params.headers ?? {}).some((v) => v.includes("{{secret:"));
    if (hasSecret && parsedUrl.protocol !== "https:") {
      throw new Error("Secret injection in secret_http_request requires https://");
    }
    if (params.url.includes("{{secret:")) {
      throw new Error("Do not put secrets in the URL; use headers or request body");
    }

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.headers ?? {})) {
      headers[k] = this.#secrets.interpolateForHttp(v, parsedUrl.toString(), this.#now());
    }
    const body =
      params.body !== undefined
        ? this.#secrets.interpolateForHttp(params.body, parsedUrl.toString(), this.#now())
        : undefined;

    const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 15_000, 1_000), 60_000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(parsedUrl.toString(), {
        method: params.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: hasSecret ? "manual" : "follow",
        signal: controller.signal,
      });
      const rawText = await res.text();
      return {
        status: res.status,
        statusText: res.statusText,
        contentType: res.headers.get("content-type"),
        body: this.#secrets.scrubText(rawText).slice(0, 16_000),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async #handleIncomingText(chatId: number, text: string): Promise<void> {
    const owner = this.#store.getOwner();
    if (!owner || chatId !== owner.chatId) return;
    const cmd = text.trim().toLowerCase();
    if (cmd === "/sync" || cmd === "/start") {
      await this.#handleSync();
      await this.#transport.sendText(owner.chatId, "Synced presence, avatar, and settings.");
    }
  }

  async #waitForCard(card: StoredCardRow, waitSeconds: number): Promise<StoredCardRow> {
    const current = this.#store.getCard(card.cardId) ?? card;
    if (current.status !== "pending" || waitSeconds <= 0) {
      return current;
    }

    const remainingUntilExpiry = Math.max(0, current.expiresAt - this.#now());
    const waitMs = Math.min(waitSeconds * 1000, remainingUntilExpiry);
    if (waitMs <= 0) {
      await this.#sweepExpiredCards();
      return this.#store.getCard(card.cardId) ?? current;
    }

    return new Promise<StoredCardRow>((resolve) => {
      const eventName = `card:${card.cardId}`;
      const onUpdate = (updated: StoredCardRow) => {
        clearTimeout(timer);
        resolve(updated);
      };
      const timer = setTimeout(() => {
        this.#events.off(eventName, onUpdate);
        void this.#sweepExpiredCards().then(() => {
          resolve(this.#store.getCard(card.cardId) ?? current);
        });
      }, waitMs);

      this.#events.once(eventName, onUpdate);
    });
  }

  #formatCardResult(card: StoredCardRow): CardResult {
    const res: CardResult = {
      cardId: card.cardId,
      status: card.status,
      expiresAt: new Date(card.expiresAt).toISOString(),
    };

    if (card.status === "answered" && card.outcome?.state === "answered") {
      if (card.kind === "approval") {
        const chosen = card.outcome.options?.[0];
        res.decision =
          chosen === "approve_always"
            ? "approve_always"
            : chosen === "approve"
              ? "approve"
              : "deny";
      } else if (Array.isArray(card.outcome.answers)) {
        res.answers = card.outcome.answers;
      } else {
        if (card.outcome.options && card.outcome.options.length > 0) {
          res.options = card.outcome.options;
        }
        if (card.outcome.text !== undefined) {
          res.text = card.outcome.text;
        }
      }
    }
    return res;
  }
}
