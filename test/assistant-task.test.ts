import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { AskSnapshot } from "../src/ask.ts";
import {
  applyAssistantTaskTick,
  buildAssistantTaskEnvelope,
  buildAssistantTaskSnapshot,
  buildAssistantTaskTick,
  getAssistantTaskXdcBuffer,
  parseAssistantTaskSnapshot,
  parseAssistantTaskTick,
  parseIncomingAssistantTaskStopAction,
  reduceAssistantTaskUpdates,
  type AssistantTaskSnapshot,
} from "../src/assistant-task.ts";
import { WebxdcNativeDaemon } from "../src/daemon.ts";
import type { BridgeTransport } from "../src/deltachat.ts";
import { FRAME_TYPE_CONTROL, REALTIME_HEADER_BYTES } from "../src/presence.ts";
import {
  DaemonClient,
  resolveDaemonPaths,
  type StatusResult,
  type TaskResult,
  type TaskTickResult,
  type TaskWaitStopResult,
} from "../src/protocol.ts";
import { CardStore } from "../src/store.ts";

class TaskFakeBridge implements BridgeTransport {
  #nextMsgId: number;
  #onUpdate: ((msgId: number) => Promise<void>) | null = null;
  #onRealtimeAd: ((msgId: number) => void) | null = null;
  readonly taskCards: Array<{ chatId: number; taskId: string; msgId: number; snapshot: AssistantTaskSnapshot }> = [];
  readonly taskUpdates: Array<{
    msgId: number;
    snapshot: AssistantTaskSnapshot;
    notify?: boolean;
  }> = [];
  readonly advertised: number[] = [];
  readonly realtimeFrames: Array<{ msgId: number; data: Uint8Array }> = [];
  readonly incomingByMsg = new Map<number, Array<{ serial: number; payload: unknown }>>();

  constructor(startMsgId = 200) {
    this.#nextMsgId = startMsgId;
  }

  async startAndSync(
    onCardUpdate: (msgId: number) => Promise<void>,
    _syncWaitMs: number,
    onRealtimeAdvertisement?: (msgId: number) => void,
  ): Promise<void> {
    this.#onUpdate = onCardUpdate;
    this.#onRealtimeAd = onRealtimeAdvertisement ?? null;
  }

  async sendText(): Promise<number> {
    return this.#nextMsgId++;
  }

  async sendAskCard(_chatId: number, _cardId: string, _openSnapshot: AskSnapshot): Promise<number> {
    return this.#nextMsgId++;
  }

  async sendAskUpdate(): Promise<void> {}

  async sendAssistantTaskCard(
    chatId: number,
    taskId: string,
    openSnapshot: AssistantTaskSnapshot,
  ): Promise<number> {
    const msgId = this.#nextMsgId++;
    this.taskCards.push({ chatId, taskId, msgId, snapshot: openSnapshot });
    this.taskUpdates.push({ msgId, snapshot: openSnapshot, notify: true });
    return msgId;
  }

  async sendAssistantTaskUpdate(
    _chatId: number,
    msgId: number,
    snapshot: AssistantTaskSnapshot,
    opts?: { notify?: boolean },
  ): Promise<void> {
    this.taskUpdates.push({ msgId, snapshot, notify: opts?.notify });
  }

  async sendPresenceChannelCard(): Promise<number> {
    return this.#nextMsgId++;
  }

  async sendBotAvatarPack(): Promise<number> {
    return this.#nextMsgId++;
  }

  async advertiseRealtime(msgId: number): Promise<void> {
    this.advertised.push(msgId);
  }

  async sendRealtimeData(msgId: number, data: Uint8Array): Promise<void> {
    this.realtimeFrames.push({ msgId, data });
  }

  async fetchWebxdcUpdates(msgId: number, lastKnownSerial = 0) {
    return (this.incomingByMsg.get(msgId) ?? []).filter((u) => u.serial > lastKnownSerial);
  }

