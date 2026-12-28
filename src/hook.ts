import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { codePointLength, escapeControlAndBidi } from "./ask.ts";
import type { CardResult, DaemonClient } from "./protocol.ts";

export type HookMode = "claude-permission" | "claude-pretool" | "codex-pretool";

export const VALID_HOOK_MODES = new Set<HookMode>([
  "claude-permission",
  "claude-pretool",
  "codex-pretool",
]);

export interface HookInput {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
  session_id?: unknown;
  tool_use_id?: unknown;
}

export interface HookOutcome {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

const MAX_PREAMBLE_CHARS = 3_600;

/**
 * Evaluates a Claude Code or Codex hook payload by requesting an explicit
 * `ask` v1 approval card from the owner via the local daemon.
 *
 * Fail-closed: ONLY `status === "answered" && decision === "approve"` allows
 * execution. Any malformed input, event mismatch, denial, dismissal, expiry,
 * oversized input, or daemon error blocks the tool call.
 */
export async function evaluateApprovalHook(
  mode: HookMode,
  rawInput: unknown,
  client: DaemonClient,
  opts?: { ttlSeconds?: number },
): Promise<HookOutcome> {
  const deny = (reason: string): HookOutcome => {
    if (mode === "claude-permission") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "deny", message: reason },
          },
        }),
      };
    }
    return { exitCode: 2, stderr: `${reason}\n` };
  };

  const allow = (): HookOutcome => {
    if (mode === "claude-permission") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "allow" },
          },
        }),
      };
    }
    return { exitCode: 0 };
  };

  try {
    if (rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      return deny("Invalid hook input payload (expected JSON object).");
    }

    const input = rawInput as HookInput;

    // Guard against missing or misconfigured hook mode vs event name.
    const expectedEvent = mode === "claude-permission" ? "PermissionRequest" : "PreToolUse";
    if (typeof input.hook_event_name !== "string" || input.hook_event_name !== expectedEvent) {
      return deny(
        `Hook mode "${mode}" requires hook_event_name "${expectedEvent}" (got ${JSON.stringify(input.hook_event_name)}).`,
      );
    }

    if (typeof input.tool_name !== "string" || !input.tool_name.trim()) {
      return deny("Missing or invalid tool_name in hook payload.");
    }
    if (input.tool_input === undefined) {
      return deny("Missing tool_input in hook payload.");
    }
    const toolName = input.tool_name.trim();
    const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
    const project = cwd ? basename(cwd) : undefined;

    const serializedArgs =
      typeof input.tool_input === "string"
        ? input.tool_input
        : JSON.stringify(input.tool_input, null, 2);
    const fullDetailsRaw = cwd ? `cwd: ${cwd}\n${serializedArgs}` : serializedArgs;
    const safeArgs = escapeControlAndBidi(fullDetailsRaw);

    if (codePointLength(safeArgs) > MAX_PREAMBLE_CHARS) {
      return deny(
        `Tool arguments exceed ${MAX_PREAMBLE_CHARS} characters; split into a smaller action before requesting mobile approval.`,
      );
    }

    const ttlSeconds = Math.max(30, opts?.ttlSeconds ?? 1_200);
    const sessionId = typeof input.session_id === "string" ? input.session_id : "s";
    const toolUseId = typeof input.tool_use_id === "string" ? input.tool_use_id : undefined;
    const idempotencyKey = toolUseId ? `hook:${sessionId}:${toolUseId}` : undefined;

    let detailsText = safeArgs;
    if (codePointLength(safeArgs) > 500) {
      // Deterministic ref when idempotencyKey is set so retries produce identical card details.
      const ref = idempotencyKey
        ? createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 6).toUpperCase()
        : randomUUID().slice(0, 6).toUpperCase();
      await client.call<{ messageId: number }>(
        "send",
        { text: `[Ref #${ref}] Approval details for ${toolName}:\n\n${safeArgs}` },
        { timeoutMs: 15_000 },
      );
      detailsText = `Ref #${ref}: full escaped arguments sent in the message above.`;
    }

    const res = await client.call<CardResult>(
      "approve",
      {
        title: `Approve ${toolName}`,
        origin: project,
        prompt: `Allow ${toolName}?`,
        details: detailsText,
        waitSeconds: ttlSeconds,
        ttlSeconds,
        idempotencyKey,
      },
      { timeoutMs: (ttlSeconds + 15) * 1000 },
    );

    if (res.status === "answered" && res.decision === "approve") {
      return allow();
    }
    if (res.status === "answered" && res.decision === "deny") {
      return deny("Owner denied the action on mobile.");
    }
    if (res.status === "expired") {
      return deny("Mobile approval timed out.");
    }
    if (res.status === "cancelled") {
      return deny("Mobile approval was cancelled.");
    }
    return deny("Mobile approval did not complete.");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return deny(`Mobile approval unavailable (fail-closed): ${msg}`);
  }
}
