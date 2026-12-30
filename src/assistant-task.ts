import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MAX_TASK_TITLE_CODE_POINTS = 80;
export const MAX_TASK_STATUS_LINE_CODE_POINTS = 160;
export const MAX_TASK_PHRASES = 8;
export const MAX_TASK_STEPS = 12;
export const MAX_TASK_STEP_LABEL_CODE_POINTS = 80;
export const MAX_TASK_RESULT_SUMMARY_CODE_POINTS = 500;

export type AssistantTaskState = "running" | "waiting" | "done" | "stopped" | "failed";
export type AssistantTaskTerminalState = "done" | "stopped" | "failed";
export type AssistantTaskStepState = "pending" | "running" | "done" | "failed" | "skipped";

export const VALID_ASSISTANT_TASK_STATES = new Set<AssistantTaskState>([
  "running",
  "waiting",
  "done",
  "stopped",
  "failed",
]);

export const TERMINAL_ASSISTANT_TASK_STATES = new Set<AssistantTaskTerminalState>([
  "done",
  "stopped",
  "failed",
]);

export const VALID_ASSISTANT_TASK_STEP_STATES = new Set<AssistantTaskStepState>([
  "pending",
  "running",
  "done",
  "failed",
  "skipped",
]);

const STEP_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const CTRL_MULTI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export interface AssistantTaskStep {
  readonly id: string;
  readonly label: string;
  readonly state: AssistantTaskStepState;
}

export interface AssistantTaskSnapshot {
  readonly v: 1;
  readonly seq: number;
  readonly state: AssistantTaskState;
  readonly title: string;
  readonly statusLine?: string;
  readonly phrases?: string[];
  readonly progress?: number;
  readonly canStop: boolean;
  readonly steps?: AssistantTaskStep[];
  readonly resultSummary?: string;
}

export interface AssistantTaskSnapshotInput {
  readonly title: string;
  readonly state?: AssistantTaskState;
  readonly statusLine?: string | null;
  readonly phrases?: readonly string[] | null;
  readonly progress?: number | null;
  readonly canStop?: boolean;
  readonly steps?: readonly AssistantTaskStep[] | null;
  readonly resultSummary?: string | null;
}

export interface AssistantTaskStopAction {
  readonly v: 1;
  readonly action: "stop";
}

export interface AssistantTaskTick {
  readonly v: 1;
  readonly t: "task_tick";
  readonly seq: number;
  readonly statusLine?: string;
  readonly phrases?: string[];
  readonly progress?: number;
}

export interface AssistantTaskTickInput {
  readonly seq: number;
  readonly statusLine?: string | null;
  readonly phrases?: readonly string[] | null;
  readonly progress?: number | null;
}

export interface AssistantTaskReducedState {
  readonly snapshot: AssistantTaskSnapshot | null;
  readonly stopRequested: boolean;
}

export interface AssistantTaskEnvelope {
  payload: AssistantTaskSnapshot;
  summary: string;
  document: string;
  notify?: Record<string, string>;
}

let cachedAssistantTaskXdc: Buffer | null = null;

export function getAssistantTaskXdcBuffer(): Buffer {
  if (cachedAssistantTaskXdc) return cachedAssistantTaskXdc;
  const xdcPath = fileURLToPath(
    new URL("../vendor/assistant-task/assistant-task-v1.task.xdc", import.meta.url),
  );
  cachedAssistantTaskXdc = readFileSync(xdcPath);
  return cachedAssistantTaskXdc;
}

export function isAssistantTaskTerminalState(
  state: AssistantTaskState,
): state is AssistantTaskTerminalState {
  return TERMINAL_ASSISTANT_TASK_STATES.has(state as AssistantTaskTerminalState);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function codePointLen(s: string): number {
  return Array.from(s).length;
}

function sanitizeSingleLine(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .toWellFormed()
    .replace(CTRL_SINGLE_RE, " ")
    .replace(BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  const len = codePointLen(cleaned);
  if (len < 1 || len > maxLen) return null;
  return cleaned;
}

function sanitizeMultiline(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .toWellFormed()
    .replace(/\r\n?/g, "\n")
    .replace(CTRL_MULTI_RE, "")
    .replace(BIDI_RE, "")
    .trim();
  const len = codePointLen(cleaned);
  if (len < 1 || len > maxLen) return null;
  return cleaned;
}

function parsePhrases(raw: unknown): string[] | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_TASK_PHRASES) return null;
  const out: string[] = [];
  for (const item of raw) {
    const clean = sanitizeSingleLine(item, MAX_TASK_STATUS_LINE_CODE_POINTS);
    if (!clean) return null;
    out.push(clean);
  }
  return out;
}

function parseProgress(raw: unknown): number | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) return null;
  return raw;
}

function parseSteps(raw: unknown): AssistantTaskStep[] | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_TASK_STEPS) return null;
  const seen = new Set<string>();
  const out: AssistantTaskStep[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (typeof item.id !== "string" || !STEP_ID_RE.test(item.id) || seen.has(item.id)) return null;
    const label = sanitizeSingleLine(item.label, MAX_TASK_STEP_LABEL_CODE_POINTS);
    if (!label) return null;
    if (
      typeof item.state !== "string" ||
      !VALID_ASSISTANT_TASK_STEP_STATES.has(item.state as AssistantTaskStepState)
    ) {
      return null;
    }
    seen.add(item.id);
    out.push({ id: item.id, label, state: item.state as AssistantTaskStepState });
  }
  return out;
}