  async pushIncomingUpdate(msgId: number, payload: unknown): Promise<void> {
    const list = this.incomingByMsg.get(msgId) ?? [];
    list.push({ serial: list.length + 1, payload });
    this.incomingByMsg.set(msgId, list);
    if (this.#onUpdate) await this.#onUpdate(msgId);
  }

  triggerRealtimeAd(msgId: number): void {
    this.#onRealtimeAd?.(msgId);
  }

  async close(): Promise<void> {}
}

describe("assistant-task v1 conformance fixtures and helpers", () => {
  it("passes all vendored webxdc-native assistant-task v1 fixtures and matches vendored reduce.js", async () => {
    const fixturesDir = fileURLToPath(
      new URL("../vendor/assistant-task/v1/fixtures", import.meta.url),
    );
    const vendorReduce = (await import("../vendor/assistant-task/reduce.js")) as {
      reduceAssistantTaskUpdates: (updates: unknown[]) => unknown;
      applyAssistantTaskTick: (state: unknown, tick: unknown) => unknown;
    };
    const files = readdirSync(fixturesDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    assert.ok(files.length >= 3);

    for (const file of files) {
      const fixture = JSON.parse(readFileSync(join(fixturesDir, file), "utf8")) as {
        name: string;
        updates: Array<{ payload: unknown }>;
        ticks?: unknown[];
        expected: { snapshot: unknown; stopRequested: boolean };
      };
      let tsState = reduceAssistantTaskUpdates(fixture.updates);
      let jsState = vendorReduce.reduceAssistantTaskUpdates(fixture.updates);
      for (const tick of fixture.ticks ?? []) {
        tsState = applyAssistantTaskTick(tsState, tick);
        jsState = vendorReduce.applyAssistantTaskTick(jsState, tick);
      }
      assert.deepEqual(tsState, fixture.expected, `TS reducer failed: ${file} (${fixture.name})`);
      assert.deepEqual(jsState, fixture.expected, `Vendor reducer failed: ${file} (${fixture.name})`);
    }
  });

  it("loads vendored assistant-task-v1.task.xdc zip and validates snapshots, ticks, and stop actions", () => {
    const xdc = getAssistantTaskXdcBuffer();
    assert.ok(xdc.length > 100);
    assert.equal(xdc.readUInt32LE(0), 0x04034b50);

    const built = buildAssistantTaskSnapshot(1, {
      title: "  Build\u202E release  ",
      state: "running",
      statusLine: "Compiling\nmodules",
      phrases: ["Compiling modules", "Linking binaries"],
      progress: 0.25,
      canStop: true,
      steps: [
        { id: "s1", label: "Compile", state: "running" },
        { id: "s2", label: "Test", state: "pending" },
      ],
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    assert.equal(built.snapshot.title, "Build release");
    assert.equal(built.snapshot.statusLine, "Compiling modules");
    assert.equal(built.snapshot.canStop, true);

    const env1 = buildAssistantTaskEnvelope(built.snapshot);
    assert.equal(env1.document, "Build release");
    assert.equal(env1.summary, "Build release: Compiling modules");
    assert.deepEqual(env1.notify, { "*": "Build release: Compiling modules" });

    const envSilent = buildAssistantTaskEnvelope({ ...built.snapshot, seq: 2 });
    assert.equal(envSilent.notify, undefined);

    // Stop action only valid while active and canStop == true
    assert.deepEqual(parseIncomingAssistantTaskStopAction({ v: 1, action: "stop" }, built.snapshot), {
      v: 1,
      action: "stop",
    });
    assert.equal(
      parseIncomingAssistantTaskStopAction({ v: 1, action: "stop" }, { ...built.snapshot, canStop: false }),
      null,
    );
    assert.equal(
      parseIncomingAssistantTaskStopAction({ v: 1, action: "stop" }, { ...built.snapshot, state: "done" }),
      null,
    );

    // Invalid snapshots rejected
    assert.equal(parseAssistantTaskSnapshot({ v: 2, seq: 1, state: "running", title: "Bad" }), null);
    assert.equal(parseAssistantTaskSnapshot({ v: 1, seq: 0, state: "running", title: "Bad" }), null);
    assert.equal(
      parseAssistantTaskSnapshot({ v: 1, seq: 1, state: "running", title: "x".repeat(81) }),
      null,
    );
    assert.equal(
      parseAssistantTaskSnapshot({ v: 1, seq: 1, state: "running", title: "Bad", progress: 1.5 }),
      null,
    );
    assert.equal(
      parseAssistantTaskSnapshot({
        v: 1,
        seq: 1,
        state: "running",
        title: "Dup steps",
        steps: [
          { id: "s1", label: "One", state: "done" },
          { id: "s1", label: "Two", state: "pending" },
        ],
      }),
      null,
    );

    // Tick validation
    const tickBuilt = buildAssistantTaskTick({ seq: 1, progress: 0.5, statusLine: "Halfway" });
    assert.equal(tickBuilt.ok, true);
    assert.equal(parseAssistantTaskTick({ v: 1, t: "task_tick", seq: 1 }), null);
    assert.equal(parseAssistantTaskTick({ v: 1, t: "task_tick", seq: 1, progress: -0.1 }), null);
  });
});

describe("WebxdcNativeDaemon assistant-task v1 lifecycle", () => {
  it("creates, ticks over realtime, handles user stop action, transitions to terminal, and recovers offline stops on restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webxdc-assistant-task-"));
    const paths = resolveDaemonPaths(dir);
    try {
      const store = new CardStore(paths.sqlitePath);
      store.setOwner({ accountId: 1, contactId: 10, chatId: 20, displayName: "Marc" });
      const bridge = new TaskFakeBridge();
      const daemon = new WebxdcNativeDaemon({
        paths,
        store,
        transport: bridge,
        syncWaitMs: 0,
        sweepIntervalMs: 60_000,
      });
      await daemon.start();

      try {
        const client = new DaemonClient(paths, { autoStart: false });

        // 1. Start task card
        const started = await client.call<TaskResult>("task_start", {
          title: "Review webclient login",
          statusLine: "Checking network logs",
          canStop: true,
          steps: [
            { id: "s1", label: "Inspect logs", state: "running" },
            { id: "s2", label: "Run tests", state: "pending" },
          ],
        });
        assert.equal(started.snapshot.seq, 1);
        assert.equal(started.snapshot.state, "running");
        assert.equal(started.snapshot.canStop, true);
        assert.equal(started.stopRequested, false);
        assert.equal(bridge.taskCards.length, 1);
        assert.equal(bridge.taskUpdates[0]?.notify, true);

        const status = await client.call<StatusResult>("status", {});
        assert.equal(status.activeTasks, 1);

        // 2. Emit ephemeral task_tick over webxdc_realtime
        const tickRes = await client.call<TaskTickResult>("task_tick", {
          taskId: started.taskId,
          statusLine: "Tracing session cookies",
          progress: 0.5,
        });
        assert.equal(tickRes.sent, true);
        assert.equal(tickRes.tick.seq, 1);
        assert.equal(bridge.advertised.includes(started.msgId), true);
        assert.equal(bridge.realtimeFrames.length, 1);
        const frame = bridge.realtimeFrames[0]!.data;
        assert.equal(frame[0], FRAME_TYPE_CONTROL);
        const decodedTick = JSON.parse(
          Buffer.from(frame.subarray(REALTIME_HEADER_BYTES)).toString("utf8"),
        ) as { v: number; t: string; seq: number; statusLine: string; progress: number };
        assert.deepEqual(decodedTick, {
          v: 1,
          t: "task_tick",
          seq: 1,
          statusLine: "Tracing session cookies",
          progress: 0.5,
        });

        // Realtime advertisement re-sends latest tick frame
        bridge.triggerRealtimeAd(started.msgId);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(bridge.realtimeFrames.length, 2);

        // 3. Persistent checkpoint update increments seq and preserves unspecified fields
        const updated = await client.call<TaskResult>("task_update", {
          taskId: started.taskId,
          statusLine: "Running tests",
          steps: [
            { id: "s1", label: "Inspect logs", state: "done" },
            { id: "s2", label: "Run tests", state: "running" },
          ],
        });
        assert.equal(updated.snapshot.seq, 2);
        assert.equal(updated.snapshot.title, "Review webclient login");
        assert.equal(updated.snapshot.canStop, true);
        assert.equal(bridge.taskUpdates[1]?.notify, false);

        // 4. Wait for stop action concurrently, then push incoming user stop
        const waitPromise = client.call<TaskWaitStopResult>("task_wait_stop", {
          taskId: started.taskId,
          waitSeconds: 5,
        });
        await new Promise((r) => setTimeout(r, 25));
        await bridge.pushIncomingUpdate(started.msgId, { v: 1, action: "stop" });

        const waitRes = await waitPromise;
        assert.equal(waitRes.status, "stop_requested");
        assert.equal(waitRes.stopRequested, true);
        assert.ok(waitRes.stopRequestedAt);

        const fetched = await client.call<TaskResult>("task_get", { taskId: started.taskId });
        assert.equal(fetched.stopRequested, true);

        // 5. Echo terminal stopped state -> clears stopRequested and rejects further updates/ticks
        const stopped = await client.call<TaskResult>("task_update", {
          taskId: started.taskId,
          state: "stopped",
          statusLine: "Stopped by user",
          resultSummary: "Cancelled during test run",
        });
        assert.equal(stopped.snapshot.seq, 3);
        assert.equal(stopped.snapshot.state, "stopped");
        assert.equal(stopped.snapshot.canStop, false);
        assert.equal(stopped.stopRequested, false);

        await assert.rejects(
          client.call("task_update", { taskId: started.taskId, state: "running" }),
          /already in terminal state/,
        );
        await assert.rejects(
          client.call("task_tick", { taskId: started.taskId, statusLine: "Nope" }),
          /already in terminal state/,
        );

        const waitAfterTerminal = await client.call<TaskWaitStopResult>("task_wait_stop", {
          taskId: started.taskId,
          waitSeconds: 0,
        });
        assert.equal(waitAfterTerminal.status, "terminal");
        assert.equal(waitAfterTerminal.state, "stopped");

        // 6. Task with canStop: false ignores incoming stop action
        const nonStoppable = await client.call<TaskResult>("task_start", {
          title: "Critical migration",
          canStop: false,
        });
        await bridge.pushIncomingUpdate(nonStoppable.msgId, { v: 1, action: "stop" });
        const checkedNonStoppable = await client.call<TaskResult>("task_get", {
          taskId: nonStoppable.taskId,
        });
        assert.equal(checkedNonStoppable.stopRequested, false);

        // 7. Start another stoppable task, close daemon, queue offline stop, restart daemon -> recovered!
        const offlineTask = await client.call<TaskResult>("task_start", {
          title: "Offline job",
          canStop: true,
        });
        await daemon.close();

        // Simulate offline stop delivered while daemon was down
        bridge.incomingByMsg.set(offlineTask.msgId, [{ serial: 1, payload: { v: 1, action: "stop" } }]);
        const store2 = new CardStore(paths.sqlitePath);
        const daemon2 = new WebxdcNativeDaemon({
          paths,
          store: store2,
          transport: bridge,
          syncWaitMs: 0,
          sweepIntervalMs: 60_000,
        });
        await daemon2.start();
        try {
          const client2 = new DaemonClient(paths, { autoStart: false });
          const recovered = await client2.call<TaskResult>("task_get", {
            taskId: offlineTask.taskId,
          });
          assert.equal(recovered.stopRequested, true);
        } finally {
          await daemon2.close();
        }
      } finally {
        await daemon.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
