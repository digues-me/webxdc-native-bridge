import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, inflateRawSync } from "node:zlib";

export const REALTIME_HEADER_BYTES = 21;
export const REALTIME_MAX_BYTES = 128_000;
export const FRAME_TYPE_CONTROL = 0x01;

export const MAX_AVATAR_JSON_BYTES = 8_192;
export const MAX_AVATAR_STATES = 8;
export const MAX_AVATAR_LOTTIE_BYTES = 256 * 1024;
export const MAX_AVATAR_VIDEO_BYTES = 1_536 * 1024;
export const MAX_AVATAR_POSTER_BYTES = 512 * 1024;
export const MAX_AVATAR_ARCHIVE_BYTES = 1024 * 1024;
export const MAX_AVATAR_VIDEO_ARCHIVE_BYTES = 8 * 1024 * 1024;
export const MAX_AVATAR_IMAGE_SIDE = 512;
export const MAX_AVATAR_STATE_FRAMES = 32;

export type PresenceKind =
  | "typing"
  | "recording_voice"
  | "recording_video"
  | "choosing_sticker"
  | "choosing_gif"
  | "uploading"
  | "uploading_photo"
  | "uploading_video"
  | "uploading_file"
  | "idle"
  | "thinking"
  | "searching"
  | "working"
  | "waiting_for_user"
  | "speaking"
  | "done"
  | "error";

export const VALID_PRESENCE_KINDS = new Set<PresenceKind>([
  "typing",
  "recording_voice",
  "recording_video",
  "choosing_sticker",
  "choosing_gif",
  "uploading",
  "uploading_photo",
  "uploading_video",
  "uploading_file",
  "idle",
  "thinking",
  "searching",
  "working",
  "waiting_for_user",
  "speaking",
  "done",
  "error",
]);

const ALLOWED_AVATAR_STATES = new Set([
  "idle",
  "thinking",
  "searching",
  "working",
  "waiting_for_user",
  "speaking",
  "done",
  "error",
]);

const BIDI_REGEX = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CTRL_REGEX = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface PresenceEvent {
  readonly v: 1;
  readonly t: "presence";
  readonly kind: PresenceKind;
  readonly label?: string;
  readonly ttlMs: number;
}

export function sanitizeSingleLine(value: string, maxCodePoints: number): string | null {
  const cleaned = value.toWellFormed().replace(CTRL_REGEX, "").replace(BIDI_REGEX, "").trim();
  const len = Array.from(cleaned).length;
  if (len < 1 || len > maxCodePoints) return null;
  return cleaned;
}

export function buildPresenceEvent(input: {
  kind: string;
  label?: string;
  ttlMs?: number;
}): { ok: true; event: PresenceEvent } | { ok: false; error: string } {
  if (typeof input.kind !== "string" || !VALID_PRESENCE_KINDS.has(input.kind as PresenceKind)) {
    return { ok: false, error: `Invalid presence kind: ${String(input.kind)}` };
  }
  let ttlMs = 6000;
  if (input.ttlMs !== undefined) {
    if (!Number.isInteger(input.ttlMs) || input.ttlMs < 1000 || input.ttlMs > 15000) {
      return { ok: false, error: "ttlMs must be an integer between 1000 and 15000" };
    }
    ttlMs = input.ttlMs;
  }

  let label: string | undefined;
  if (input.label !== undefined && input.label.trim() !== "") {
    const clean = sanitizeSingleLine(input.label, 60);
    if (!clean) {
      return { ok: false, error: "label must be 1..60 code points after sanitization" };
    }
    label = clean;
  }

  const event: PresenceEvent = {
    v: 1,
    t: "presence",
    kind: input.kind as PresenceKind,
    ...(label !== undefined ? { label } : {}),
    ttlMs,
  };
  return { ok: true, event };
}

