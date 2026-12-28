import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, extname, join } from "node:path";
import {
  buildOpenApprovalSnapshot,
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildTerminalSnapshot,
  formatOriginTitle,
  parseIncomingAction,
  type AskSnapshot,
  type TerminalOutcome,
} from "./ask.ts";
import type { BridgeTransport } from "./deltachat.ts";
import {
  buildPresenceEvent,
  encodeControlFrame,
  type PresenceEvent,
  validateBotAvatarXdcFile,
} from "./presence.ts";
import type {
  ApproveParams,
  AskParams,
  AvatarParams,
  AvatarResult,
  CancelParams,
  CardResult,
  DaemonPaths,
  PresenceParams,
  PresenceResult,
  RpcRequest,
  RpcResponse,
  SendParams,
  StatusResult,
  WaitParams,
} from "./protocol.ts";
import { CardStore, type StoredCardRow } from "./store.ts";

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
  readonly #transport: BridgeTransport;
  readonly #events = new EventEmitter();
  readonly #sockets = new Set<Socket>();
  readonly #now: () => number;
  readonly #syncWaitMs: number;
  readonly #sweepIntervalMs: number;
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
    this.#transport = options.transport;
    this.#now = options.now ?? (() => Date.now());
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
    );

    this.#warmJoinPersistedAnchor();

    // 2. Purge any orphaned card intents left behind by a crash before send completed.
    this.#store.purgeOrphanedIntents();

    // 3. Re-read updates for all open cards to capture offline owner responses.
    for (const card of this.#store.getOpenCards()) {
      if (card.msgId !== null) {
        try {
          await this.processUpdatesForMsg(card.msgId);
        } catch {
          // Continue startup even if one message fails to fetch.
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
    this.#store.close();
  }

  async processUpdatesForMsg(msgId: number): Promise<void> {
    const card = this.#store.getCardByMsgId(msgId);
    if (!card || card.status !== "pending") return;
    const owner = this.#store.getOwner();
    if (owner && card.chatId !== owner.chatId) return;
    // Enforce strict expiry deadline for approvals so stale taps after timeout never approve.
    if (card.kind === "approval" && this.#now() >= card.expiresAt) return;

    const updates = await this.#transport.fetchWebxdcUpdates(msgId);
    for (const u of updates) {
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

      const { transitioned, card: updated } = this.#store.recordTerminalOutcome(
        card.cardId,
        outcome,
        this.#now(),
      );
      if (transitioned && updated) {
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
        const res: StatusResult = {
          running: true,
          ownerPaired: owner !== null,
          ownerDisplayName: owner?.displayName,
          openCards: this.#store.getOpenCards().length,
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

  #handleRealtimeAdvertisement(msgId: number): void {
    const active = this.#activePresence;
    if (!active || active.msgId !== msgId) return;
    this.#scheduleRetransmitBurst(active.msgId, active.frame, this.#presenceGen, [500, 1_500, 3_000]);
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

  async #handlePresence(params: PresenceParams): Promise<PresenceResult> {
    this.#requireOwner();
    const built = buildPresenceEvent({
      kind: params.kind,
      label: params.label,
      ttlMs: params.ttlMs,
    });
    if (!built.ok) throw new Error(built.error);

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
      await this.#transport.advertiseRealtime(msgId);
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
    await this.#transport.sendRealtimeData(msgId, frame);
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
    // Keep the bot's Delta Chat profile photo in sync with the pack's poster for chat lists and fallback clients.
    let selfAvatarSynced = false;
    if (this.#transport.setSelfAvatar) {
      try {
        mkdirSync(this.#paths.tempDir, { recursive: true });
        const ext = extname(validated.pack.posterFilename) || ".png";
        const posterPath = join(this.#paths.tempDir, `bot-avatar-poster${ext}`);
        writeFileSync(posterPath, validated.pack.posterBytes);
        await this.#transport.setSelfAvatar(posterPath);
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
        res.decision = card.outcome.options?.[0] === "approve" ? "approve" : "deny";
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
