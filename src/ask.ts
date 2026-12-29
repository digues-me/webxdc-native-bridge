import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_BATCH_TEXT_CODE_POINTS,
  MAX_DETAILS_CODE_POINTS,
  reduceAskUpdates,
  sanitizeText,
  validateAction,
  validateSnapshot,
  type AskAction,
  type AskBatchAnswer,
  type AskBatchQuestion,
  type AskKind,
  type AskOptionStyle,
  type AskSelection,
  type AskSnapshot,
} from "../vendor/ask/v1/reduce.js";

export {
  MAX_BATCH_TEXT_CODE_POINTS,
  MAX_DETAILS_CODE_POINTS,
  reduceAskUpdates,
  sanitizeText,
  validateAction,
  validateSnapshot,
};
export type {
  AskAction,
  AskBatchAnswer,
  AskBatchQuestion,
  AskKind,
  AskOptionStyle,
  AskSelection,
  AskSnapshot,
};

export const MAX_UPDATE_BYTES = 8_192;

const VENDOR_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "vendor",
  "ask",
  "v1",
);

const XDC_FILES = [
  "manifest.toml",
  "native.json",
  "index.html",
  "reduce.js",
] as const;

export interface AskOptionInput {
  id: string;
  label: string;
  description?: string;
  style?: AskOptionStyle;
}

export interface QuestionCardInput {
  title?: string;
  prompt: string;
  details?: string;
  selection?: AskSelection;
  options: AskOptionInput[];
  allowFreeText?: boolean;
}

export interface BatchQuestionItemInput {
  id: string;
  title?: string;
  prompt: string;
  details?: string;
  selection?: AskSelection;
  options: AskOptionInput[];
  allowFreeText?: boolean;
}

export interface BatchQuestionCardInput {
  title?: string;
  questions: BatchQuestionItemInput[];
}

export interface ApprovalCardInput {
  title: string;
  prompt: string;
  details: string;
  approveLabel?: string;
  allowAlwaysLabel?: string;
  denyLabel?: string;
}

export type TerminalOutcome =
  | { state: "answered"; options?: string[]; text?: string; answers?: AskBatchAnswer[] }
  | { state: "cancelled" }
  | { state: "expired" };

export interface StatusUpdateEnvelope {
  payload: Record<string, unknown>;
  summary: string;
  document?: string;
  notify?: Record<string, string>;
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function utf8ByteLength(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

/**
 * Escapes control characters (except \n), Unicode bidi marks, zero-width space,
 * line/paragraph separators, and Unicode Tag characters visibly so an owner
 * never approves text that differs silently from what executes.
 */
export function escapeControlAndBidi(text: string): string {
  return text
    .toWellFormed()
    .replace(
      /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]|\p{Default_Ignorable_Code_Point}/gu,
      (ch) => {
        const cp = ch.codePointAt(0)!;
        return cp <= 0xffff
          ? `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`
          : `\\u{${cp.toString(16).toUpperCase()}}`;
      },
    );
}

/**
 * Slices a string by Unicode code points (never splitting a surrogate pair).
 */
export function sliceCodePoints(text: string, maxCodePoints: number): string {
  const safe = text.toWellFormed();
  const chars = Array.from(safe);
  return chars.length <= maxCodePoints ? safe : chars.slice(0, maxCodePoints).join("");
}

/**
 * Formats structured tool arguments into concise, human-readable lines for
 * mobile approval cards instead of dumping raw JSON.
 */
export function formatApprovalDetails(toolInput: unknown, cwd?: string): string {
  const lines: string[] = [];
  if (cwd) {
    lines.push(`cwd: ${cwd}`);
  }
  if (toolInput === null || toolInput === undefined) {
    return lines.join("\n") || "(no arguments)";
  }
  if (typeof toolInput === "string") {
    lines.push(toolInput);
    return lines.join("\n");
  }
  if (typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const entries = Object.entries(toolInput as Record<string, unknown>);
    if (entries.length === 0) {
      lines.push("(no arguments)");
      return lines.join("\n");
    }
    for (const [key, val] of entries) {
      if (typeof val === "string") {
        if (val.includes("\n")) {
          lines.push(`${key}:`);
          for (const sub of val.replace(/\r\n/g, "\n").split("\n")) {
            lines.push(`  | ${sub}`);
          }
        } else {
          lines.push(`${key}: ${val}`);
        }
      } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
        lines.push(`${key}: ${String(val)}`);
      } else {
        lines.push(`${key}: ${JSON.stringify(val)}`);
      }
    }
    return lines.join("\n");
  }
  lines.push(JSON.stringify(toolInput, null, 2));
  return lines.join("\n");
}

