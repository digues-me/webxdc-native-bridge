import { randomBytes } from "node:crypto";
import {
  buildOpenSecretSnapshot,
  buildRetrySecretSnapshot,
  buildTerminalSecretSnapshot,
  parseSecretAction,
  validateSecretPlaintextValues,
  type SecretCardInput,
  type SecretFieldInput,
  type SecretRetention,
  type SecretSnapshot,
} from "agent-chat-controls";
import {
  buildSecretEnvelope,
  generateSecretHandoffKeyPair,
  getSecretXdcBuffer,
  unsealSecretValues,
} from "webxdc-native";

export {
  buildOpenSecretSnapshot,
  buildRetrySecretSnapshot,
  buildSecretEnvelope,
  buildTerminalSecretSnapshot,
  generateSecretHandoffKeyPair,
  getSecretXdcBuffer,
  parseSecretAction,
  unsealSecretValues,
  validateSecretPlaintextValues,
  type SecretCardInput,
  type SecretFieldInput,
  type SecretRetention,
  type SecretSnapshot,
};

const SECRET_REF_PREFIX = "secret://";
const SECRET_PLACEHOLDER_RE = /\{\{secret:([A-Za-z0-9._-]+)\.([A-Za-z0-9_-]{1,32})\}\}/g;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_SCRUB_LEN = 4;

export interface BridgeSecretHandle {
  readonly ref: string;
  readonly id: string;
  readonly label: string;
  readonly values: Record<string, string>;
  readonly allowedHosts: string[];
  readonly expiresAt: number;
}

export interface BridgePendingSecretCard {
  readonly cardId: string;
  readonly chatId: number;
  readonly msgId: number;
  readonly snapshot: SecretSnapshot;
  readonly privateKey: Buffer;
  readonly allowedHosts: string[];
  readonly ttlMs: number;
  readonly expiresAtMs: number;
}

function normalizeHostPattern(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    try {
      return new URL(trimmed).origin.toLowerCase();
    } catch {
      return "";
    }
  }
  return trimmed.replace(/\/+$/, "");
}

export function hostMatchesAllowed(allowedHosts: readonly string[], targetUrlOrHost: string): boolean {
  if (allowedHosts.length === 0) return false;
  let targetHost = targetUrlOrHost.trim().toLowerCase();
  let targetOrigin: string | null = null;
  if (targetHost.startsWith("https://") || targetHost.startsWith("http://")) {
    try {
      const u = new URL(targetHost);
      targetHost = u.hostname.toLowerCase();
      targetOrigin = u.origin.toLowerCase();
    } catch {
      return false;
    }
  }
  for (const rawAllowed of allowedHosts) {
    const allowed = normalizeHostPattern(rawAllowed);
    if (!allowed) continue;
    if (allowed.startsWith("https://") || allowed.startsWith("http://")) {
      if (targetOrigin && targetOrigin === allowed) return true;
      continue;
    }
    if (targetHost === allowed) return true;
  }
  return false;
}

/**
 * In-process zero-leak secret broker for `webxdc-native-bridge`.
 * Never writes plaintext secrets to disk or returns secret values over RPC/MCP.
 */
export class BridgeSecretBroker {
  readonly #handles = new Map<string, BridgeSecretHandle>();
  readonly #pendingByMsgId = new Map<number, BridgePendingSecretCard>();
  readonly #pendingByCardId = new Map<string, BridgePendingSecretCard>();
  readonly #scrubTokens = new Set<string>();

  stop(): void {
    for (const pending of this.#pendingByMsgId.values()) {
      pending.privateKey.fill(0);
    }
    this.#pendingByMsgId.clear();
    this.#pendingByCardId.clear();
    this.#handles.clear();
    this.#scrubTokens.clear();
  }