export function parseAssistantTaskSnapshot(payload: unknown): AssistantTaskSnapshot | null {
  if (!isPlainObject(payload)) return null;
  if (payload.v !== 1) return null;
  if (typeof payload.seq !== "number" || !Number.isSafeInteger(payload.seq) || payload.seq < 1) {
    return null;
  }
  if (
    typeof payload.state !== "string" ||
    !VALID_ASSISTANT_TASK_STATES.has(payload.state as AssistantTaskState)
  ) {
    return null;
  }

  const title = sanitizeSingleLine(payload.title, MAX_TASK_TITLE_CODE_POINTS);
  if (!title) return null;

  let statusLine: string | undefined;
  if (payload.statusLine !== undefined && payload.statusLine !== null) {
    const clean = sanitizeSingleLine(payload.statusLine, MAX_TASK_STATUS_LINE_CODE_POINTS);
    if (!clean) return null;
    statusLine = clean;
  }

  const phrases = parsePhrases(payload.phrases);
  if (phrases === null) return null;

  const progress = parseProgress(payload.progress);
  if (progress === null) return null;

  if (payload.canStop !== undefined && typeof payload.canStop !== "boolean") return null;
  const canStop = payload.canStop === true;

  const steps = parseSteps(payload.steps);
  if (steps === null) return null;

  let resultSummary: string | undefined;
  if (payload.resultSummary !== undefined && payload.resultSummary !== null) {
    const clean = sanitizeMultiline(payload.resultSummary, MAX_TASK_RESULT_SUMMARY_CODE_POINTS);
    if (!clean) return null;
    resultSummary = clean;
  }

  return {
    v: 1,
    seq: payload.seq,
    state: payload.state as AssistantTaskState,
    title,
    ...(statusLine !== undefined ? { statusLine } : {}),
    ...(phrases !== undefined ? { phrases } : {}),
    ...(progress !== undefined ? { progress } : {}),
    canStop,
    ...(steps !== undefined ? { steps } : {}),
    ...(resultSummary !== undefined ? { resultSummary } : {}),
  };
}

export function buildAssistantTaskSnapshot(
  seq: number,
  input: AssistantTaskSnapshotInput,
): { ok: true; snapshot: AssistantTaskSnapshot } | { ok: false; error: string } {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    return { ok: false, error: "seq must be an integer >= 1" };
  }
  const state = input.state ?? "running";
  if (!VALID_ASSISTANT_TASK_STATES.has(state)) {
    return { ok: false, error: `Invalid task state: ${String(state)}` };
  }
  const raw: Record<string, unknown> = {
    v: 1,
    seq,
    state,
    title: input.title,
    ...(input.statusLine !== undefined ? { statusLine: input.statusLine } : {}),
    ...(input.phrases !== undefined ? { phrases: input.phrases } : {}),
    ...(input.progress !== undefined ? { progress: input.progress } : {}),
    canStop: input.canStop ?? false,
    ...(input.steps !== undefined ? { steps: input.steps } : {}),
    ...(input.resultSummary !== undefined ? { resultSummary: input.resultSummary } : {}),
  };
  const parsed = parseAssistantTaskSnapshot(raw);
  if (!parsed) {
    return {
      ok: false,
      error:
        "Invalid assistant-task v1 snapshot (check title 1-80, statusLine 1-160, phrases 1-8, progress 0..1, steps 1-12, resultSummary 1-500)",
    };
  }
  return { ok: true, snapshot: parsed };
}

const MAX_TASK_ENVELOPE_BYTES = 8192;

function fitAssistantTaskEnvelope(env: AssistantTaskEnvelope): AssistantTaskEnvelope {
  if (Buffer.byteLength(JSON.stringify(env), "utf8") <= MAX_TASK_ENVELOPE_BYTES) return env;
  let payload: AssistantTaskSnapshot = { ...env.payload };
  const rebuild = (p: AssistantTaskSnapshot): AssistantTaskEnvelope => ({
    ...env,
    payload: p,
  });
  // Deterministic degradation order: phrases -> resultSummary -> steps -> statusLine.
  if (payload.phrases) {
    const { phrases: _phrases, ...rest } = payload;
    payload = rest;
    if (Buffer.byteLength(JSON.stringify(rebuild(payload)), "utf8") <= MAX_TASK_ENVELOPE_BYTES) {
      return rebuild(payload);
    }
  }
  if (payload.resultSummary) {
    const { resultSummary: _summary, ...rest } = payload;
    payload = rest;
    if (Buffer.byteLength(JSON.stringify(rebuild(payload)), "utf8") <= MAX_TASK_ENVELOPE_BYTES) {
      return rebuild(payload);
    }
  }
  if (payload.steps) {
    const { steps: _steps, ...rest } = payload;
    payload = rest;
    if (Buffer.byteLength(JSON.stringify(rebuild(payload)), "utf8") <= MAX_TASK_ENVELOPE_BYTES) {
      return rebuild(payload);
    }
  }
  if (payload.statusLine) {
    const { statusLine: _line, ...rest } = payload;
    payload = rest;
  }
  return rebuild(payload);
}

