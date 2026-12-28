import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { sanitizeBotConfigText } from "./bot-config.ts";

export interface AlwaysAllowEntry {
  readonly key: string;
  readonly label: string;
  readonly grantedAt: string;
}

export interface AlwaysAllowPermissionView {
  readonly id: string;
  readonly label: string;
  readonly grantedAt?: string;
}

export type RevokeResult =
  | { readonly ok: true; readonly entry: AlwaysAllowEntry }
  | { readonly ok: false; readonly reason: "not_found" | "ambiguous" };

interface StoredApprovalsFile {
  version: 1;
  alwaysAllow: AlwaysAllowEntry[];
}

export const MAX_APPROVAL_KEY_LEN = 200;
const MAX_LABEL_LEN = 120;
const MAX_PERMISSION_LABEL_LEN = 60;

export function alwaysAllowPermissionId(key: string): string {
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
  return `allow_${hash}`;
}

export function isAlwaysAllowPermissionId(id: string): boolean {
  return /^allow_[0-9a-f]{12}$/.test(id);
}

function sanitizeApprovalLabel(rawLabel: string, fallbackKey: string): string {
  const fromLabel = sanitizeBotConfigText(rawLabel, { min: 1, max: MAX_PERMISSION_LABEL_LEN });
  if (fromLabel) return fromLabel;
  const fromKey = sanitizeBotConfigText(fallbackKey, { min: 1, max: MAX_PERMISSION_LABEL_LEN });
  if (fromKey) return fromKey;
  return truncateCodePoints(fallbackKey.toWellFormed().trim() || "permission", MAX_PERMISSION_LABEL_LEN);
}

function normalizeEntry(raw: unknown): AlwaysAllowEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const key = typeof obj.key === "string" ? obj.key : "";
  const rawLabel = typeof obj.label === "string" ? obj.label : "";
  const grantedAt = typeof obj.grantedAt === "string" ? obj.grantedAt.trim() : "";
  if (!key || key.length > MAX_APPROVAL_KEY_LEN || !rawLabel.trim() || rawLabel.length > MAX_LABEL_LEN) {
    return null;
  }
  const label = sanitizeApprovalLabel(rawLabel, key);
  return {
    key,
    label,
    grantedAt: grantedAt || new Date(0).toISOString(),
  };
}

function truncateCodePoints(text: string, max: number): string {
  const cps = Array.from(text);
  if (cps.length <= max) return text;
  if (max <= 1) return cps.slice(0, max).join("");
  return `${cps.slice(0, max - 1).join("")}…`;
}

function sortEntries(entries: Iterable<AlwaysAllowEntry>): AlwaysAllowEntry[] {
  return [...entries].sort(
    (a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key),
  );
}

/**
 * Owner-controlled permanent approval store (`<dataDir>/approvals.json`).
 *
 * Security invariants:
 * - No agent MCP/CLI tool can grant entries. Entries are only added when the
 *   owner explicitly clicks "Always allow" on a native `.ask.xdc` approval card,
 *   and revoked via `bot-config` `revoke_permission` or `approvals revoke/clear`.
 * - Disk persistence runs before mutating live in-memory state so a failed write
 *   never leaves memory and disk out of sync.
 */
export class AlwaysAllowStore {
  readonly #filePath: string | undefined;
  readonly #now: () => number;
  #entries = new Map<string, AlwaysAllowEntry>();

  constructor(filePath?: string, opts?: { now?: () => number }) {
    this.#filePath = filePath;
    this.#now = opts?.now ?? (() => Date.now());
    this.#loadFromDiskSafe();
  }

  has(key: string): boolean {
    if (!key || key.length > MAX_APPROVAL_KEY_LEN) return false;
    return this.#entries.has(key);
  }

