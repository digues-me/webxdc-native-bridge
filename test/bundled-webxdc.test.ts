import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sendBundledWebxdcCard, type BundledWebxdcCardRpc } from "../src/deltachat.ts";

describe("sendBundledWebxdcCard", () => {
  it("bundles the opening status update into the Webxdc draft before sending", async () => {
    const calls: string[] = [];
    let currentDraftId: number | null = null;
    let nextId = 50;

    const rpc: BundledWebxdcCardRpc = {
      async miscSetDraft(_accountId, chatId, text, file, filename, quotedMessageId, viewType) {
        calls.push(`setDraft:${chatId}:${filename ?? "clear"}:${viewType ?? "null"}`);
        assert.equal(text, null);
        assert.equal(quotedMessageId, null);
        currentDraftId = file ? ++nextId : null;
        return null;
      },
      async getDraft(_accountId, chatId) {
        calls.push(`getDraft:${chatId}`);
        return currentDraftId === null ? null : { id: currentDraftId };
      },
      async sendWebxdcStatusUpdate(_accountId, msgId, update, descr) {
        calls.push(`statusUpdate:${msgId}:${descr}:${update}`);
        return null;
      },
      async miscSendDraft(_accountId, chatId) {
        calls.push(`sendDraft:${chatId}:${currentDraftId}`);
        const sentId = currentDraftId!;
        currentDraftId = null;
        return sentId;
      },
    };

    const queues = new Map<number, Promise<void>>();
    const msgId = await sendBundledWebxdcCard(rpc, {
      accountId: 1,
      chatId: 12,
      file: "/tmp/ask-v1.ask.xdc",
      filename: "req.ask.xdc",
      serializedUpdate: '{"payload":{"seq":1}}',
      summary: "Approve?",
      draftQueues: queues,
    });

    assert.equal(msgId, 51);
    assert.deepEqual(calls, [
      "setDraft:12:req.ask.xdc:Webxdc",
      "getDraft:12",
      'statusUpdate:51:Approve?:{"payload":{"seq":1}}',
      "sendDraft:12:51",
    ]);
    assert.equal(queues.size, 0);
  });

  it("serializes concurrent card sends to the same chat and cleans up failed drafts", async () => {
    let currentDraft: number | null = null;
    let cleared = false;
    let nextId = 80;

    const rpc: BundledWebxdcCardRpc = {
      async miscSetDraft(_accountId, _chatId, _text, file) {
        if (file && currentDraft !== null) {
          throw new Error("Draft collision");
        }
        if (file === null) {
          cleared = true;
          currentDraft = null;
        } else {
          currentDraft = ++nextId;
        }
        await new Promise((r) => setTimeout(r, 10));
        return null;
      },
      async getDraft() {
        return currentDraft === null ? null : { id: currentDraft };
      },
      async sendWebxdcStatusUpdate(_accountId, msgId) {
        if (msgId === 81) throw new Error("update failed");
        return null;
      },
      async miscSendDraft() {
        const sent = currentDraft!;
        currentDraft = null;
        return sent;
      },
    };

    const queues = new Map<number, Promise<void>>();
    const [first, second] = await Promise.allSettled([
      sendBundledWebxdcCard(rpc, {
        accountId: 1,
        chatId: 3,
        file: "/tmp/a.ask.xdc",
        filename: "a.ask.xdc",
        serializedUpdate: "{}",
        summary: "A",
        draftQueues: queues,
      }),
      sendBundledWebxdcCard(rpc, {
        accountId: 1,
        chatId: 3,
        file: "/tmp/b.secret.xdc",
        filename: "b.secret.xdc",
        serializedUpdate: "{}",
        summary: "B",
        draftQueues: queues,
      }),
    ]);

    assert.equal(first.status, "rejected");
    assert.equal(cleared, true);
    assert.equal(second.status, "fulfilled");
    if (second.status === "fulfilled") assert.equal(second.value, 82);
    assert.equal(queues.size, 0);
  });
});