export function buildAssistantTaskEnvelope(
  snapshot: AssistantTaskSnapshot,
  opts?: { notify?: boolean },
): AssistantTaskEnvelope {
  const detail = snapshot.statusLine ?? snapshot.state;
  const summary = `${snapshot.title}: ${detail}`;
  const shouldNotify = opts?.notify ?? snapshot.seq === 1;
  return fitAssistantTaskEnvelope({
    payload: snapshot,
    summary,
    document: snapshot.title,
    ...(shouldNotify ? { notify: { "*": summary } } : {}),
  });
}

export function isAssistantTaskStopAction(payload: unknown): payload is AssistantTaskStopAction {
  return isPlainObject(payload) && payload.v === 1 && payload.action === "stop";
}

export function parseIncomingAssistantTaskStopAction(
  payload: unknown,
  current: AssistantTaskSnapshot,
): AssistantTaskStopAction | null {
  if (!isAssistantTaskStopAction(payload)) return null;
  if (isAssistantTaskTerminalState(current.state) || !current.canStop) return null;
  return { v: 1, action: "stop" };
}

export function parseAssistantTaskTick(payload: unknown): AssistantTaskTick | null {
  if (!isPlainObject(payload)) return null;
  if (payload.v !== 1 || payload.t !== "task_tick") return null;
  if (typeof payload.seq !== "number" || !Number.isSafeInteger(payload.seq) || payload.seq < 1) {
    return null;
  }

  let statusLine: string | undefined;
  if (payload.statusLine !== undefined && payload.statusLine !== null) {
    const clean = sanitizeSingleLine(payload.statusLine, MAX_TASK_STATUS_LINE_CODE_POINTS);
    if (!clean) return null;
    statusLine = clean;
  }

  const phrases = parsePhrases(payload.phrases);
  if (phrases === null) return null;

  const progress = parseProgress(payload.progress);
  if (progress === null) return null;

  if (statusLine === undefined && phrases === undefined && progress === undefined) return null;

  return {
    v: 1,
    t: "task_tick",
    seq: payload.seq,
    ...(statusLine !== undefined ? { statusLine } : {}),
    ...(phrases !== undefined ? { phrases } : {}),
    ...(progress !== undefined ? { progress } : {}),
  };
}

export function buildAssistantTaskTick(
  input: AssistantTaskTickInput,
): { ok: true; tick: AssistantTaskTick } | { ok: false; error: string } {
  const parsed = parseAssistantTaskTick({
    v: 1,
    t: "task_tick",
    seq: input.seq,
    ...(input.statusLine !== undefined ? { statusLine: input.statusLine } : {}),
    ...(input.phrases !== undefined ? { phrases: input.phrases } : {}),
    ...(input.progress !== undefined ? { progress: input.progress } : {}),
  });
  if (!parsed) {
    return {
      ok: false,
      error:
        "Invalid assistant-task v1 tick (requires seq >= 1 and at least one of statusLine, phrases, or progress)",
    };
  }
  return { ok: true, tick: parsed };
}

export function reduceAssistantTaskUpdates(updates: ReadonlyArray<unknown>): AssistantTaskReducedState {
  let snapshot: AssistantTaskSnapshot | null = null;
  let stopRequested = false;

  if (!Array.isArray(updates)) {
    return { snapshot: null, stopRequested: false };
  }

  for (const update of updates) {
    const payload = isPlainObject(update) && "payload" in update ? update.payload : update;
    if (!isPlainObject(payload)) continue;

    if (isAssistantTaskStopAction(payload)) {
      if (snapshot && !isAssistantTaskTerminalState(snapshot.state) && snapshot.canStop) {
        stopRequested = true;
      }
      continue;
    }

    const next = parseAssistantTaskSnapshot(payload);
    if (!next) continue;
    if (snapshot && isAssistantTaskTerminalState(snapshot.state)) continue;
    if (snapshot && next.seq <= snapshot.seq) continue;

    snapshot = next;
    if (isAssistantTaskTerminalState(next.state)) {
      stopRequested = false;
    }
  }

  return { snapshot, stopRequested };
}

export function applyAssistantTaskTick(
  state: AssistantTaskReducedState,
  rawTick: unknown,
): AssistantTaskReducedState {
  if (!state || !state.snapshot || isAssistantTaskTerminalState(state.snapshot.state)) {
    return state;
  }
  const tick = parseAssistantTaskTick(rawTick);
  if (!tick || tick.seq < state.snapshot.seq) return state;
  return {
    ...state,
    snapshot: {
      ...state.snapshot,
      ...(tick.statusLine !== undefined ? { statusLine: tick.statusLine } : {}),
      ...(tick.phrases !== undefined ? { phrases: tick.phrases } : {}),
      ...(tick.progress !== undefined ? { progress: tick.progress } : {}),
    },
  };
}