/**
 * Prefixes a card title with an optional origin tag (e.g. `[project]`) while
 * keeping the result within the 80 code-point spec limit.
 */
export function formatOriginTitle(baseTitle: string | undefined, origin: string | undefined): string | undefined {
  const cleanOrigin = origin?.replace(/[\r\n]+/g, " ").trim();
  const cleanBase = baseTitle?.replace(/[\r\n]+/g, " ").trim();
  if (!cleanOrigin && !cleanBase) return undefined;
  const combined = cleanOrigin && cleanBase ? `[${cleanOrigin}] ${cleanBase}` : cleanBase || `[${cleanOrigin}]`;
  const chars = Array.from(combined);
  return chars.length <= 80 ? combined : `${chars.slice(0, 79).join("")}…`;
}

function longestOptionId(options: ReadonlyArray<{ id: string }>): string {
  let best = options[0]?.id ?? "";
  let bestBytes = Buffer.byteLength(best, "utf8");
  for (let i = 1; i < options.length; i++) {
    const id = options[i]!.id;
    const bytes = Buffer.byteLength(id, "utf8");
    if (bytes > bestBytes) {
      best = id;
      bestBytes = bytes;
    }
  }
  return best;
}

function checkWorstCaseEnvelopeBytes(openSnapshot: AskSnapshot): { ok: true } | { ok: false; bytes: number } {
  const openBytes = utf8ByteLength(buildStatusUpdateEnvelope(openSnapshot, { isOpening: true }));
  if (openBytes > MAX_UPDATE_BYTES) {
    return { ok: false, bytes: openBytes };
  }

  if (Array.isArray(openSnapshot.questions)) {
    const worstEmoji = "😀".repeat(MAX_BATCH_TEXT_CODE_POINTS);
    const answers: AskBatchAnswer[] = openSnapshot.questions.map((q) => ({
      id: q.id,
      options: q.selection === "multiple" ? q.options.map((o) => o.id) : [longestOptionId(q.options)],
      ...(q.allowFreeText ? { text: worstEmoji } : {}),
    }));
    const worstTerminal = buildTerminalSnapshot(openSnapshot, { state: "answered", answers });
    const echoBytes = utf8ByteLength(buildStatusUpdateEnvelope(worstTerminal, { isOpening: false }));
    if (echoBytes > MAX_UPDATE_BYTES) {
      return { ok: false, bytes: echoBytes };
    }
    return { ok: true };
  }

  const worstEmoji = "😀".repeat(500);
  const opts = openSnapshot.options ?? [];
  const candidates: string[][] =
    openSnapshot.selection === "multiple"
      ? [opts.map((o) => o.id)]
      : opts.map((o) => [o.id]);
  let maxEchoBytes = 0;
  for (const chosen of candidates) {
    const terminal = buildTerminalSnapshot(openSnapshot, {
      state: "answered",
      options: chosen,
      ...(openSnapshot.allowFreeText ? { text: worstEmoji } : {}),
    });
    const echoBytes = utf8ByteLength(buildStatusUpdateEnvelope(terminal, { isOpening: false }));
    if (echoBytes > maxEchoBytes) maxEchoBytes = echoBytes;
  }
  if (maxEchoBytes > MAX_UPDATE_BYTES) {
    return { ok: false, bytes: maxEchoBytes };
  }
  return { ok: true };
}

export function buildOpenQuestionSnapshot(
  input: QuestionCardInput,
): { ok: true; snapshot: AskSnapshot } | { ok: false; error: string } {
  const raw: Record<string, unknown> = {
    v: 1,
    seq: 1,
    state: "open",
    kind: "question",
    prompt: input.prompt,
    selection: input.selection ?? "single",
    options: input.options,
    allowFreeText: input.allowFreeText ?? false,
  };
  if (input.title !== undefined) raw.title = input.title;
  if (input.details !== undefined) raw.details = input.details;

  const snapshot = validateSnapshot(raw);
  if (!snapshot) {
    return { ok: false, error: "Invalid question snapshot (check limits, unique option IDs, and non-empty fields)" };
  }
  const sizeCheck = checkWorstCaseEnvelopeBytes(snapshot);
  if (!sizeCheck.ok) {
    return {
      ok: false,
      error: `Question card worst-case update exceeds ${MAX_UPDATE_BYTES} UTF-8 bytes (${sizeCheck.bytes} bytes)`,
    };
  }
  return { ok: true, snapshot };
}