export function encodeControlFrame(sidHex: string, seq: number, payload: unknown): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(sidHex)) {
    throw new Error("sid must be 32 lowercase hex characters");
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) {
    throw new Error("seq must be a uint32");
  }
  const body = new TextEncoder().encode(JSON.stringify(payload));
  if (REALTIME_HEADER_BYTES + body.length > REALTIME_MAX_BYTES) {
    throw new Error("realtime frame exceeds 128000 bytes");
  }
  const out = new Uint8Array(REALTIME_HEADER_BYTES + body.length);
  out[0] = FRAME_TYPE_CONTROL;
  for (let i = 0; i < 16; i += 1) {
    out[1 + i] = parseInt(sidHex.slice(i * 2, i * 2 + 2), 16);
  }
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(17, seq, false);
  out.set(body, REALTIME_HEADER_BYTES);
  return out;
}

let cachedPresenceXdc: Buffer | null = null;

export function getPresenceXdcBuffer(): Buffer {
  if (cachedPresenceXdc) return cachedPresenceXdc;
  const xdcPath = fileURLToPath(
    new URL("../vendor/presence/presence-v1.presence.xdc", import.meta.url),
  );
  cachedPresenceXdc = readFileSync(xdcPath);
  return cachedPresenceXdc;
}

interface ZipEntryInfo {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function readZipCentralDirectory(buf: Buffer): ZipEntryInfo[] | null {
  const minEocd = 22;
  if (buf.length < minEocd) return null;
  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - minEocd; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return null;

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) return null;

  const entries: ZipEntryInfo[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      return null;
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function extractZipEntry(buf: Buffer, entry: ZipEntryInfo, maxBytes: number): Buffer | null {
  if (entry.uncompressedSize > maxBytes) return null;
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(offset + 26);
  const extraLen = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) return null;
  const slice = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return entry.compressedSize === entry.uncompressedSize ? slice : null;
  }
  if (entry.compressionMethod === 8) {
    try {
      const out = inflateRawSync(slice, { maxOutputLength: maxBytes });
      return out.length === entry.uncompressedSize ? out : null;
    } catch {
      return null;
    }
  }
  return null;
}

function inspectPng(data: Buffer): { width: number; height: number; animated: boolean } | null {
  if (
    data.length < 24 ||
    data[0] !== 0x89 ||
    data[1] !== 0x50 ||
    data[2] !== 0x4e ||
    data[3] !== 0x47 ||
    data[4] !== 0x0d ||
    data[5] !== 0x0a ||
    data[6] !== 0x1a ||
    data[7] !== 0x0a ||
    data.subarray(12, 16).toString("ascii") !== "IHDR"
  ) {
    return null;
  }
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width < 1 || height < 1) return null;

  // Walk PNG chunks to detect APNG (`acTL` chunk) — spec requires static 1-frame PNG.
  let animated = false;
  let offset = 8;
  while (offset + 12 <= data.length) {
    const chunkLen = data.readUInt32BE(offset);
    const chunkType = data.subarray(offset + 4, offset + 8).toString("ascii");
    if (chunkType === "acTL") {
      animated = true;
      break;
    }
    if (chunkType === "IEND") break;
    const nextOffset = offset + 12 + chunkLen;
    if (nextOffset <= offset || nextOffset > data.length) return null;
    offset = nextOffset;
  }
  return { width, height, animated };
}

function inspectWebp(data: Buffer): { width: number; height: number; frames: number } | null {
  if (
    data.length < 20 ||
    data.subarray(0, 4).toString("ascii") !== "RIFF" ||
    data.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return null;
  }
  const chunk = data.subarray(12, 16).toString("ascii");
  if (chunk === "VP8 " && data.length >= 30) {
    if (data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) return null;
    const width = data.readUInt16LE(26) & 0x3fff;
    const height = data.readUInt16LE(28) & 0x3fff;
    return width >= 1 && height >= 1 ? { width, height, frames: 1 } : null;
  }
  if (chunk === "VP8L" && data.length >= 25) {
    if (data[20] !== 0x2f) return null;
    const bits = data.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width >= 1 && height >= 1 ? { width, height, frames: 1 } : null;
  }
  if (chunk === "VP8X" && data.length >= 30) {
    const flags = data[20]!;
    const width = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16));
    const height = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16));
    if (width < 1 || height < 1) return null;
    const isAnimated = (flags & 0x02) !== 0;
    let frames = 0;
    let offset = 12;
    while (offset + 8 <= data.length) {
      const fourcc = data.subarray(offset, offset + 4).toString("ascii");
      const size = data.readUInt32LE(offset + 4);
      if (fourcc === "ANMF") frames += 1;
      const padded = size + (size & 1);
      offset += 8 + padded;
      if (offset > data.length) break;
    }
    if (frames > 0) return { width, height, frames };
    return isAnimated ? null : { width, height, frames: 1 };
  }
  return null;
}

