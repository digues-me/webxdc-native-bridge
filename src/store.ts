import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AskSnapshot, TerminalOutcome } from "./ask.ts";

export type CardStatus = "pending" | "answered" | "cancelled" | "expired";

export interface OwnerBinding {
  readonly accountId: number;
  readonly contactId: number;
  readonly chatId: number;
  readonly displayName: string;
}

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
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cards_status ON cards(status);
      CREATE INDEX IF NOT EXISTS idx_cards_echo ON cards(echo_sent, status);
    `);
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
    // Re-pairing invalidates any previous owner's realtime anchor so presence never leaks across owners.
    this.#db.prepare("DELETE FROM meta WHERE key = 'realtime_anchor'").run();
    this.#db.prepare("DELETE FROM meta WHERE key = 'realtime_anchor_msg_id'").run();
    if (ownerChanged) {
      const now = Date.now();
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
    expiresAt: number;
    now: number;
  }): StoredCardRow {
    this.#db
      .prepare(
        `INSERT INTO cards(
          card_id, idempotency_key, kind, chat_id, msg_id,
          open_snapshot_json, status, outcome_json, echo_sent,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, 'pending', NULL, 0, ?, ?, ?)`,
      )
      .run(
        params.cardId,
        params.idempotencyKey,
        params.kind,
        params.chatId,
        JSON.stringify(params.openSnapshot),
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
    const res = this.#db
      .prepare("DELETE FROM cards WHERE msg_id IS NULL")
      .run();
    return Number(res.changes);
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
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