export function buildOpenBatchQuestionSnapshot(
  input: BatchQuestionCardInput,
): { ok: true; snapshot: AskSnapshot } | { ok: false; error: string } {
  if (input.questions.length === 1) {
    const only = input.questions[0]!;
    return buildOpenQuestionSnapshot({
      title: only.title ?? input.title,
      prompt: only.prompt,
      details: only.details,
      selection: only.selection,
      options: only.options,
      allowFreeText: only.allowFreeText,
    });
  }

  const raw: Record<string, unknown> = {
    v: 1,
    seq: 1,
    state: "open",
    kind: "question",
    questions: input.questions,
  };
  if (input.title !== undefined) raw.title = input.title;

  const snapshot = validateSnapshot(raw);
  if (!snapshot) {
    return {
      ok: false,
      error: "Invalid batch question snapshot (2-4 questions, unique IDs, 1-8 options each)",
    };
  }
  const sizeCheck = checkWorstCaseEnvelopeBytes(snapshot);
  if (!sizeCheck.ok) {
    return {
      ok: false,
      error: `Batch question worst-case update exceeds ${MAX_UPDATE_BYTES} UTF-8 bytes (${sizeCheck.bytes} bytes)`,
    };
  }
  return { ok: true, snapshot };
}

export function buildOpenApprovalSnapshot(
  input: ApprovalCardInput,
): { ok: true; snapshot: AskSnapshot } | { ok: false; reason: "prompt_too_long" | "details_too_long" | "invalid"; error: string } {
  if (codePointLength(input.prompt.trim()) > 500) {
    return { ok: false, reason: "prompt_too_long", error: "Approval prompt exceeds 500 code points" };
  }
  if (codePointLength(input.details.trim()) > MAX_DETAILS_CODE_POINTS) {
    return {
      ok: false,
      reason: "details_too_long",
      error: `Approval details exceed ${MAX_DETAILS_CODE_POINTS} code points`,
    };
  }

  const options: Array<{ id: string; label: string; style: AskOptionStyle }> = [
    { id: "approve", label: input.approveLabel ?? "Approve", style: "primary" },
  ];
  if (input.allowAlwaysLabel) {
    options.push({ id: "approve_always", label: input.allowAlwaysLabel, style: "default" });
  }
  options.push({ id: "deny", label: input.denyLabel ?? "Deny", style: "destructive" });

  const raw: Record<string, unknown> = {
    v: 1,
    seq: 1,
    state: "open",
    kind: "approval",
    title: input.title,
    prompt: input.prompt,
    details: input.details,
    selection: "single",
    allowFreeText: false,
    options,
  };

  const snapshot = validateSnapshot(raw);
  if (!snapshot) {
    return { ok: false, reason: "invalid", error: "Invalid approval snapshot" };
  }
  const sizeCheck = checkWorstCaseEnvelopeBytes(snapshot);
  if (!sizeCheck.ok) {
    return {
      ok: false,
      reason: "details_too_long",
      error: `Approval card worst-case update exceeds ${MAX_UPDATE_BYTES} UTF-8 bytes (${sizeCheck.bytes} bytes)`,
    };
  }
  return { ok: true, snapshot };
}

export function buildTerminalSnapshot(
  openSnapshot: AskSnapshot,
  outcome: TerminalOutcome,
): AskSnapshot {
  if (Array.isArray(openSnapshot.questions)) {
    const raw: Record<string, unknown> = {
      v: 1,
      seq: openSnapshot.seq + 1,
      state: outcome.state,
      kind: "question",
      questions: openSnapshot.questions,
    };
    if (openSnapshot.title !== undefined) raw.title = openSnapshot.title;

    if (outcome.state === "answered") {
      raw.answers = (outcome.answers ?? []).map((a) => {
        const entry: Record<string, unknown> = { id: a.id };
        if (a.options.length > 0) entry.options = a.options;
        if (a.text !== undefined) entry.text = a.text;
        return entry;
      });
    }

    const validated = validateSnapshot(raw);
    if (!validated) {
      throw new Error(`Failed to construct valid batch terminal snapshot (${outcome.state})`);
    }
    return validated;
  }

  const raw: Record<string, unknown> = {
    v: 1,
    seq: openSnapshot.seq + 1,
    state: outcome.state,
    kind: openSnapshot.kind,
    prompt: openSnapshot.prompt,
    selection: openSnapshot.selection,
    options: openSnapshot.options,
    allowFreeText: openSnapshot.allowFreeText,
  };
  if (openSnapshot.title !== undefined) raw.title = openSnapshot.title;
  if (openSnapshot.details !== undefined) raw.details = openSnapshot.details;

  if (outcome.state === "answered") {
    const answer: Record<string, unknown> = {};
    if (outcome.options && outcome.options.length > 0) {
      answer.options = outcome.options;
    }
    if (outcome.text !== undefined) {
      answer.text = outcome.text;
    }
    raw.answer = answer;
  }

  const validated = validateSnapshot(raw);
  if (!validated) {
    throw new Error(`Failed to construct valid terminal snapshot (${outcome.state})`);
  }
  return validated;
}