const EXTERNAL_URL_RE = /^(?:https?:|\/\/|javascript:|data:)/i;

function isSafeLottieJson(rawJson: string): boolean {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.layers)) {
      return false;
    }
    if (Array.isArray(parsed.assets)) {
      for (const asset of parsed.assets) {
        if (!asset || typeof asset !== "object" || Array.isArray(asset)) continue;
        const rec = asset as Record<string, unknown>;
        for (const field of ["u", "p"]) {
          const val = rec[field];
          if (typeof val === "string" && EXTERNAL_URL_RE.test(val.trim())) {
            return false;
          }
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function hasValidPosterSignature(data: Buffer, filename: string): boolean {
  if (filename.endsWith(".png")) {
    const info = inspectPng(data);
    return info !== null && !info.animated && info.width <= MAX_AVATAR_IMAGE_SIDE && info.height <= MAX_AVATAR_IMAGE_SIDE;
  }
  if (filename.endsWith(".webp")) {
    const info = inspectWebp(data);
    return (
      info !== null &&
      info.frames === 1 &&
      info.width <= MAX_AVATAR_IMAGE_SIDE &&
      info.height <= MAX_AVATAR_IMAGE_SIDE
    );
  }
  return false;
}

function hasValidVideoSignature(data: Buffer, filename: string): boolean {
  if (filename.endsWith(".mov")) {
    return data.length >= 12 && data.subarray(4, 8).toString("ascii") === "ftyp";
  }
  if (filename.endsWith(".webm")) {
    return (
      data.length >= 16 &&
      data[0] === 0x1a &&
      data[1] === 0x45 &&
      data[2] === 0xdf &&
      data[3] === 0xa3
    );
  }
  return false;
}

function isVideoFilename(name: string): boolean {
  return name.endsWith(".mov") || name.endsWith(".webm");
}

function hasValidStatePayload(data: Buffer, filename: string): boolean {
  if (filename.endsWith(".tgs")) {
    if (data.length <= 18 || data[0] !== 0x1f || data[1] !== 0x8b || data[2] !== 0x08) return false;
    try {
      const inflated = gunzipSync(data, { maxOutputLength: MAX_AVATAR_LOTTIE_BYTES * 4 });
      return isSafeLottieJson(inflated.toString("utf8"));
    } catch {
      return false;
    }
  }
  if (filename.endsWith(".json")) {
    return isSafeLottieJson(data.toString("utf8"));
  }
  if (filename.endsWith(".png")) {
    const info = inspectPng(data);
    return info !== null && !info.animated && info.width <= MAX_AVATAR_IMAGE_SIDE && info.height <= MAX_AVATAR_IMAGE_SIDE;
  }
  if (filename.endsWith(".webp")) {
    const info = inspectWebp(data);
    return (
      info !== null &&
      info.frames <= MAX_AVATAR_STATE_FRAMES &&
      info.width <= MAX_AVATAR_IMAGE_SIDE &&
      info.height <= MAX_AVATAR_IMAGE_SIDE
    );
  }
  if (filename.endsWith(".mov") || filename.endsWith(".webm")) {
    return hasValidVideoSignature(data, filename);
  }
  return false;
}

function isSafeFilename(name: unknown, extensions: string[]): name is string {
  if (typeof name !== "string" || !SAFE_FILENAME_RE.test(name)) return false;
  if (name.includes("..") || name.startsWith(".")) return false;
  return extensions.some((ext) => name.endsWith(ext));
}

export interface ValidatedBotAvatarPack {
  readonly filePath: string;
  readonly filename: string;
  readonly rev: number;
  readonly presentation: "floating" | "circle";
  readonly stateCount: number;
  readonly posterFilename: string;
  readonly posterBytes: Buffer;
  readonly flatFilename?: string;
  readonly flatBytes?: Buffer;
}

export function validateBotAvatarXdcFile(
  filePath: string,
): { ok: true; pack: ValidatedBotAvatarPack } | { ok: false; error: string } {
  if (!filePath || !existsSync(filePath)) {
    return { ok: false, error: `Avatar pack not found: ${filePath}` };
  }
  const st = statSync(filePath);
  if (!st.isFile() || st.size > MAX_AVATAR_VIDEO_ARCHIVE_BYTES) {
    return { ok: false, error: "Avatar pack must be a file <= 8 MB" };
  }
  const buf = readFileSync(filePath);
  const entries = readZipCentralDirectory(buf);
  if (!entries) return { ok: false, error: "Avatar pack is not a valid ZIP archive" };

  let totalUncompressed = 0;
  const byName = new Map<string, ZipEntryInfo>();
  for (const e of entries) {
    if (e.name.includes("..") || e.name.startsWith("/") || e.name.includes("\\")) {
      return { ok: false, error: `Unsafe zip entry path: ${e.name}` };
    }
    if (byName.has(e.name)) {
      return { ok: false, error: `Duplicate zip entry: ${e.name}` };
    }
    totalUncompressed += e.uncompressedSize;
    if (totalUncompressed > MAX_AVATAR_VIDEO_ARCHIVE_BYTES) {
      return { ok: false, error: "Avatar pack uncompressed size exceeds 8 MB" };
    }
    byName.set(e.name, e);
  }

  if (!byName.has("manifest.toml") || !byName.has("index.html")) {
    return { ok: false, error: "Avatar pack must include manifest.toml and index.html" };
  }

  const nativeEntry = byName.get("native.json");
  if (!nativeEntry || nativeEntry.uncompressedSize > 1024) {
    return { ok: false, error: "Missing or oversized native.json" };
  }
  const nativeRaw = extractZipEntry(buf, nativeEntry, 1024);
  if (!nativeRaw) return { ok: false, error: "Unable to read native.json" };
  let nativeJson: Record<string, unknown>;
  try {
    nativeJson = JSON.parse(nativeRaw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "Invalid native.json" };
  }
  if (nativeJson.schema !== 1 || nativeJson.type !== "bot-avatar" || nativeJson.version !== 1) {
    return { ok: false, error: "native.json must declare schema 1, type 'bot-avatar', version 1" };
  }

  const avatarEntry = byName.get("avatar.json");
  if (!avatarEntry || avatarEntry.uncompressedSize > MAX_AVATAR_JSON_BYTES) {
    return { ok: false, error: "Missing or oversized avatar.json" };
  }
  const avatarRaw = extractZipEntry(buf, avatarEntry, MAX_AVATAR_JSON_BYTES);
  if (!avatarRaw) return { ok: false, error: "Unable to read avatar.json" };
  let avatarJson: Record<string, unknown>;
  try {
    avatarJson = JSON.parse(avatarRaw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "Invalid avatar.json" };
  }

  if (avatarJson.v !== 1 || typeof avatarJson.rev !== "number" || !Number.isInteger(avatarJson.rev) || avatarJson.rev < 1) {
    return { ok: false, error: "avatar.json requires v: 1 and integer rev >= 1" };
  }
  let presentation: "floating" | "circle" = "circle";
  if (avatarJson.presentation !== undefined) {
    if (avatarJson.presentation !== "floating" && avatarJson.presentation !== "circle") {
      return { ok: false, error: "avatar.json presentation must be 'floating' or 'circle'" };
    }
    presentation = avatarJson.presentation;
  }
  if (!isSafeFilename(avatarJson.poster, [".png", ".webp"])) {
    return { ok: false, error: "avatar.json poster must be a .png or .webp filename" };
  }
  const posterEntry = byName.get(avatarJson.poster);
  if (!posterEntry || posterEntry.uncompressedSize <= 0 || posterEntry.uncompressedSize > MAX_AVATAR_POSTER_BYTES) {
    return { ok: false, error: "Missing or oversized poster in avatar pack" };
  }
  const posterData = extractZipEntry(buf, posterEntry, MAX_AVATAR_POSTER_BYTES);
  if (!posterData || !hasValidPosterSignature(posterData, avatarJson.poster)) {
    return { ok: false, error: "Invalid poster image bytes in avatar pack" };
  }

  let flatFilename: string | undefined;
  let flatBytes: Buffer | undefined;
  if (avatarJson.flat !== undefined) {
    if (!isSafeFilename(avatarJson.flat, [".png", ".webp"])) {
      return { ok: false, error: "avatar.json flat must be a .png or .webp filename" };
    }
    const flatEntry = byName.get(avatarJson.flat);
    if (!flatEntry || flatEntry.uncompressedSize <= 0 || flatEntry.uncompressedSize > MAX_AVATAR_POSTER_BYTES) {
      return { ok: false, error: "Missing or oversized flat image in avatar pack" };
    }
    const flatData = extractZipEntry(buf, flatEntry, MAX_AVATAR_POSTER_BYTES);
    if (!flatData || !hasValidPosterSignature(flatData, avatarJson.flat)) {
      return { ok: false, error: "Invalid flat image bytes in avatar pack" };
    }
    flatFilename = avatarJson.flat;
    flatBytes = flatData;
  }

  const states = avatarJson.states;
  if (!states || typeof states !== "object" || Array.isArray(states)) {
    return { ok: false, error: "avatar.json requires a states object" };
  }
  const stateEntries = Object.entries(states as Record<string, unknown>);
  if (stateEntries.length < 1 || stateEntries.length > MAX_AVATAR_STATES) {
    return { ok: false, error: "avatar.json states must have 1..8 entries" };
  }
  const stateExts = [".tgs", ".json", ".webp", ".png", ".mov", ".webm"];
  let hasVideo = false;
  for (const [key, val] of stateEntries) {
    if (!ALLOWED_AVATAR_STATES.has(key)) {
      return { ok: false, error: `Unsupported avatar state: ${key}` };
    }
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      return { ok: false, error: `Invalid state entry for ${key}` };
    }
    const rec = val as Record<string, unknown>;
    if (!isSafeFilename(rec.file, stateExts) || typeof rec.loop !== "boolean") {
      return { ok: false, error: `Invalid file or loop for state ${key}` };
    }
    const filesToCheck: string[] = [rec.file];
    if (rec.fallback !== undefined) {
      if (!isSafeFilename(rec.fallback, stateExts)) {
        return { ok: false, error: `Invalid fallback for state ${key}` };
      }
      filesToCheck.push(rec.fallback);
    }
    for (const f of filesToCheck) {
      const video = isVideoFilename(f);
      if (video) hasVideo = true;
      const maxFileBytes = video ? MAX_AVATAR_VIDEO_BYTES : MAX_AVATAR_LOTTIE_BYTES;
      const stateFile = byName.get(f);
      if (!stateFile || stateFile.uncompressedSize <= 0 || stateFile.uncompressedSize > maxFileBytes) {
        return { ok: false, error: `Missing or oversized state file ${f}` };
      }
      const stateData = extractZipEntry(buf, stateFile, maxFileBytes);
      if (!stateData || !hasValidStatePayload(stateData, f)) {
        return { ok: false, error: `Invalid state file contents: ${f}` };
      }
    }
  }

  const archiveCap = hasVideo ? MAX_AVATAR_VIDEO_ARCHIVE_BYTES : MAX_AVATAR_ARCHIVE_BYTES;
  if (st.size > archiveCap || totalUncompressed > archiveCap) {
    return { ok: false, error: `Avatar pack exceeds ${hasVideo ? "8 MB" : "1 MB"} limit` };
  }

  const base = basename(filePath);
  const filename = base.endsWith(".avatar.xdc") ? base : `${base.replace(/\.xdc$/i, "")}.avatar.xdc`;
  return {
    ok: true,
    pack: {
      filePath,
      filename,
      rev: avatarJson.rev,
      presentation,
      stateCount: stateEntries.length,
      posterFilename: avatarJson.poster,
      posterBytes: posterData,
      ...(flatFilename && flatBytes ? { flatFilename, flatBytes } : {}),
    },
  };
}
