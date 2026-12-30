import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AskSnapshot } from "../src/ask.ts";
import { WebxdcNativeDaemon } from "../src/daemon.ts";
import type { BridgeTransport } from "../src/deltachat.ts";
import { evaluateApprovalHook } from "../src/hook.ts";
import { DaemonClient, resolveDaemonPaths } from "../src/protocol.ts";
import { CardStore } from "../src/store.ts";

class TestBridge implements BridgeTransport {
  #nextMsgId = 1;
  #onUpdate: ((msgId: number) => Promise<void>) | null = null;
  readonly cards: Array<{ cardId: string; msgId: number; snapshot: AskSnapshot }> = [];
  readonly incoming = new Map<number, Array<{ serial: number; payload: unknown }>>();
  autoDecision: "approve" | "deny" | null = null;

  async startAndSync(onCardUpdate: (msgId: number) => Promise<void>): Promise<void> {
    this.#onUpdate = onCardUpdate;
  }
  async sendText(): Promise<number> {
    return this.#nextMsgId++;
  }
  async sendAskCard(_chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.cards.push({ cardId, msgId, snapshot: openSnapshot });
    if (this.autoDecision) {
      const choice = this.autoDecision;
      setTimeout(() => {
        this.incoming.set(msgId, [{ serial: 1, payload: { v: 1, action: "answer", options: [choice] } }]);
        if (this.#onUpdate) void this.#onUpdate(msgId);
      }, 20);
    }
    return msgId;
  }
  async sendAskUpdate(): Promise<void> {}
  async sendPresenceChannelCard(): Promise<number> {
    return this.#nextMsgId++;
  }
  async sendBotAvatarPack(): Promise<number> {
    return this.#nextMsgId++;
  }
  async advertiseRealtime(): Promise<void> {}
  async sendRealtimeData(): Promise<void> {}
  async fetchWebxdcUpdates(msgId: number) {
    return this.incoming.get(msgId) ?? [];
  }
  async close(): Promise<void> {}
}

describe("Approval hooks (fail-closed) and MCP stdio server", () => {
  it("fails closed when daemon is unreachable and allows only on explicit approve", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webxdc-mcp-hook-"));
    const paths = resolveDaemonPaths(dir);
    try {
      const deadClient = new DaemonClient(paths, { autoStart: false });

      // Daemon down -> Claude PermissionRequest denies, Codex PreToolUse exits 2
      const deadClaude = await evaluateApprovalHook(
        "claude-permission",
        { tool_name: "Bash", tool_input: { command: "rm -rf /tmp/x" } },
        deadClient,
      );
      assert.equal(deadClaude.exitCode, 0);
      assert.ok(deadClaude.stdout?.includes('"behavior":"deny"'));

      const deadCodex = await evaluateApprovalHook(
        "codex-pretool",
        { tool_name: "Bash", tool_input: { command: "git push" } },
        deadClient,
      );
      assert.equal(deadCodex.exitCode, 2);

      // Invalid null payload & mismatched hook_event_name -> fail-closed
      const nullPayload = await evaluateApprovalHook("codex-pretool", null, deadClient);
      assert.equal(nullPayload.exitCode, 2);
      const wrongEvent = await evaluateApprovalHook(
        "claude-pretool",
        { hook_event_name: "PermissionRequest", tool_name: "Bash" },
        deadClient,
      );
      assert.equal(wrongEvent.exitCode, 2);

      // Start live daemon
      const store = new CardStore(paths.sqlitePath);
      store.setOwner({ accountId: 1, contactId: 10, chatId: 20, displayName: "Marc" });
      const bridge = new TestBridge();
      const daemon = new WebxdcNativeDaemon({ paths, store, transport: bridge, syncWaitMs: 0 });
      await daemon.start();

      try {
        // Missing hook_event_name or tool_input -> denied fail-closed
        const missingEvent = await evaluateApprovalHook(
          "claude-permission",
          { tool_name: "Bash", tool_input: { command: "ls" } },
          deadClient,
          { ttlSeconds: 30 },
        );
        assert.ok(missingEvent.stdout?.includes('"behavior":"deny"'));
        const missingInput = await evaluateApprovalHook(
          "codex-pretool",
          { hook_event_name: "PreToolUse", tool_name: "Bash" },
          deadClient,
          { ttlSeconds: 30 },
        );
        assert.equal(missingInput.exitCode, 2);

        // Explicit deny -> blocks
        bridge.autoDecision = "deny";
        const denied = await evaluateApprovalHook(
          "codex-pretool",
          { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force" }, cwd: "/tmp/digues" },
          deadClient,
          { ttlSeconds: 30 },
        );
        assert.equal(denied.exitCode, 2);

        // Explicit approve -> allows
        bridge.autoDecision = "approve";
        const approved = await evaluateApprovalHook(
          "claude-permission",
          { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "git push origin feat" }, cwd: "/tmp/digues" },
          deadClient,
          { ttlSeconds: 30 },
        );
        assert.equal(approved.exitCode, 0);
        assert.ok(approved.stdout?.includes('"behavior":"allow"'));
      } finally {
        await daemon.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes all 20 owner_* tools over real MCP stdio transport and answers owner_request_approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webxdc-mcp-stdio-"));
    const paths = resolveDaemonPaths(dir);
    const store = new CardStore(paths.sqlitePath);
    store.setOwner({ accountId: 1, contactId: 10, chatId: 20, displayName: "Marc" });
    const bridge = new TestBridge();
    bridge.autoDecision = "approve";
    const daemon = new WebxdcNativeDaemon({ paths, store, transport: bridge, syncWaitMs: 0 });
    await daemon.start();

    const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;
    const child = spawn(process.execPath, [cliPath, "mcp", "--data-dir", dir], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
        nl = buf.indexOf("\n");
      }
    });

    const waitForId = async (id: number): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`);
    };

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        })}\n`,
      );
      const init = await waitForId(1);
      assert.ok(init.result);

      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      const list = (await waitForId(2)) as { result: { tools: Array<{ name: string }> } };
      const names = list.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "owner_ask",
        "owner_cancel",
        "owner_config_close",
        "owner_config_get",
        "owner_config_publish",
        "owner_config_wait",
        "owner_presence",
        "owner_request_approval",
        "owner_request_secret",
        "owner_secret_available",
        "owner_secret_http_request",
        "owner_send",
        "owner_set_avatar",
        "owner_sync",
        "owner_task_get",
        "owner_task_start",
        "owner_task_tick",
        "owner_task_update",
        "owner_task_wait_stop",
        "owner_wait",
      ]);

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "owner_request_approval",
            arguments: {
              title: "Release",
              prompt: "Tag v0.1.0?",
              details: "git tag v0.1.0",
              waitSeconds: 5,
            },
          },
        })}\n`,
      );
      const callResp = (await waitForId(3)) as { result: { content: Array<{ text: string }> } };
      const parsed = JSON.parse(callResp.result.content[0]!.text) as { status: string; decision: string };
      assert.equal(parsed.status, "answered");
      assert.equal(parsed.decision, "approve");
    } finally {
      child.kill("SIGTERM");
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
