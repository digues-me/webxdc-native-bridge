// Reference reducer for webxdc-native type "ask" v1 (MIT License).
// Zero-dependency ES module shared between the HTML fallback and conformance tests.

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const VALID_STATES = new Set(["open", "answered", "cancelled", "expired"]);
const TERMINAL_STATES = new Set(["answered", "cancelled", "expired"]);
const VALID_KINDS = new Set(["question", "approval"]);
const VALID_SELECTIONS = new Set(["single", "multiple"]);
const VALID_STYLES = new Set(["default", "primary", "destructive"]);

export const MAX_BATCH_QUESTIONS = 4;
export const MIN_BATCH_QUESTIONS = 2;
export const MAX_DETAILS_CODE_POINTS = 4000;
export const MAX_SINGLE_TEXT_CODE_POINTS = 500;
export const MAX_BATCH_TEXT_CODE_POINTS = 200;

// Strip Unicode Cc (except \n when multiline is true) and bidi marks.
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_SINGLE_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const CTRL_MULTI_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;

export function sanitizeText(value, { maxCodePoints, multiline = false }) {
  if (typeof value !== "string") return null;
  let cleaned = value.replace(BIDI_RE, "");
  cleaned = cleaned.replace(multiline ? CTRL_MULTI_RE : CTRL_SINGLE_RE, "");
  cleaned = cleaned.trim();
  const len = Array.from(cleaned).length;
  if (len < 1 || len > maxCodePoints) return null;
  return cleaned;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isAbsent(v) {
  return v === undefined || v === null;
}

function parseOptionalText(value, opts) {
  if (isAbsent(value)) return { ok: true, value: null };
  const s = sanitizeText(value, opts);
  if (s === null) return { ok: false, value: null };
  return { ok: true, value: s };
}

function parseOptionIds(raw, validIds, selection) {
  if (isAbsent(raw)) return { ok: true, value: [] };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) {
    return { ok: false, value: [] };
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || !ID_RE.test(item)) return { ok: false, value: [] };
    if (!validIds.has(item) || seen.has(item)) return { ok: false, value: [] };
    seen.add(item);
    out.push(item);
  }
  if (selection === "single" && out.length > 1) return { ok: false, value: [] };
  return { ok: true, value: out };
}

function parseOptions(rawOptions) {
  if (!Array.isArray(rawOptions) || rawOptions.length < 1 || rawOptions.length > 8) {
    return null;
  }
  const options = [];
  const validIds = new Set();
  for (const rawOpt of rawOptions) {
    if (!isPlainObject(rawOpt)) return null;
    if (typeof rawOpt.id !== "string" || !ID_RE.test(rawOpt.id) || validIds.has(rawOpt.id)) {
      return null;
    }
    const label = sanitizeText(rawOpt.label, { maxCodePoints: 60, multiline: false });
    if (label === null) return null;
    const description = parseOptionalText(rawOpt.description, { maxCodePoints: 120, multiline: false });
    if (!description.ok) return null;
    const style = isAbsent(rawOpt.style) ? "default" : rawOpt.style;
    if (typeof style !== "string" || !VALID_STYLES.has(style)) return null;

    validIds.add(rawOpt.id);
    const opt = { id: rawOpt.id, label, style };
    if (description.value !== null) opt.description = description.value;
    options.push(opt);
  }
  return { options, validIds };
}

function parseBatchQuestion(rawQ, seenQuestionIds) {
  if (!isPlainObject(rawQ)) return null;
  if (typeof rawQ.id !== "string" || !ID_RE.test(rawQ.id) || seenQuestionIds.has(rawQ.id)) {
    return null;
  }
  const title = parseOptionalText(rawQ.title, { maxCodePoints: 80, multiline: false });
  if (!title.ok) return null;

  const prompt = sanitizeText(rawQ.prompt, { maxCodePoints: 500, multiline: true });
  if (prompt === null) return null;

  const details = parseOptionalText(rawQ.details, { maxCodePoints: MAX_DETAILS_CODE_POINTS, multiline: true });
  if (!details.ok) return null;

  const selection = isAbsent(rawQ.selection) ? "single" : rawQ.selection;
  if (typeof selection !== "string" || !VALID_SELECTIONS.has(selection)) return null;

  const allowFreeText = isAbsent(rawQ.allowFreeText) ? false : rawQ.allowFreeText;
  if (typeof allowFreeText !== "boolean") return null;

  const parsedOpts = parseOptions(rawQ.options);
  if (!parsedOpts) return null;

  seenQuestionIds.add(rawQ.id);
  const question = {
    id: rawQ.id,
    prompt,
    selection,
    options: parsedOpts.options,
    allowFreeText,
  };
  if (title.value !== null) question.title = title.value;
  if (details.value !== null) question.details = details.value;
  return question;
}

