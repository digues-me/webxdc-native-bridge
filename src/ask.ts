export {
  MAX_BATCH_TEXT_CODE_POINTS,
  MAX_DETAILS_CODE_POINTS,
  buildTerminalSnapshot,
  codePointLength,
  escapeControlAndBidi,
  parseIncomingAction,
  reduceAskUpdates,
  sanitizeText,
  sliceCodePoints,
  snapshotToWirePayload,
  utf8ByteLength,
  validateAction,
  validateSnapshot,
  type ApprovalCardInput,
  type AskAction,
  type AskBatchAnswer,
  type AskBatchQuestion,
  type AskKind,
  type AskOptionInput,
  type AskOptionStyle,
  type AskSelection,
  type AskSnapshot,
  type BatchQuestionCardInput,
  type BatchQuestionItemInput,
  type QuestionCardInput,
  type TerminalOutcome,
} from "chat-primitives/primitives";

export {
  MAX_UPDATE_BYTES,
  buildOpenApprovalSnapshot,
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildStatusUpdateEnvelope,
  getAskXdcBuffer,
  type StatusUpdateEnvelope,
} from "chat-primitives/webxdc";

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
