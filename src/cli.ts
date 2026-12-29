import { readFileSync } from "node:fs";
import { WebxdcNativeDaemon } from "./daemon.ts";
import { DeltaChatBridge } from "./deltachat.ts";
import { evaluateApprovalHook, VALID_HOOK_MODES, type HookMode } from "./hook.ts";
import { startMcpStdioServer } from "./mcp.ts";
import { DaemonClient, resolveDaemonPaths, type CardResult, type StatusResult } from "./protocol.ts";
import { CardStore } from "./store.ts";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function readStdinText(): string {
  return readFileSync(0, "utf8");
}

function printHelp(): void {
  console.log(`webxdc-native-bridge: local bridge between your AI agents and Delta Chat

Usage:
  webxdc-native-bridge setup [--account-uri <dcaccount:...>] [--bot-name <name>] [--data-dir <dir>]
  webxdc-native-bridge serve [--data-dir <dir>]
  webxdc-native-bridge stop [--data-dir <dir>]
  webxdc-native-bridge status [--data-dir <dir>]
  webxdc-native-bridge send --text <msg> [--data-dir <dir>]
  webxdc-native-bridge ask --json <json> [--wait <seconds>] [--ttl <seconds>] [--key <idempotencyKey>] [--origin <name>] [--no-wait] [--data-dir <dir>]
  webxdc-native-bridge approve --title <t> --prompt <p> [--details <d>] [--wait <seconds>] [--ttl <seconds>] [--key <idempotencyKey>] [--origin <name>] [--no-wait] [--data-dir <dir>]
  webxdc-native-bridge wait --card <cardId> [--wait <seconds>] [--data-dir <dir>]
  webxdc-native-bridge cancel --card <cardId> [--data-dir <dir>]
  webxdc-native-bridge presence --kind <kind> [--label <text>] [--ttl-ms <ms>] [--data-dir <dir>]
  webxdc-native-bridge avatar --file <path.avatar.xdc> [--data-dir <dir>]
  webxdc-native-bridge config publish --json <json> [--new-card] [--replace-all] [--data-dir <dir>]
  webxdc-native-bridge config get [--data-dir <dir>]
  webxdc-native-bridge config wait [--wait <seconds>] [--data-dir <dir>]
  webxdc-native-bridge config close [--data-dir <dir>]
  webxdc-native-bridge task start --json <json> [--data-dir <dir>]
  webxdc-native-bridge task update --task <taskId> --json <json> [--data-dir <dir>]
  webxdc-native-bridge task tick --task <taskId> [--status <text>] [--progress <0..1>] [--json <json>] [--data-dir <dir>]
  webxdc-native-bridge task get --task <taskId> [--data-dir <dir>]
  webxdc-native-bridge task wait-stop --task <taskId> [--wait <seconds>] [--no-wait] [--data-dir <dir>]
  webxdc-native-bridge task done|fail|stop --task <taskId> [--status <text>] [--result <summary>] [--notify] [--data-dir <dir>]
  webxdc-native-bridge approvals list [--data-dir <dir>]
  webxdc-native-bridge approvals revoke --target <id|key|label> [--data-dir <dir>]
  webxdc-native-bridge approvals clear [--data-dir <dir>]
  webxdc-native-bridge sync [--data-dir <dir>]
  webxdc-native-bridge hook --mode <claude-permission|claude-pretool|codex-pretool> [--ttl <seconds>] [--data-dir <dir>]
  webxdc-native-bridge mcp [--data-dir <dir>]`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  const dataDir = parseFlag(args, "--data-dir");
  const paths = resolveDaemonPaths(dataDir);

  if (cmd === "setup") {
    const accountUri =
      parseFlag(args, "--account-uri") ??
      process.env.DC_ACCOUNT_URI ??
      "dcaccount:https://nine.testrun.org/new";
    const botName = parseFlag(args, "--bot-name") ?? process.env.DC_BOT_NAME ?? "Agent Bridge";
    const store = new CardStore(paths.sqlitePath);
    try {
      const owner = await DeltaChatBridge.pairOwner({
        accountsDir: paths.accountsDir,
        tempDir: paths.tempDir,
        accountUri,
        botName,
        onInvite: (diguesUrl, deltaChatUrl) => {
          console.log("Scan or open this invite link in Digues / Delta Chat to pair as the sole owner:");
          console.log(`  Digues:     ${diguesUrl}`);
          console.log(`  Delta Chat: ${deltaChatUrl}`);
          console.log("Waiting for SecureJoin handshake...");
        },
      });
      store.setOwner(owner);
      console.log(`Paired owner: ${owner.displayName} (contactId=${owner.contactId}, chatId=${owner.chatId})`);
    } finally {
      store.close();
    }
    return;
  }

  if (cmd === "serve") {
    const store = new CardStore(paths.sqlitePath);
    const owner = store.getOwner();
    if (!owner) {
      store.close();
      throw new Error("No owner paired yet. Run `webxdc-native-bridge setup` first.");
    }
    const transport = await DeltaChatBridge.openExisting(
      paths.accountsDir,
      paths.tempDir,
      owner.accountId,
    );
    const daemon = new WebxdcNativeDaemon({ paths, store, transport });
    await daemon.start();

    const shutdown = async () => {
      await daemon.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  if (cmd === "mcp") {
    const client = new DaemonClient(paths, { autoStart: true });
    await startMcpStdioServer(client);
    return;
  }

  if (cmd === "hook") {
    const rawMode = parseFlag(args, "--mode");
    if (!rawMode || !VALID_HOOK_MODES.has(rawMode as HookMode)) {
      process.stderr.write(
        `Missing or invalid --mode (expected: claude-permission | claude-pretool | codex-pretool)\n`,
      );
      process.exit(2);
    }
    const mode = rawMode as HookMode;
    const ttlSeconds = Number(parseFlag(args, "--ttl") ?? "1200");
    let parsed: unknown = null;
    try {
      const raw = readStdinText().trim();
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    const client = new DaemonClient(paths, { autoStart: true });
    const outcome = await evaluateApprovalHook(mode, parsed, client, { ttlSeconds });
    if (outcome.stdout) process.stdout.write(outcome.stdout);
    if (outcome.stderr) process.stderr.write(outcome.stderr);
    process.exit(outcome.exitCode);
  }

  const client = new DaemonClient(paths, { autoStart: cmd !== "status" && cmd !== "stop" });

  if (cmd === "stop") {
    try {
      await client.call("shutdown", {}, { timeoutMs: 3_000 });
      console.log(JSON.stringify({ stopped: true }));
    } catch {
      console.log(JSON.stringify({ stopped: false, reason: "not running" }));
    }
    return;
  }

  if (cmd === "status") {
    try {
      const res = await client.call<StatusResult>("status", {}, { timeoutMs: 2_000 });
      console.log(JSON.stringify(res, null, 2));
    } catch {
      console.log(JSON.stringify({ running: false, socketPath: paths.socketPath }, null, 2));
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "send") {
    const text = parseFlag(args, "--text") ?? readStdinText().trim();
    const res = await client.call("send", { text }, { timeoutMs: 15_000 });
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "ask") {
    const rawJson = parseFlag(args, "--json") ?? readStdinText().trim();
    const payload = JSON.parse(rawJson) as Record<string, unknown>;
    const waitFlag = parseFlag(args, "--wait");
    const waitSeconds = hasFlag(args, "--no-wait")
      ? 0
      : waitFlag !== undefined
        ? Number(waitFlag)
        : Number(payload.waitSeconds ?? 1_200);
    const ttlSeconds = Number(parseFlag(args, "--ttl") ?? payload.ttlSeconds ?? 1_200);
    const idempotencyKey = parseFlag(args, "--key") ?? (payload.idempotencyKey as string | undefined);
    const origin = parseFlag(args, "--origin") ?? (payload.origin as string | undefined);

    const res = await client.call<CardResult>(
      "ask",
      { ...payload, origin, waitSeconds, ttlSeconds, idempotencyKey },
      { timeoutMs: Math.max(15_000, (waitSeconds + 15) * 1000) },
    );
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "approve") {
    const title = parseFlag(args, "--title") ?? "Approval";
    const prompt = parseFlag(args, "--prompt") ?? "";
    const details = parseFlag(args, "--details");
    const origin = parseFlag(args, "--origin");
    const waitFlag = parseFlag(args, "--wait");
    const waitSeconds = hasFlag(args, "--no-wait") ? 0 : Number(waitFlag ?? "1200");
    const ttlSeconds = Number(parseFlag(args, "--ttl") ?? "1200");
    const idempotencyKey = parseFlag(args, "--key");

    const res = await client.call<CardResult>(
      "approve",
      { title, origin, prompt, details, waitSeconds, ttlSeconds, idempotencyKey },
      { timeoutMs: Math.max(15_000, (waitSeconds + 15) * 1000) },
    );
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "wait") {
    const cardId = parseFlag(args, "--card");
    if (!cardId) throw new Error("--card <cardId> is required");
    const waitSeconds = Number(parseFlag(args, "--wait") ?? "1200");
    const res = await client.call<CardResult>(
      "wait",
      { cardId, waitSeconds },
      { timeoutMs: Math.max(15_000, (waitSeconds + 15) * 1000) },
    );
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "cancel") {
    const cardId = parseFlag(args, "--card");
    if (!cardId) throw new Error("--card <cardId> is required");
    const res = await client.call<CardResult>("cancel", { cardId }, { timeoutMs: 15_000 });
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "presence") {
    const kind = parseFlag(args, "--kind");
    if (!kind) throw new Error("--kind <kind> is required");
    const label = parseFlag(args, "--label");
    const ttlRaw = parseFlag(args, "--ttl-ms") ?? parseFlag(args, "--ttl");
    const ttlMs = ttlRaw !== undefined ? Number(ttlRaw) : undefined;
    const res = await client.call("presence", { kind, label, ttlMs }, { timeoutMs: 15_000 });
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "avatar") {
    const file = parseFlag(args, "--file");
    if (!file) throw new Error("--file <path.avatar.xdc> is required");
    const { resolve } = await import("node:path");
    const res = await client.call("avatar", { file: resolve(file) }, { timeoutMs: 30_000 });
    console.log(JSON.stringify(res));
    return;
  }

  if (cmd === "config") {
    const sub = args[1];
    if (sub === "publish") {
      const rawJson = parseFlag(args, "--json") ?? readStdinText().trim();
      const payload = rawJson ? (JSON.parse(rawJson) as Record<string, unknown>) : {};
      const newCard = hasFlag(args, "--new-card") || Boolean(payload.newCard);
      const replaceAll = hasFlag(args, "--replace-all") || Boolean(payload.replaceAll);
      const res = await client.call(
        "config_publish",
        { ...payload, newCard, replaceAll },
        { timeoutMs: 20_000 },
      );
      console.log(JSON.stringify(res));
      return;
    }
    if (sub === "get") {
      const res = await client.call("config_get", {}, { timeoutMs: 10_000 });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "wait") {
      const waitSeconds = hasFlag(args, "--no-wait") ? 0 : Number(parseFlag(args, "--wait") ?? "50");
      const res = await client.call(
        "config_wait",
        { waitSeconds },
        { timeoutMs: Math.max(15_000, (waitSeconds + 15) * 1000) },
      );
      console.log(JSON.stringify(res));
      return;
    }
    if (sub === "close") {
      const res = await client.call("config_close", {}, { timeoutMs: 15_000 });
      console.log(JSON.stringify(res));
      return;
    }
    throw new Error(`Unknown config subcommand: ${String(sub)} (expected: publish | get | wait | close)`);
  }

  if (cmd === "task") {
    const sub = args[1];
    if (sub === "start") {
      const rawJson = parseFlag(args, "--json");
      const payload = rawJson ? (JSON.parse(rawJson) as Record<string, unknown>) : {};
      const title = parseFlag(args, "--title") ?? (payload.title as string | undefined);
      const statusLine = parseFlag(args, "--status") ?? (payload.statusLine as string | undefined);
      const state = parseFlag(args, "--state") ?? (payload.state as string | undefined);
      const canStop = hasFlag(args, "--can-stop") ? true : payload.canStop;
      const res = await client.call(
        "task_start",
        {
          ...payload,
          ...(title !== undefined ? { title } : {}),
          ...(statusLine !== undefined ? { statusLine } : {}),
          ...(state !== undefined ? { state } : {}),
          ...(canStop !== undefined ? { canStop } : {}),
        },
        { timeoutMs: 20_000 },
      );
      console.log(JSON.stringify(res));
      return;
    }
    if (sub === "update" || sub === "done" || sub === "fail" || sub === "stop") {
      const taskId = parseFlag(args, "--task");
      if (!taskId) throw new Error("--task <taskId> is required");
      const rawJson = parseFlag(args, "--json");
      const payload = rawJson ? (JSON.parse(rawJson) as Record<string, unknown>) : {};
      const forcedState =
        sub === "done" ? "done" : sub === "fail" ? "failed" : sub === "stop" ? "stopped" : undefined;
      const state = forcedState ?? parseFlag(args, "--state") ?? (payload.state as string | undefined);
      const statusLine = parseFlag(args, "--status") ?? (payload.statusLine as string | null | undefined);
      const resultSummary =
        parseFlag(args, "--result") ?? (payload.resultSummary as string | null | undefined);
      const progressRaw = parseFlag(args, "--progress");
      const progress = progressRaw !== undefined ? Number(progressRaw) : payload.progress;
      const notify = hasFlag(args, "--notify") ? true : payload.notify;
      const res = await client.call(
        "task_update",
        {
          ...payload,
          taskId,
          ...(state !== undefined ? { state } : {}),
          ...(statusLine !== undefined ? { statusLine } : {}),
          ...(resultSummary !== undefined ? { resultSummary } : {}),
          ...(progress !== undefined ? { progress } : {}),
          ...(notify !== undefined ? { notify } : {}),
        },
        { timeoutMs: 20_000 },
      );
      console.log(JSON.stringify(res));
      return;
    }
    if (sub === "tick") {
      const taskId = parseFlag(args, "--task");
      if (!taskId) throw new Error("--task <taskId> is required");
      const rawJson = parseFlag(args, "--json");
      const payload = rawJson ? (JSON.parse(rawJson) as Record<string, unknown>) : {};
      const statusLine = parseFlag(args, "--status") ?? (payload.statusLine as string | undefined);
      const progressRaw = parseFlag(args, "--progress");
      const progress = progressRaw !== undefined ? Number(progressRaw) : payload.progress;
      const res = await client.call(
        "task_tick",
        {
          ...payload,
          taskId,
          ...(statusLine !== undefined ? { statusLine } : {}),
          ...(progress !== undefined ? { progress } : {}),
        },
        { timeoutMs: 15_000 },
      );
      console.log(JSON.stringify(res));
      return;
    }
    if (sub === "get") {
      const taskId = parseFlag(args, "--task");
      if (!taskId) throw new Error("--task <taskId> is required");
      const res = await client.call("task_get", { taskId }, { timeoutMs: 10_000 });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "wait-stop") {
      const taskId = parseFlag(args, "--task");
      if (!taskId) throw new Error("--task <taskId> is required");
      const waitSeconds = hasFlag(args, "--no-wait") ? 0 : Number(parseFlag(args, "--wait") ?? "50");
      const res = await client.call(
        "task_wait_stop",
        { taskId, waitSeconds },
        { timeoutMs: Math.max(15_000, (waitSeconds + 15) * 1000) },
      );
      console.log(JSON.stringify(res));
      return;
    }
    throw new Error(
      `Unknown task subcommand: ${String(sub)} (expected: start | update | tick | get | wait-stop | done | fail | stop)`,
    );
  }

  if (cmd === "approvals") {
    const sub = args[1] ?? "list";
    if (sub === "list") {
      const res = await client.call("approvals_list", {}, { timeoutMs: 10_000 });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "revoke") {
      const target = parseFlag(args, "--target") ?? args[2];
      if (!target) throw new Error("--target <id|key|label> is required");
      const res = await client.call("approvals_revoke", { target }, { timeoutMs: 15_000 });
      console.log(JSON.stringify(res));
      return;
    }
    if (sub === "clear") {
      const res = await client.call("approvals_clear", {}, { timeoutMs: 15_000 });
      console.log(JSON.stringify(res));
      return;
    }
    throw new Error(`Unknown approvals subcommand: ${String(sub)} (expected: list | revoke | clear)`);
  }

  if (cmd === "sync") {
    const res = await client.call("sync", {}, { timeoutMs: 30_000 });
    console.log(JSON.stringify(res));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