function parseBatchAnswers(rawAnswers, questions) {
  if (!Array.isArray(rawAnswers) || rawAnswers.length !== questions.length) {
    return null;
  }
  const byId = new Map(questions.map((q) => [q.id, q]));
  const seen = new Set();
  const out = [];

  for (const rawItem of rawAnswers) {
    if (!isPlainObject(rawItem)) return null;
    if (typeof rawItem.id !== "string" || !byId.has(rawItem.id) || seen.has(rawItem.id)) {
      return null;
    }
    const q = byId.get(rawItem.id);
    const validIds = new Set(q.options.map((o) => o.id));
    const optIds = parseOptionIds(rawItem.options, validIds, q.selection);
    if (!optIds.ok) return null;

    const text = parseOptionalText(rawItem.text, {
      maxCodePoints: MAX_BATCH_TEXT_CODE_POINTS,
      multiline: true,
    });
    if (!text.ok) return null;
    if (text.value !== null && !q.allowFreeText) return null;
    if (optIds.value.length === 0 && text.value === null) return null;

    seen.add(rawItem.id);
    const normalized = { id: rawItem.id, options: optIds.value };
    if (text.value !== null) normalized.text = text.value;
    out.push(normalized);
  }

  return seen.size === questions.length ? out : null;
}

export function validateSnapshot(payload) {
  if (!isPlainObject(payload)) return null;
  if (payload.v !== 1) return null;
  if (!Number.isInteger(payload.seq) || payload.seq < 1) return null;
  if (typeof payload.state !== "string" || !VALID_STATES.has(payload.state)) return null;

  const kind = isAbsent(payload.kind) ? "question" : payload.kind;
  if (typeof kind !== "string" || !VALID_KINDS.has(kind)) return null;

  const title = parseOptionalText(payload.title, { maxCodePoints: 80, multiline: false });
  if (!title.ok) return null;

  // Multi-question batch mode
  if (!isAbsent(payload.questions)) {
    if (kind !== "question") return null;
    // Root single-question fields must be absent when `questions` is present.
    if (
      !isAbsent(payload.prompt) ||
      !isAbsent(payload.details) ||
      !isAbsent(payload.selection) ||
      !isAbsent(payload.options) ||
      !isAbsent(payload.allowFreeText) ||
      !isAbsent(payload.answer)
    ) {
      return null;
    }
    if (
      !Array.isArray(payload.questions) ||
      payload.questions.length < MIN_BATCH_QUESTIONS ||
      payload.questions.length > MAX_BATCH_QUESTIONS
    ) {
      return null;
    }

    const questions = [];
    const seenQIds = new Set();
    for (const rawQ of payload.questions) {
      const q = parseBatchQuestion(rawQ, seenQIds);
      if (!q) return null;
      questions.push(q);
    }

    let answers = null;
    if (payload.state === "answered") {
      answers = parseBatchAnswers(payload.answers, questions);
      if (!answers) return null;
    } else if (!isAbsent(payload.answers)) {
      return null;
    }

    const normalized = {
      v: 1,
      seq: payload.seq,
      state: payload.state,
      kind: "question",
      questions,
    };
    if (title.value !== null) normalized.title = title.value;
    if (answers !== null) normalized.answers = answers;
    return normalized;
  }

  // Single-question or approval mode
  if (!isAbsent(payload.answers)) return null;

  const selection = isAbsent(payload.selection) ? "single" : payload.selection;
  if (typeof selection !== "string" || !VALID_SELECTIONS.has(selection)) return null;
  if (kind === "approval" && selection === "multiple") return null;

  const prompt = sanitizeText(payload.prompt, { maxCodePoints: 500, multiline: true });
  if (prompt === null) return null;

  const details = parseOptionalText(payload.details, { maxCodePoints: MAX_DETAILS_CODE_POINTS, multiline: true });
  if (!details.ok) return null;

  const allowFreeText = isAbsent(payload.allowFreeText) ? false : payload.allowFreeText;
  if (typeof allowFreeText !== "boolean") return null;

  const parsedOpts = parseOptions(payload.options);
  if (!parsedOpts) return null;

  let answer = null;
  if (payload.state === "answered") {
    if (!isPlainObject(payload.answer)) return null;
    const optIds = parseOptionIds(payload.answer.options, parsedOpts.validIds, selection);
    if (!optIds.ok) return null;
    const text = parseOptionalText(payload.answer.text, {
      maxCodePoints: MAX_SINGLE_TEXT_CODE_POINTS,
      multiline: true,
    });
    if (!text.ok) return null;
    if (optIds.value.length === 0 && text.value === null) return null;
    answer = { options: optIds.value };
    if (text.value !== null) answer.text = text.value;
  } else if (!isAbsent(payload.answer)) {
    return null;
  }

  const normalized = {
    v: 1,
    seq: payload.seq,
    state: payload.state,
    kind,
    prompt,
    selection,
    options: parsedOpts.options,
    allowFreeText,
  };
  if (title.value !== null) normalized.title = title.value;
  if (details.value !== null) normalized.details = details.value;
  if (answer !== null) normalized.answer = answer;
  return normalized;
}

