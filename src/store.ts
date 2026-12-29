import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AskSnapshot, TerminalOutcome } from "./ask.ts";
import {
  isAssistantTaskTerminalState,
  type AssistantTaskSnapshot,
} from "./assistant-task.ts";
import type { BotConfigAction, BotConfigSnapshot, BotConfigSnapshotInput } from "./bot-config.ts";

export type CardStatus = "pending" | "answered" | "cancelled" | "expired";

export interface OwnerBinding {
  readonly accountId: number;
  readonly contactId: number;
  readonly chatId: number;
  readonly displayName: string;
}

export interface BridgeSettings {
  readonly alwaysAllowEnabled: boolean;
  readonly presenceEnabled: boolean;
}

export const DEFAULT_BRIDGE_SETTINGS: BridgeSettings = {
  alwaysAllowEnabled: true,
  presenceEnabled: true,
};

export interface StoredBotConfigState {
  readonly accountId: number;
  readonly contactId: number;
  readonly chatId: number;
  readonly msgId: number;
  readonly snapshot: BotConfigSnapshot;
  readonly lastSerial: number;
  readonly actedSeq: number;
  readonly externalInput: BotConfigSnapshotInput | null;
  readonly replaceAll: boolean;
}

export interface StoredConfigActionRow {
  readonly actionId: string;
  readonly msgId: number;
  readonly seq: number;
  readonly action: BotConfigAction;
  readonly status: "pending" | "handled";
  readonly createdAt: number;
}

export interface StoredTaskRow {
  readonly taskId: string;
  readonly chatId: number;
  readonly msgId: number | null;
  readonly snapshot: AssistantTaskSnapshot;
  readonly lastSerial: number;
  readonly stopRequested: boolean;
  readonly stopRequestedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

type RawTaskRow = {
  task_id: string;
  chat_id: number;
  msg_id: number | null;
  snapshot_json: string;
  last_serial: number;
  stop_requested: number;
  stop_requested_at: number | null;
  created_at: number;
  updated_at: number;
};

export interface StoredCardRow {
  readonly cardId: string;
  readonly idempotencyKey: string | null;
  readonly kind: "question" | "approval";
  readonly chatId: number;
  readonly msgId: number | null;
  readonly openSnapshot: AskSnapshot;
  readonly status: CardStatus;
  readonly outcome: TerminalOutcome | null;
  readonly echoSent: boolean;
  readonly approvalKey: string | null;
  readonly approvalLabel: string | null;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

type RawCardRow = {
  card_id: string;
  idempotency_key: string | null;
  kind: "question" | "approval";
  chat_id: number;
  msg_id: number | null;
  open_snapshot_json: string;
  status: CardStatus;
  outcome_json: string | null;
  echo_sent: number;
  approval_key: string | null;
  approval_label: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
};

export class CardStore {
  readonly #db: DatabaseSync;

