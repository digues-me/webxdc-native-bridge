// Pure reducer for webxdc-native assistant-task v1.
// Shared between reference/assistant-task/v1/index.html and conformance tests.

const VALID_STATES = new Set(["running", "waiting", "done", "stopped", "failed"]);
const TERMINAL_STATES = new Set(["done", "stopped", "failed"]);
const VALID_STEP_STATES = new Set(["pending", "running", "done", "failed", "skipped"]);
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const CTRL_MULTI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

function codePointLen(s) {
  return Array.from(s).length;
}

function sanitizeSingleLine(value, maxLen) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(CTRL_SINGLE_RE, " ").replace(BIDI_RE, "").replace(/\s+/g, " ").trim();
  const len = codePointLen(cleaned);
  if (len < 1 || len > maxLen) return null;
  return cleaned;
}

function sanitizeMultiline(value, maxLen) {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(/\r\n?/g, "\n")
    .replace(CTRL_MULTI_RE, "")
    .replace(BIDI_RE, "")
    .trim();
  const len = codePointLen(cleaned);
  if (len < 1 || len > maxLen) return null;
  return cleaned;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parsePhrases(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) return null;
  const out = [];
  for (const item of raw) {
    const clean = sanitizeSingleLine(item, 160);
    if (!clean) return null;
    out.push(clean);
  }
  return out;
}

function parseProgress(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) return null;
  return raw;
}

function parseSteps(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 12) return null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (typeof item.id !== "string" || !STEP_ID_RE.test(item.id) || seen.has(item.id)) return null;
    const label = sanitizeSingleLine(item.label, 80);
    if (!label) return null;
    if (typeof item.state !== "string" || !VALID_STEP_STATES.has(item.state)) return null;
    seen.add(item.id);
    out.push({ id: item.id, label, state: item.state });
  }
  return out;
}

export function parseAssistantTaskSnapshot(payload) {
  if (!isPlainObject(payload)) return null;
  if (payload.v !== 1) return null;
  if (!Number.isSafeInteger(payload.seq) || payload.seq < 1) return null;
  if (typeof payload.state !== "string" || !VALID_STATES.has(payload.state)) return null;
  const title = sanitizeSingleLine(payload.title, 80);
  if (!title) return null;

  let statusLine;
  if (payload.statusLine !== undefined && payload.statusLine !== null) {
    const clean = sanitizeSingleLine(payload.statusLine, 160);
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

  let resultSummary;
  if (payload.resultSummary !== undefined && payload.resultSummary !== null) {
    const clean = sanitizeMultiline(payload.resultSummary, 500);
    if (!clean) return null;
    resultSummary = clean;
  }

  return {
    v: 1,
    seq: payload.seq,
    state: payload.state,
    title,
    ...(statusLine !== undefined ? { statusLine } : {}),
    ...(phrases !== undefined ? { phrases } : {}),
    ...(progress !== undefined ? { progress } : {}),
    canStop,
    ...(steps !== undefined ? { steps } : {}),
    ...(resultSummary !== undefined ? { resultSummary } : {}),
  };
}

export function isAssistantTaskStopAction(payload) {
  return isPlainObject(payload) && payload.v === 1 && payload.action === "stop";
}

export function parseAssistantTaskTick(payload) {
  if (!isPlainObject(payload)) return null;
  if (payload.v !== 1 || payload.t !== "task_tick") return null;
  if (!Number.isSafeInteger(payload.seq) || payload.seq < 1) return null;

  let statusLine;
  if (payload.statusLine !== undefined && payload.statusLine !== null) {
    const clean = sanitizeSingleLine(payload.statusLine, 160);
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

export function reduceAssistantTaskUpdates(updates) {
  let snapshot = null;
  let stopRequested = false;

  if (!Array.isArray(updates)) {
    return { snapshot: null, stopRequested: false };
  }

  for (const update of updates) {
    const payload = isPlainObject(update) && "payload" in update ? update.payload : update;
    if (!isPlainObject(payload)) continue;

    if (isAssistantTaskStopAction(payload)) {
      if (snapshot && !TERMINAL_STATES.has(snapshot.state) && snapshot.canStop) {
        stopRequested = true;
      }
      continue;
    }

    const next = parseAssistantTaskSnapshot(payload);
    if (!next) continue;
    if (snapshot && TERMINAL_STATES.has(snapshot.state)) continue;
    if (snapshot && next.seq <= snapshot.seq) continue;

    snapshot = next;
    if (TERMINAL_STATES.has(next.state)) {
      stopRequested = false;
    }
  }

  return { snapshot, stopRequested };
}

export function applyAssistantTaskTick(state, rawTick) {
  if (!state || !state.snapshot || TERMINAL_STATES.has(state.snapshot.state)) return state;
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