export function validateAction(payload, snapshot) {
  if (!isPlainObject(payload) || !snapshot || snapshot.state !== "open") return null;
  if (payload.v !== 1) return null;
  if (payload.action === "dismiss") {
    return { action: "dismiss" };
  }
  if (payload.action !== "answer") return null;

  // Batch action
  if (Array.isArray(snapshot.questions)) {
    if (!Number.isInteger(payload.seq) || payload.seq !== snapshot.seq) return null;
    if (!isAbsent(payload.options) || !isAbsent(payload.text)) return null;
    const answers = parseBatchAnswers(payload.answers, snapshot.questions);
    if (!answers) return null;
    return { action: "answer", seq: payload.seq, answers };
  }

  // Single action
  if (!isAbsent(payload.answers)) return null;
  if (!isAbsent(payload.seq)) {
    if (!Number.isInteger(payload.seq) || payload.seq !== snapshot.seq) return null;
  }

  const validIds = new Set(snapshot.options.map((o) => o.id));
  const optIds = parseOptionIds(payload.options, validIds, snapshot.selection);
  if (!optIds.ok) return null;

  const text = parseOptionalText(payload.text, {
    maxCodePoints: MAX_SINGLE_TEXT_CODE_POINTS,
    multiline: true,
  });
  if (!text.ok) return null;
  if (text.value !== null && !snapshot.allowFreeText) return null;
  if (optIds.value.length === 0 && text.value === null) return null;

  const normalized = { action: "answer", options: optIds.value };
  if (text.value !== null) normalized.text = text.value;
  if (!isAbsent(payload.seq)) normalized.seq = payload.seq;
  return normalized;
}

function pendingActionToPayload(pending) {
  if (pending.action === "dismiss") {
    return { v: 1, action: "dismiss" };
  }
  if (Array.isArray(pending.answers)) {
    return {
      v: 1,
      action: "answer",
      seq: pending.seq,
      answers: pending.answers.map((a) => {
        const item = { id: a.id };
        if (a.options.length > 0) item.options = a.options;
        if (a.text !== undefined) item.text = a.text;
        return item;
      }),
    };
  }
  const out = { v: 1, action: "answer" };
  if (pending.options.length > 0) out.options = pending.options;
  if (pending.text !== undefined) out.text = pending.text;
  if (pending.seq !== undefined) out.seq = pending.seq;
  return out;
}

export function reduceAskUpdates(updates) {
  let snapshot = null;
  let pendingAction = null;

  if (!Array.isArray(updates)) {
    return { snapshot, pendingAction };
  }

  for (const update of updates) {
    if (!isPlainObject(update) || !isPlainObject(update.payload)) continue;
    if (snapshot !== null && TERMINAL_STATES.has(snapshot.state)) break;

    const payload = update.payload;
    if (typeof payload.action === "string") {
      if (snapshot === null || snapshot.state !== "open" || pendingAction !== null) continue;
      const action = validateAction(payload, snapshot);
      if (action !== null) pendingAction = action;
      continue;
    }

    const candidate = validateSnapshot(payload);
    if (candidate === null) continue;
    if (snapshot !== null && candidate.seq <= snapshot.seq) continue;

    snapshot = candidate;
    if (candidate.state !== "open") {
      pendingAction = null;
    } else if (pendingAction !== null) {
      pendingAction = validateAction(pendingActionToPayload(pendingAction), snapshot);
    }
  }

  return { snapshot, pendingAction };
}