  list(): AlwaysAllowEntry[] {
    return sortEntries(this.#entries.values());
  }

  grant(key: string, label: string): AlwaysAllowEntry {
    if (!key || key.length > MAX_APPROVAL_KEY_LEN) {
      throw new Error(`Invalid approval key length (${key.length})`);
    }
    const cleanLabel = sanitizeApprovalLabel(label, key);
    const existing = this.#entries.get(key);
    if (existing && existing.label === cleanLabel) {
      return existing;
    }
    const nextEntry: AlwaysAllowEntry = existing
      ? { ...existing, label: cleanLabel }
      : {
          key,
          label: cleanLabel,
          grantedAt: new Date(this.#now()).toISOString(),
        };
    const candidate = new Map(this.#entries);
    candidate.set(key, nextEntry);
    this.#saveToDisk(candidate);
    this.#entries = candidate;
    return nextEntry;
  }

  revoke(keyOrIdOrLabel: string): RevokeResult {
    const needle = keyOrIdOrLabel.trim();
    if (!needle) return { ok: false, reason: "not_found" };

    // 1. Permission ID match (`allow_<12hex>`)
    if (isAlwaysAllowPermissionId(needle)) {
      const byId = this.revokeByPermissionId(needle);
      if (byId) return { ok: true, entry: byId };
    }

    // 2. Exact key match
    const exactKey = this.#entries.get(keyOrIdOrLabel) ?? this.#entries.get(needle);
    if (exactKey) {
      const candidate = new Map(this.#entries);
      candidate.delete(exactKey.key);
      this.#saveToDisk(candidate);
      this.#entries = candidate;
      return { ok: true, entry: exactKey };
    }

    // 3. Exact label match
    const exactLabels = [...this.#entries.values()].filter((e) => e.label === needle);
    if (exactLabels.length === 1) {
      const target = exactLabels[0]!;
      const candidate = new Map(this.#entries);
      candidate.delete(target.key);
      this.#saveToDisk(candidate);
      this.#entries = candidate;
      return { ok: true, entry: target };
    }
    if (exactLabels.length > 1) {
      return { ok: false, reason: "ambiguous" };
    }

    // 4. Case-insensitive match only when unambiguous
    const lower = needle.toLowerCase();
    const ciMatches = [...this.#entries.values()].filter(
      (e) => e.label.toLowerCase() === lower || e.key.toLowerCase() === lower,
    );
    if (ciMatches.length === 1) {
      const target = ciMatches[0]!;
      const candidate = new Map(this.#entries);
      candidate.delete(target.key);
      this.#saveToDisk(candidate);
      this.#entries = candidate;
      return { ok: true, entry: target };
    }
    if (ciMatches.length > 1) {
      return { ok: false, reason: "ambiguous" };
    }
    return { ok: false, reason: "not_found" };
  }

  revokeByPermissionId(permissionId: string): AlwaysAllowEntry | null {
    if (!isAlwaysAllowPermissionId(permissionId)) return null;
    for (const entry of this.#entries.values()) {
      if (alwaysAllowPermissionId(entry.key) === permissionId) {
        const candidate = new Map(this.#entries);
        candidate.delete(entry.key);
        this.#saveToDisk(candidate);
        this.#entries = candidate;
        return entry;
      }
    }
    return null;
  }

  clear(): number {
    const count = this.#entries.size;
    if (count === 0) return 0;
    const candidate = new Map<string, AlwaysAllowEntry>();
    this.#saveToDisk(candidate);
    this.#entries = candidate;
    return count;
  }

  toBotConfigPermissions(maxCount = 20): AlwaysAllowPermissionView[] {
    if (maxCount <= 0) return [];
    return this.list()
      .slice(0, maxCount)
      .map((entry) => ({
        id: alwaysAllowPermissionId(entry.key),
        label: truncateCodePoints(entry.label, MAX_PERMISSION_LABEL_LEN),
        ...(entry.grantedAt ? { grantedAt: entry.grantedAt } : {}),
      }));
  }

  #loadFromDiskSafe(): void {
    if (!this.#filePath || !existsSync(this.#filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.#filePath, "utf8")) as Partial<StoredApprovalsFile>;
      if (!raw || typeof raw !== "object" || !Array.isArray(raw.alwaysAllow)) return;
      const next = new Map<string, AlwaysAllowEntry>();
      for (const item of raw.alwaysAllow) {
        const entry = normalizeEntry(item);
        if (entry) next.set(entry.key, entry);
      }
      this.#entries = next;
    } catch {
      // Ignore corrupt file on startup rather than crashing the daemon.
    }
  }

  #saveToDisk(entries: ReadonlyMap<string, AlwaysAllowEntry>): void {
    if (!this.#filePath) return;
    mkdirSync(dirname(this.#filePath), { recursive: true, mode: 0o700 });
    const payload: StoredApprovalsFile = {
      version: 1,
      alwaysAllow: sortEntries(entries.values()),
    };
    const tmpPath = `${this.#filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort on platforms where chmod is unsupported.
      }
      renameSync(tmpPath, this.#filePath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }
  }
}
