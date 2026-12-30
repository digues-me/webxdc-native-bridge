import assert from "node:assert/strict";
import test from "node:test";
import { sealSecretValues } from "webxdc-native";
import { BridgeSecretBroker } from "../src/secret.ts";

test("BridgeSecretBroker: sealed submit, host-bound interpolation, scrubbing, and retry key rotation", () => {
  const broker = new BridgeSecretBroker();
  try {
    const created = broker.createCardRequest({
      title: "API Token",
      prompt: "Provide API token",
      allowedHosts: ["api.github.com"],
      retention: "ephemeral",
      fields: [{ id: "token", label: "Token", kind: "secret" }],
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const firstPk = created.snapshot.handoff_pk;
    broker.registerPendingCard({
      cardId: "secret-1",
      chatId: 10,
      msgId: 500,
      snapshot: created.snapshot,
      privateKey: created.privateKey,
      allowedHosts: ["api.github.com"],
      ttlMs: 3600_000,
      expiresAtMs: Date.now() + 600_000,
    });

    // Tampered submit triggers retry with rotated handoff_pk.
    const retry = broker.handleClientAction(10, 500, {
      v: 1,
      action: "submit",
      sealed: "AQ" + "A".repeat(72),
    });
    assert.equal(retry.status, "retry");
    if (retry.status !== "retry") return;
    assert.equal(retry.retrySnapshot.seq, 2);
    assert.notEqual(retry.retrySnapshot.handoff_pk, firstPk);

    // Valid submit against rotated key succeeds and returns opaque secret:// ref.
    const canary = "ghp_bridge_canary_7741";
    const sealed = sealSecretValues(retry.retrySnapshot.handoff_pk, { token: canary });
    const res = broker.handleClientAction(10, 500, { v: 1, action: "submit", sealed });
    assert.equal(res.status, "received");
    if (res.status !== "received") return;
    assert.ok(res.ref.startsWith("secret://"));
    assert.deepEqual(res.fieldIds, ["token"]);
    assert.deepEqual(res.allowedHosts, ["api.github.com"]);

    const shortId = res.ref.slice("secret://".length);
    assert.equal(
      broker.interpolateForHttp(`Bearer {{secret:${shortId}.token}}`, "https://api.github.com/user"),
      `Bearer ${canary}`,
    );
    assert.throws(
      () => broker.interpolateForHttp(`Bearer {{secret:${shortId}.token}}`, "https://evil.example/"),
      /not authorized/,
    );

    const scrubbed = broker.scrubText(`leaked=${canary} b64=${Buffer.from(canary).toString("base64")}`);
    assert.equal(scrubbed.includes(canary), false);
    assert.equal(scrubbed.includes("[REDACTED_SECRET]"), true);

    assert.deepEqual(broker.checkAvailable(res.ref, "https://api.github.com"), {
      available: true,
      fields: ["token"],
      allowedHosts: ["api.github.com"],
      hostAllowed: true,
    });
  } finally {
    broker.stop();
  }
});
