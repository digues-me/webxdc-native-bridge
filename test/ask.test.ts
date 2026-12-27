import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildOpenBatchQuestionSnapshot,
  buildOpenQuestionSnapshot,
  buildStatusUpdateEnvelope,
  escapeControlAndBidi,
  formatOriginTitle,
  reduceAskUpdates,
  sliceCodePoints,
} from "../src/ask.ts";

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "vendor",
  "ask",
  "v1",
  "fixtures",
);

describe("ask v1 conformance fixtures", () => {
  const files = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith(".json")).sort();

  it("loads all 11 official fixtures", () => {
    assert.equal(files.length, 11);
  });

  it("ships a valid webxdc-native v1 manifest using the `type` field", () => {
    const manifestPath = join(dirname(FIXTURES_DIR), "native.json");
    const raw = readFileSync(manifestPath, "utf8");
    assert.ok(Buffer.byteLength(raw, "utf8") <= 1024);
    const manifest = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.type, "ask");
    assert.equal(manifest.version, 1);
    assert.equal("profile" in manifest, false);
  });

  for (const file of files) {
    it(`passes fixture ${file}`, () => {
      const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, file), "utf8")) as {
        updates: unknown[];
        expected: { snapshot: unknown; pendingAction: unknown };
      };
      assert.deepEqual(reduceAskUpdates(fixture.updates), fixture.expected);
    });
  }
});

describe("ask hardening helpers", () => {
  it("escapes control, bidi, zero-width, and tag characters visibly for hook approvals", () => {
    const escaped = escapeControlAndBidi("echo \u202Ehello\u200B\u0007\nline2");
    assert.equal(escaped, "echo \\u202Ehello\\u200B\\u0007\nline2");
  });

  it("never splits surrogate pair emojis at summary 140 code-point boundary", () => {
    const prompt = `${"a".repeat(139)}😀tail`;
    const sliced = sliceCodePoints(prompt, 140);
    assert.equal(sliced.isWellFormed(), true);
    assert.equal(Array.from(sliced).length, 140);

    const opened = buildOpenQuestionSnapshot({
      prompt,
      options: [{ id: "ok", label: "OK" }],
    });
    assert.equal(opened.ok, true);
    const env = buildStatusUpdateEnvelope(opened.snapshot, { isOpening: true });
    assert.equal(env.summary.isWellFormed(), true);
  });

  it("formats origin-prefixed titles within 80 code points", () => {
    const t = formatOriginTitle("Approve bash", "digues");
    assert.equal(t, "[digues] Approve bash");
    const long = formatOriginTitle("A".repeat(90), "proj");
    assert.ok(long && Array.from(long).length <= 80);
  });

  it("rejects batch cards where a longer non-first option ID pushes worst-case echo past 8,192 bytes", () => {
    const oversized = buildOpenBatchQuestionSnapshot({
      title: "Boundary",
      questions: [1, 2, 3, 4].map((i) => ({
        id: `q${i}`,
        prompt: "P".repeat(480),
        details: "D".repeat(480),
        allowFreeText: true,
        options: [
          { id: "a", label: "L".repeat(55), description: "X".repeat(110) },
          { id: "x".repeat(32), label: "L".repeat(55), description: "X".repeat(110) },
          { id: "y".repeat(32), label: "L".repeat(55), description: "X".repeat(110) },
        ],
      })),
    });
    assert.equal(oversized.ok, false);
  });
});
