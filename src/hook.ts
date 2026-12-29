import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { MAX_APPROVAL_KEY_LEN } from "./approvals.ts";
import { codePointLength, escapeControlAndBidi, formatApprovalDetails } from "./ask.ts";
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
const SHELL_META_RE = /[|;&`$<>()\n\r'"\\{}*?~!#=\[\]]/;
const SUBCOMMAND_BINS = new Set(["git", "npm", "npx", "pnpm", "yarn", "cargo", "docker", "kubectl", "gh", "brew"]);
const DENIED_ALWAYS_ALLOW_BINS = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "eval",
  "exec",
  "sudo",
  "su",
  "doas",
  "env",
  "xargs",
  "ssh",
  "scp",
  "rsync",
  "find",
  "nohup",
  "timeout",
  "nice",
  "time",
  "command",
  "builtin",
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "perl",
  "ruby",
  "php",
  "lua",
  "awk",
  "sed",
  "rm",
  "rmdir",
  "chmod",
  "chown",
  "dd",
  "mkfs",
  "kill",
  "killall",
  "pkill",
  "curl",
  "wget",
  "nc",
  "netcat",
  "open",
  "osascript",
]);
const DENIED_SUBCOMMANDS = new Set([
  "npm run",
  "npm exec",
  "npm x",
  "pnpm exec",
  "pnpm dlx",
  "yarn dlx",
  "docker run",
  "docker exec",
  "kubectl exec",
  "kubectl apply",
  "kubectl delete",
  "gh api",
  "git push",
  "git reset",
  "git clean",
  "git checkout",
  "git rebase",
  "git config",
  "git filter-branch",
]);

function cwdScopeId(cwd?: string): { hash: string; project: string } | null {
  if (!cwd) return null;
  const trimmed = cwd.trim();
  if (!trimmed) return null;
  const hash = createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 10);
  return { hash, project: basename(trimmed) };
}

export function deriveHookApprovalScope(
  toolName: string,
  toolInput: unknown,
  cwd?: string,
): { key: string; label: string } | null {
  const cwdScope = cwdScopeId(cwd);
  if (toolName === "Bash") {
    const rawCmd =
      toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)
        ? (toolInput as Record<string, unknown>).command
        : typeof toolInput === "string"
          ? toolInput
          : undefined;
    if (typeof rawCmd !== "string") return null;
    const trimmed = rawCmd.trim();
    if (!trimmed || SHELL_META_RE.test(trimmed)) return null;
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    const head = tokens[0]!;
    // Refuse path-qualified commands (`./git`, `/tmp/x/git`) so local shadow binaries can never inherit a grant.
    if (head.includes("/") || head.includes("\\") || !/^[A-Za-z0-9._-]+$/.test(head)) return null;
    const lowerHead = head.toLowerCase();
    if (DENIED_ALWAYS_ALLOW_BINS.has(lowerHead)) return null;

    let scopeCmd = head;
    if (SUBCOMMAND_BINS.has(lowerHead)) {
      const second = tokens[1];
      // Refuse flags before subcommand (`git -C dir status`, `git -c alias.x=!cmd`) or bare invocation.
      if (!second || second.startsWith("-") || !/^[A-Za-z0-9._-]+$/.test(second)) return null;
      scopeCmd = `${head} ${second}`;
      if (DENIED_SUBCOMMANDS.has(`${lowerHead} ${second.toLowerCase()}`)) return null;
    }

    const key = cwdScope ? `hook:Bash:${cwdScope.hash}:${scopeCmd}` : `hook:Bash:global:${scopeCmd}`;
    if (key.length > MAX_APPROVAL_KEY_LEN) return null;
    const label = cwdScope ? `Bash: ${scopeCmd} (${cwdScope.project})` : `Bash: ${scopeCmd}`;
    return { key, label };
  }

  const key = cwdScope ? `hook:${toolName}:${cwdScope.hash}` : `hook:${toolName}`;
  if (key.length > MAX_APPROVAL_KEY_LEN) return null;
  const label = cwdScope ? `${toolName} (${cwdScope.project})` : toolName;
  return { key, label };
}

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

    const fullDetailsRaw = formatApprovalDetails(input.tool_input, cwd);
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
    if (codePointLength(safeArgs) > 4000 || Buffer.byteLength(safeArgs, "utf8") > 6500) {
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
      "hook_approve",
      {
        toolName,
        toolInput: input.tool_input,
        cwd,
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

    if (res.status === "answered" && (res.decision === "approve" || res.decision === "approve_always")) {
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