  constructor(sqlitePath: string) {
    mkdirSync(dirname(sqlitePath), { recursive: true, mode: 0o700 });
    try {
      chmodSync(dirname(sqlitePath), 0o700);
    } catch {
      // Ignore chmod failure on platforms that do not support POSIX modes.
    }
    this.#db = new DatabaseSync(sqlitePath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cards (
        card_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        kind TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        msg_id INTEGER UNIQUE,
        open_snapshot_json TEXT NOT NULL,
        status TEXT NOT NULL,
        outcome_json TEXT,
        echo_sent INTEGER NOT NULL DEFAULT 0,
        approval_key TEXT,
        approval_label TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cards_status ON cards(status);
      CREATE INDEX IF NOT EXISTS idx_cards_echo ON cards(echo_sent, status);

      CREATE TABLE IF NOT EXISTS config_actions (
        action_id TEXT PRIMARY KEY,
        msg_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        action_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_config_actions_status ON config_actions(status, created_at);

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        msg_id INTEGER UNIQUE,
        snapshot_json TEXT NOT NULL,
        last_serial INTEGER NOT NULL DEFAULT 0,
        stop_requested INTEGER NOT NULL DEFAULT 0,
        stop_requested_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_msg_id ON tasks(msg_id);
    `);
    this.#migrateCardsColumns();
  }

  #migrateCardsColumns(): void {
    const cols = this.#db.prepare("PRAGMA table_info(cards)").all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    if (!names.has("approval_key")) {
      this.#db.exec("ALTER TABLE cards ADD COLUMN approval_key TEXT;");
    }
    if (!names.has("approval_label")) {
      this.#db.exec("ALTER TABLE cards ADD COLUMN approval_label TEXT;");
    }
  }

  close(): void {
    this.#db.close();
  }

  getOwner(): OwnerBinding | null {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = 'owner'")
      .get() as { value: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value) as OwnerBinding;
  }

  setOwner(owner: OwnerBinding): void {
    const prev = this.getOwner();
    const ownerChanged =
      prev !== null &&
      (prev.accountId !== owner.accountId ||
        prev.contactId !== owner.contactId ||
        prev.chatId !== owner.chatId);
    this.#db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('owner', ?)")
      .run(JSON.stringify(owner));
    // Re-pairing invalidates any previous owner's realtime anchor and bot-config card so state never leaks across owners.
    this.#db.prepare("DELETE FROM meta WHERE key = 'realtime_anchor'").run();
    this.#db.prepare("DELETE FROM meta WHERE key = 'realtime_anchor_msg_id'").run();
    this.#db.prepare("DELETE FROM meta WHERE key = 'bot_config_state'").run();
    if (ownerChanged) {
      const now = Date.now();
      this.#db.prepare("DELETE FROM config_actions").run();
      this.#db
        .prepare(
          `UPDATE cards
           SET status = 'cancelled',
               outcome_json = ?,
               echo_sent = 1,
               updated_at = ?
           WHERE status = 'pending' AND chat_id != ?`,
        )
        .run(JSON.stringify({ state: "cancelled" }), now, owner.chatId);
      this.#db
        .prepare("UPDATE cards SET idempotency_key = NULL WHERE chat_id != ?")
        .run(owner.chatId);
      this.#db.prepare("DELETE FROM tasks WHERE chat_id != ?").run(owner.chatId);
    }
  }

  getRealtimeAnchorMsgId(owner: OwnerBinding): number | null {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = 'realtime_anchor'")
      .get() as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as {
        accountId?: unknown;
        contactId?: unknown;
        chatId?: unknown;
        msgId?: unknown;
      };
      if (
        parsed.accountId === owner.accountId &&
        parsed.contactId === owner.contactId &&
        parsed.chatId === owner.chatId &&
        typeof parsed.msgId === "number" &&
        Number.isInteger(parsed.msgId) &&
        parsed.msgId > 0
      ) {
        return parsed.msgId;
      }
    } catch {
      return null;
    }
    return null;
  }

  setRealtimeAnchorMsgId(owner: OwnerBinding, msgId: number): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('realtime_anchor', ?)")
      .run(
        JSON.stringify({
          accountId: owner.accountId,
          contactId: owner.contactId,
          chatId: owner.chatId,
          msgId,
        }),
      );
  }

  clearRealtimeAnchor(): void {
    this.#db.prepare("DELETE FROM meta WHERE key = 'realtime_anchor'").run();
  }

  getBridgeSettings(): BridgeSettings {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = 'bridge_settings'")
      .get() as { value: string } | undefined;
    if (!row) return { ...DEFAULT_BRIDGE_SETTINGS };
    try {
      const parsed = JSON.parse(row.value) as Partial<BridgeSettings>;
      return {
        alwaysAllowEnabled:
          typeof parsed.alwaysAllowEnabled === "boolean"
            ? parsed.alwaysAllowEnabled
            : DEFAULT_BRIDGE_SETTINGS.alwaysAllowEnabled,
        presenceEnabled:
          typeof parsed.presenceEnabled === "boolean"
            ? parsed.presenceEnabled
            : DEFAULT_BRIDGE_SETTINGS.presenceEnabled,
      };
    } catch {
      return { ...DEFAULT_BRIDGE_SETTINGS };
    }
  }

  setBridgeSettings(settings: BridgeSettings): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('bridge_settings', ?)")
      .run(JSON.stringify(settings));
  }

  getBotConfigState(owner: OwnerBinding): StoredBotConfigState | null {
    const row = this.#db
      .prepare("SELECT value FROM meta WHERE key = 'bot_config_state'")
      .get() as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as StoredBotConfigState;
      if (
        parsed.accountId === owner.accountId &&
        parsed.contactId === owner.contactId &&
        parsed.chatId === owner.chatId &&
        typeof parsed.msgId === "number" &&
        Number.isInteger(parsed.msgId) &&
        parsed.msgId > 0 &&
        parsed.snapshot
      ) {
        return {
          ...parsed,
          actedSeq: typeof parsed.actedSeq === "number" && Number.isInteger(parsed.actedSeq) ? parsed.actedSeq : 0,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  setBotConfigState(state: StoredBotConfigState): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('bot_config_state', ?)")
      .run(JSON.stringify(state));
  }

  clearBotConfigState(): void {
    this.#db.prepare("DELETE FROM meta WHERE key = 'bot_config_state'").run();
  }

  enqueueConfigAction(params: {
    actionId: string;
    msgId: number;
    seq: number;
    action: BotConfigAction;
    now: number;
  }): { row: StoredConfigActionRow; inserted: boolean } {
    const res = this.#db
      .prepare(
        `INSERT OR IGNORE INTO config_actions(action_id, msg_id, seq, action_json, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(params.actionId, params.msgId, params.seq, JSON.stringify(params.action), params.now);
    return {
      inserted: Number(res.changes) > 0,
      row: {
        actionId: params.actionId,
        msgId: params.msgId,
        seq: params.seq,
        action: params.action,
        status: "pending",
        createdAt: params.now,
      },
    };
  }

  getNextPendingConfigAction(): StoredConfigActionRow | null {
    const row = this.#db
      .prepare("SELECT * FROM config_actions WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1")
      .get() as
      | {
          action_id: string;
          msg_id: number;
          seq: number;
          action_json: string;
          status: "pending" | "handled";
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      actionId: row.action_id,
      msgId: row.msg_id,
      seq: row.seq,
      action: JSON.parse(row.action_json) as BotConfigAction,
      status: row.status,
      createdAt: row.created_at,
    };
  }

  countPendingConfigActions(): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM config_actions WHERE status = 'pending'")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  markConfigActionsHandledUpTo(msgId: number, seq: number): void {
    this.#db
      .prepare("UPDATE config_actions SET status = 'handled' WHERE msg_id = ? AND seq <= ? AND status = 'pending'")
      .run(msgId, seq);
  }

  clearPendingConfigActions(): void {
    this.#db.prepare("UPDATE config_actions SET status = 'handled' WHERE status = 'pending'").run();
  }

  findByIdempotencyKey(key: string): StoredCardRow | null {
    const row = this.#db
      .prepare("SELECT * FROM cards WHERE idempotency_key = ?")
      .get(key) as RawCardRow | undefined;
    return row ? this.#hydrate(row) : null;
  }

  getCard(cardId: string): StoredCardRow | null {
    const row = this.#db
      .prepare("SELECT * FROM cards WHERE card_id = ?")
      .get(cardId) as RawCardRow | undefined;
    return row ? this.#hydrate(row) : null;
  }

  getCardByMsgId(msgId: number): StoredCardRow | null {
    const row = this.#db
      .prepare("SELECT * FROM cards WHERE msg_id = ?")
      .get(msgId) as RawCardRow | undefined;
    return row ? this.#hydrate(row) : null;
  }

  getOpenCards(): StoredCardRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM cards WHERE status = 'pending' AND msg_id IS NOT NULL")
      .all() as RawCardRow[];
    return rows.map((r) => this.#hydrate(r));
  }

  getPendingEchoes(): StoredCardRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM cards WHERE status != 'pending' AND echo_sent = 0 AND msg_id IS NOT NULL")
      .all() as RawCardRow[];
    return rows.map((r) => this.#hydrate(r));
  }

  /**
   * Saves the card intent BEFORE sending over Delta Chat so a crash mid-send
   * is detectable and never lost.
   */
  createCardIntent(params: {
    cardId: string;
    idempotencyKey: string | null;
    kind: "question" | "approval";
    chatId: number;
    openSnapshot: AskSnapshot;
    approvalKey?: string | null;
    approvalLabel?: string | null;
    expiresAt: number;
    now: number;
  }): StoredCardRow {
    this.#db
      .prepare(
        `INSERT INTO cards(
          card_id, idempotency_key, kind, chat_id, msg_id,
          open_snapshot_json, status, outcome_json, echo_sent,
          approval_key, approval_label, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, 'pending', NULL, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.cardId,
        params.idempotencyKey,
        params.kind,
        params.chatId,
        JSON.stringify(params.openSnapshot),
        params.approvalKey ?? null,
        params.approvalLabel ?? null,
        params.expiresAt,
        params.now,
        params.now,
      );
    return this.getCard(params.cardId)!;
  }

  attachCardMsgId(cardId: string, msgId: number, now: number): StoredCardRow {
    this.#db
      .prepare("UPDATE cards SET msg_id = ?, updated_at = ? WHERE card_id = ?")
      .run(msgId, now, cardId);
    return this.getCard(cardId)!;
  }

  deleteUnsentIntent(cardId: string): void {
    this.#db
      .prepare("DELETE FROM cards WHERE card_id = ? AND msg_id IS NULL")
      .run(cardId);
  }

  /**
   * Removes orphaned intents left behind if the daemon crashed between
   * `createCardIntent` and `attachCardMsgId`.
   */
  purgeOrphanedIntents(): number {
    const cardsRes = this.#db
      .prepare("DELETE FROM cards WHERE msg_id IS NULL")
      .run();
    const tasksRes = this.#db
      .prepare("DELETE FROM tasks WHERE msg_id IS NULL")
      .run();
    return Number(cardsRes.changes) + Number(tasksRes.changes);
  }

  createTaskIntent(params: {
    taskId: string;
    chatId: number;
    openSnapshot: AssistantTaskSnapshot;
    now: number;
  }): StoredTaskRow {
    this.#db
      .prepare(
        `INSERT INTO tasks(
          task_id, chat_id, msg_id, snapshot_json, last_serial,
          stop_requested, stop_requested_at, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, 0, 0, NULL, ?, ?)`,
      )
      .run(
        params.taskId,
        params.chatId,
        JSON.stringify(params.openSnapshot),
        params.now,
        params.now,
      );
    return this.getTask(params.taskId)!;
  }

  attachTaskMsgId(taskId: string, msgId: number, now: number): StoredTaskRow {
    this.#db
      .prepare("UPDATE tasks SET msg_id = ?, updated_at = ? WHERE task_id = ?")
      .run(msgId, now, taskId);
    return this.getTask(taskId)!;
  }

  deleteUnsentTaskIntent(taskId: string): void {
    this.#db
      .prepare("DELETE FROM tasks WHERE task_id = ? AND msg_id IS NULL")
      .run(taskId);
  }

  getTask(taskId: string): StoredTaskRow | null {
    const row = this.#db
      .prepare("SELECT * FROM tasks WHERE task_id = ?")
      .get(taskId) as RawTaskRow | undefined;
    return row ? this.#hydrateTask(row) : null;
  }

  getTaskByMsgId(msgId: number): StoredTaskRow | null {
    const row = this.#db
      .prepare("SELECT * FROM tasks WHERE msg_id = ?")
      .get(msgId) as RawTaskRow | undefined;
    return row ? this.#hydrateTask(row) : null;
  }

  getActiveTasks(): StoredTaskRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM tasks WHERE msg_id IS NOT NULL ORDER BY created_at ASC")
      .all() as RawTaskRow[];
    return rows
      .map((r) => this.#hydrateTask(r))
      .filter((t) => !isAssistantTaskTerminalState(t.snapshot.state));
  }

  updateTaskSnapshot(
    taskId: string,
    snapshot: AssistantTaskSnapshot,
    now: number,
    lastSerial?: number,
  ): StoredTaskRow | null {
    const current = this.getTask(taskId);
    if (!current) return null;
    const isTerminal = isAssistantTaskTerminalState(snapshot.state);
    const nextSerial = Math.max(current.lastSerial, lastSerial ?? current.lastSerial);
    this.#db
      .prepare(
        `UPDATE tasks
         SET snapshot_json = ?,
             last_serial = ?,
             stop_requested = ?,
             stop_requested_at = ?,
             updated_at = ?
         WHERE task_id = ?`,
      )
      .run(
        JSON.stringify(snapshot),
        nextSerial,
        isTerminal ? 0 : current.stopRequested ? 1 : 0,
        isTerminal ? null : current.stopRequestedAt,
        now,
        taskId,
      );
    return this.getTask(taskId);
  }

  recordTaskStopRequested(
    taskId: string,
    lastSerial: number,
    now: number,
  ): { transitioned: boolean; task: StoredTaskRow | null } {
    const current = this.getTask(taskId);
    if (!current) return { transitioned: false, task: null };
    const nextSerial = Math.max(current.lastSerial, lastSerial);
    if (
      current.stopRequested ||
      isAssistantTaskTerminalState(current.snapshot.state) ||
      !current.snapshot.canStop
    ) {
      if (nextSerial > current.lastSerial) {
        this.updateTaskLastSerial(taskId, nextSerial);
      }
      return { transitioned: false, task: this.getTask(taskId) };
    }
    const res = this.#db
      .prepare(
        `UPDATE tasks
         SET stop_requested = 1,
             stop_requested_at = ?,
             last_serial = ?,
             updated_at = ?
         WHERE task_id = ? AND stop_requested = 0`,
      )
      .run(now, nextSerial, now, taskId);
    return {
      transitioned: Number(res.changes) > 0,
      task: this.getTask(taskId),
    };
  }

  updateTaskLastSerial(taskId: string, lastSerial: number): void {
    this.#db
      .prepare("UPDATE tasks SET last_serial = MAX(last_serial, ?) WHERE task_id = ?")
      .run(lastSerial, taskId);
  }

  #hydrateTask(row: RawTaskRow): StoredTaskRow {
    return {
      taskId: row.task_id,
      chatId: row.chat_id,
      msgId: row.msg_id,
      snapshot: JSON.parse(row.snapshot_json) as AssistantTaskSnapshot,
      lastSerial: row.last_serial,
      stopRequested: row.stop_requested === 1,
      stopRequestedAt: row.stop_requested_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Atomically transitions a `pending` card to a terminal state (`answered`,
   * `cancelled`, or `expired`). Returns `true` only if this call won the race.
   */
  recordTerminalOutcome(
    cardId: string,
    outcome: TerminalOutcome,
    now: number,
  ): { transitioned: boolean; card: StoredCardRow | null } {
    const res = this.#db
      .prepare(
        `UPDATE cards
         SET status = ?, outcome_json = ?, echo_sent = 0, updated_at = ?
         WHERE card_id = ? AND status = 'pending'`,
      )
      .run(outcome.state, JSON.stringify(outcome), now, cardId);
    return {
      transitioned: res.changes > 0,
      card: this.getCard(cardId),
    };
  }

  markEchoSent(cardId: string, now: number): void {
    this.#db
      .prepare("UPDATE cards SET echo_sent = 1, updated_at = ? WHERE card_id = ?")
      .run(now, cardId);
  }

  #hydrate(row: RawCardRow): StoredCardRow {
    return {
      cardId: row.card_id,
      idempotencyKey: row.idempotency_key,
      kind: row.kind,
      chatId: row.chat_id,
      msgId: row.msg_id,
      openSnapshot: JSON.parse(row.open_snapshot_json) as AskSnapshot,
      status: row.status,
      outcome: row.outcome_json ? (JSON.parse(row.outcome_json) as TerminalOutcome) : null,
      echoSent: row.echo_sent === 1,
      approvalKey: row.approval_key ?? null,
      approvalLabel: row.approval_label ?? null,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