  registerForScrubbing(value: string): void {
    if (value.length < MIN_SCRUB_LEN) return;
    this.#scrubTokens.add(value);
    const b64 = Buffer.from(value, "utf8").toString("base64");
    if (b64.length >= MIN_SCRUB_LEN) this.#scrubTokens.add(b64);
    const b64u = Buffer.from(value, "utf8").toString("base64url");
    if (b64u.length >= MIN_SCRUB_LEN) this.#scrubTokens.add(b64u);
    const enc = encodeURIComponent(value);
    if (enc !== value && enc.length >= MIN_SCRUB_LEN) this.#scrubTokens.add(enc);
  }

  scrubText(text: string): string {
    if (!text || this.#scrubTokens.size === 0) return text;
    let out = text;
    const sorted = Array.from(this.#scrubTokens).sort((a, b) => b.length - a.length);
    for (const token of sorted) {
      if (out.includes(token)) out = out.split(token).join("[REDACTED_SECRET]");
    }
    return out;
  }

  createCardRequest(input: Omit<SecretCardInput, "handoff_pk">):
    | { ok: true; snapshot: SecretSnapshot; privateKey: Buffer }
    | { ok: false; error: string } {
    const kp = generateSecretHandoffKeyPair();
    const built = buildOpenSecretSnapshot({ ...input, handoff_pk: kp.publicKey });
    if (!built.ok) {
      kp.privateKey.fill(0);
      return built;
    }
    return { ok: true, snapshot: built.snapshot, privateKey: kp.privateKey };
  }

  registerPendingCard(card: BridgePendingSecretCard): void {
    this.#pendingByMsgId.set(card.msgId, card);
    this.#pendingByCardId.set(card.cardId, card);
  }

  getPendingByMsgId(msgId: number): BridgePendingSecretCard | undefined {
    return this.#pendingByMsgId.get(msgId);
  }

  closePendingCard(
    cardId: string,
    terminalState: "received" | "cancelled" | "expired",
  ): { msgId: number; chatId: number; terminalSnapshot: SecretSnapshot } | null {
    const card = this.#pendingByCardId.get(cardId);
    if (!card) return null;
    card.privateKey.fill(0);
    this.#pendingByCardId.delete(cardId);
    this.#pendingByMsgId.delete(card.msgId);
    return {
      msgId: card.msgId,
      chatId: card.chatId,
      terminalSnapshot: buildTerminalSecretSnapshot(card.snapshot, terminalState),
    };
  }

  handleClientAction(
    chatId: number,
    msgId: number,
    payload: unknown,
    nowMs = Date.now(),
  ):
    | { status: "ignored" }
    | { status: "retry"; cardId: string; retrySnapshot: SecretSnapshot }
    | {
        status: "received";
        cardId: string;
        terminalSnapshot: SecretSnapshot;
        ref: string;
        fieldIds: string[];
        allowedHosts: string[];
        expiresAt: number;
      }
    | { status: "cancelled" | "expired"; cardId: string; terminalSnapshot: SecretSnapshot } {
    const pending = this.#pendingByMsgId.get(msgId);
    if (!pending || pending.chatId !== chatId) return { status: "ignored" };

    const action = parseSecretAction(payload);
    if (!action) return { status: "ignored" };

    if (nowMs >= pending.expiresAtMs || Math.floor(nowMs / 1000) >= pending.snapshot.expiresAt) {
      const closed = this.closePendingCard(pending.cardId, "expired")!;
      return { status: "expired", cardId: pending.cardId, terminalSnapshot: closed.terminalSnapshot };
    }

    if (action.action === "dismiss") {
      const closed = this.closePendingCard(pending.cardId, "cancelled")!;
      return { status: "cancelled", cardId: pending.cardId, terminalSnapshot: closed.terminalSnapshot };
    }

    const rotateForRetry = (errorMessage: string) => {
      const nextKp = generateSecretHandoffKeyPair();
      const built = buildRetrySecretSnapshot(pending.snapshot, {
        handoff_pk: nextKp.publicKey,
        error: errorMessage,
      });
      if (!built.ok) {
        nextKp.privateKey.fill(0);
        const closed = this.closePendingCard(pending.cardId, "expired")!;
        return { status: "expired" as const, cardId: pending.cardId, terminalSnapshot: closed.terminalSnapshot };
      }
      pending.privateKey.fill(0);
      const updated: BridgePendingSecretCard = {
        ...pending,
        snapshot: built.snapshot,
        privateKey: nextKp.privateKey,
      };
      this.#pendingByMsgId.set(msgId, updated);
      this.#pendingByCardId.set(pending.cardId, updated);
      return { status: "retry" as const, cardId: pending.cardId, retrySnapshot: built.snapshot };
    };

    let unsealed: Record<string, string>;
    try {
      unsealed = unsealSecretValues(pending.snapshot.handoff_pk, pending.privateKey, action.sealed);
    } catch {
      return rotateForRetry("Could not decrypt secret, please try again");
    }

    const validated = validateSecretPlaintextValues(pending.snapshot, unsealed);
    if (!validated.ok) {
      return rotateForRetry("Missing or invalid required fields, please try again");
    }

    const id = randomBytes(16).toString("hex");
    const ref = `${SECRET_REF_PREFIX}${id}`;
    const ttlMs = Math.min(Math.max(pending.ttlMs || DEFAULT_TTL_MS, 60_000), MAX_TTL_MS);
    const allowedHosts = pending.allowedHosts.map(normalizeHostPattern).filter(Boolean);
    const handle: BridgeSecretHandle = {
      ref,
      id,
      label: pending.snapshot.title ?? pending.snapshot.prompt.slice(0, 60),
      values: { ...validated.values },
      allowedHosts,
      expiresAt: nowMs + ttlMs,
    };
    this.#handles.set(id, handle);
    for (const val of Object.values(validated.values)) {
      this.registerForScrubbing(val);
    }

    const closed = this.closePendingCard(pending.cardId, "received")!;
    return {
      status: "received",
      cardId: pending.cardId,
      terminalSnapshot: closed.terminalSnapshot,
      ref,
      fieldIds: Object.keys(validated.values),
      allowedHosts,
      expiresAt: handle.expiresAt,
    };
  }

  checkAvailable(
    refOrId: string,
    host?: string,
    nowMs = Date.now(),
  ): { available: boolean; fields: string[]; allowedHosts: string[]; hostAllowed?: boolean } {
    const id = refOrId.startsWith(SECRET_REF_PREFIX) ? refOrId.slice(SECRET_REF_PREFIX.length) : refOrId;
    const handle = this.#handles.get(id);
    if (!handle || nowMs >= handle.expiresAt) {
      if (handle) this.#handles.delete(id);
      return { available: false, fields: [], allowedHosts: [] };
    }
    return {
      available: true,
      fields: Object.keys(handle.values),
      allowedHosts: handle.allowedHosts,
      ...(host ? { hostAllowed: hostMatchesAllowed(handle.allowedHosts, host) } : {}),
    };
  }

  interpolateForHttp(template: string, targetUrl: string, nowMs = Date.now()): string {
    const matches = Array.from(template.matchAll(SECRET_PLACEHOLDER_RE));
    if (matches.length === 0) return template;

    let out = "";
    let lastIndex = 0;
    for (const match of matches) {
      const idx = match.index ?? 0;
      out += template.slice(lastIndex, idx);
      const id = match[1]!;
      const fieldId = match[2]!;
      const handle = this.#handles.get(id);
      if (!handle || nowMs >= handle.expiresAt) {
        if (handle) this.#handles.delete(id);
        throw new Error(`Secret reference "secret://${id}" not found or expired`);
      }
      if (!hostMatchesAllowed(handle.allowedHosts, targetUrl)) {
        throw new Error(
          `Secret "secret://${id}" is not authorized for destination "${targetUrl}" (allowed: ${handle.allowedHosts.join(", ") || "none"})`,
        );
      }
      const val = handle.values[fieldId];
      if (!val) throw new Error(`Field "${fieldId}" not found in secret://${id}`);
      this.registerForScrubbing(val);
      out += val;
      lastIndex = idx + match[0].length;
    }
    out += template.slice(lastIndex);
    return out;
  }
}