export function parseIncomingAction(
  payload: unknown,
  storedOpenSnapshot: AskSnapshot,
): AskAction | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.action !== "string") {
    return null;
  }
  return validateAction(payload, storedOpenSnapshot);
}

export function snapshotToWirePayload(snapshot: AskSnapshot): Record<string, unknown> {
  if (Array.isArray(snapshot.questions)) {
    const wire: Record<string, unknown> = {
      v: snapshot.v,
      seq: snapshot.seq,
      state: snapshot.state,
      kind: snapshot.kind,
      questions: snapshot.questions,
    };
    if (snapshot.title !== undefined) wire.title = snapshot.title;
    if (snapshot.answers !== undefined) {
      wire.answers = snapshot.answers.map((a) => {
        const entry: Record<string, unknown> = { id: a.id };
        if (a.options.length > 0) entry.options = a.options;
        if (a.text !== undefined) entry.text = a.text;
        return entry;
      });
    }
    return wire;
  }

  const wire: Record<string, unknown> = {
    v: snapshot.v,
    seq: snapshot.seq,
    state: snapshot.state,
    kind: snapshot.kind,
    prompt: snapshot.prompt,
    selection: snapshot.selection,
    options: snapshot.options,
    allowFreeText: snapshot.allowFreeText,
  };
  if (snapshot.title !== undefined) wire.title = snapshot.title;
  if (snapshot.details !== undefined) wire.details = snapshot.details;
  if (snapshot.answer !== undefined) {
    const answer: Record<string, unknown> = {};
    if (snapshot.answer.options.length > 0) {
      answer.options = snapshot.answer.options;
    }
    if (snapshot.answer.text !== undefined) {
      answer.text = snapshot.answer.text;
    }
    wire.answer = answer;
  }
  return wire;
}

export function buildStatusUpdateEnvelope(
  snapshot: AskSnapshot,
  opts: { isOpening: boolean },
): StatusUpdateEnvelope {
  const isBatch = Array.isArray(snapshot.questions);
  const firstPrompt = isBatch
    ? snapshot.questions?.[0]?.prompt.split("\n")[0] ?? "Questions"
    : snapshot.prompt?.split("\n")[0] ?? "Prompt";
  const label = snapshot.title ?? firstPrompt;

  let summary: string;
  if (snapshot.state === "open") {
    if (isBatch) {
      summary = `${label} (${snapshot.questions!.length} questions)`;
    } else if (snapshot.kind === "approval") {
      summary = `Approval needed: ${label}`;
    } else {
      summary = firstPrompt;
    }
  } else if (snapshot.state === "answered") {
    if (isBatch) {
      summary = "Answered";
    } else {
      const chosen = (snapshot.answer?.options ?? [])
        .map((id) => snapshot.options?.find((o) => o.id === id)?.label ?? id)
        .join(", ");
      const free = snapshot.answer?.text;
      const parts = [chosen, free].filter((p): p is string => Boolean(p));
      summary = parts.length > 0 ? `Answered: ${parts.join(" - ")}` : "Answered";
    }
  } else if (snapshot.state === "cancelled") {
    summary = "Cancelled";
  } else {
    summary = "Expired";
  }

  const envelope: StatusUpdateEnvelope = {
    payload: snapshotToWirePayload(snapshot),
    summary: sliceCodePoints(summary, 140),
  };
  if (snapshot.title !== undefined) {
    envelope.document = sliceCodePoints(snapshot.title, 80);
  }
  if (opts.isOpening) {
    envelope.notify = { "*": envelope.summary };
  }
  return envelope;
}

// --- Zero-dependency ZIP (store method 0) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, entry.data);
    centralParts.push(central);
    offset += local.length + entry.data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

let cachedXdcBuffer: Buffer | null = null;

export function getAskXdcBuffer(): Buffer {
  if (cachedXdcBuffer) return cachedXdcBuffer;
  const entries = XDC_FILES.map((name) => ({
    name,
    data: readFileSync(join(VENDOR_DIR, name)),
  }));
  cachedXdcBuffer = createStoredZip(entries);
  return cachedXdcBuffer;
}
