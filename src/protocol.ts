import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AskBatchAnswer, AskOptionInput, BatchQuestionItemInput } from "./ask.ts";
import type {
  AssistantTaskSnapshot,
  AssistantTaskState,
  AssistantTaskStep,
  AssistantTaskTick,
} from "./assistant-task.ts";
import type {
  BotConfigAction,
  BotConfigCommand,
  BotConfigDocument,
  BotConfigPermission,
  BotConfigRoutine,
  BotConfigRoutineDetail,
  BotConfigSetting,
  BotConfigSnapshot,
} from "./bot-config.ts";
import type { AlwaysAllowEntry } from "./approvals.ts";
import type { PresenceKind } from "./presence.ts";
import type { SecretFieldInput, SecretRetention } from "./secret.ts";
import type { BridgeSettings, CardStatus } from "./store.ts";

export interface DaemonPaths {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly sqlitePath: string;
  readonly approvalsPath: string;
  readonly cachedAvatarPackPath: string;
  readonly accountsDir: string;
  readonly tempDir: string;
}

export function resolveDaemonPaths(customDataDir?: string): DaemonPaths {
  const dataDir =
    customDataDir?.trim() ||
    process.env.WEBXDC_NATIVE_BRIDGE_DIR?.trim() ||
    process.env.WEBXDC_NATIVE_DIR?.trim() ||
    join(homedir(), ".webxdc-native");
  return {
    dataDir,
    socketPath: join(dataDir, "daemon.sock"),
    sqlitePath: join(dataDir, "state.sqlite"),
    approvalsPath: join(dataDir, "approvals.json"),
    cachedAvatarPackPath: join(dataDir, "bot-avatar.avatar.xdc"),
    accountsDir: join(dataDir, "accounts"),
    tempDir: join(dataDir, "tmp"),
  };
}

export interface SendParams {
  text: string;
}

export interface AskParams {
  title?: string;
  origin?: string;
  prompt?: string;
  details?: string;
  selection?: "single" | "multiple";
  options?: AskOptionInput[];
  allowFreeText?: boolean;
  questions?: BatchQuestionItemInput[];
  waitSeconds?: number;
  ttlSeconds?: number;
  idempotencyKey?: string;
}

export interface ApproveParams {
  title: string;
  origin?: string;
  prompt: string;
  details: string;
  approveLabel?: string;
  denyLabel?: string;
  waitSeconds?: number;
  ttlSeconds?: number;
  idempotencyKey?: string;
}

export interface HookApproveParams {
  toolName: string;
  toolInput: unknown;
  cwd?: string;
  title: string;
  origin?: string;
  prompt: string;
  details: string;
  approveLabel?: string;
  denyLabel?: string;
  waitSeconds?: number;
  ttlSeconds?: number;
  idempotencyKey?: string;
}

export interface WaitParams {
  cardId: string;
  waitSeconds?: number;
}

export interface CancelParams {
  cardId: string;
}

export interface PresenceParams {
  kind: PresenceKind;
  label?: string;
  ttlMs?: number;
}

export interface AvatarParams {
  file: string;
}

export interface PresenceResult {
  sent: boolean;
  throttled?: boolean;
  msgId: number;
  kind: PresenceKind;
  label?: string;
  ttlMs: number;
}

export interface AvatarResult {
  messageId: number;
  rev: number;
  stateCount: number;
  selfAvatarSynced?: boolean;
}

export interface ConfigPublishParams {
  title?: string;
  notice?: string;
  documents?: BotConfigDocument[];
  routines?: BotConfigRoutine[];
  routineDetail?: BotConfigRoutineDetail;
  permissions?: BotConfigPermission[];
  settings?: BotConfigSetting[];
  commands?: BotConfigCommand[];
  newCard?: boolean;
  replaceAll?: boolean;
}

export interface ConfigWaitParams {
  waitSeconds?: number;
}

export interface ConfigStateResult {
  msgId: number | null;
  snapshot: BotConfigSnapshot | null;
  pendingActions: number;
  bridgeSettings: BridgeSettings;
}

export interface ConfigWaitResult {
  status: "action" | "pending";
  actionId?: string;
  msgId?: number;
  seq?: number;
  action?: BotConfigAction;
}

export interface ApprovalsListResult {
  entries: AlwaysAllowEntry[];
}

export interface ApprovalsRevokeParams {
  target: string;
}

export interface ApprovalsRevokeResult {
  revoked: boolean;
  reason?: "not_found" | "ambiguous";
  entry?: AlwaysAllowEntry;
}

export interface ApprovalsClearResult {
  cleared: number;
}

export interface SyncResult {
  presenceMsgId: number;
  avatarMsgId: number | null;
  configMsgId: number | null;
}

export interface TaskStartParams {
  title: string;
  state?: "running" | "waiting";
  statusLine?: string;
  phrases?: string[];
  progress?: number;
  canStop?: boolean;
  steps?: AssistantTaskStep[];
  notify?: boolean;
}

export interface TaskUpdateParams {
  taskId: string;
  state?: AssistantTaskState;
  title?: string;
  statusLine?: string | null;
  phrases?: string[] | null;
  progress?: number | null;
  canStop?: boolean;
  steps?: AssistantTaskStep[] | null;
  resultSummary?: string | null;
  notify?: boolean;
}

export interface TaskTickParams {
  taskId: string;
  statusLine?: string;
  phrases?: string[];
  progress?: number;
}

export interface TaskGetParams {
  taskId: string;
}

export interface TaskWaitStopParams {
  taskId: string;
  waitSeconds?: number;
}

export interface TaskResult {
  taskId: string;
  msgId: number;
  snapshot: AssistantTaskSnapshot;
  stopRequested: boolean;
  stopRequestedAt?: string;
}

export interface TaskTickResult {
  sent: boolean;
  taskId: string;
  msgId: number;
  tick: AssistantTaskTick;
}

export interface TaskWaitStopResult {
  taskId: string;
  msgId: number;
  status: "stop_requested" | "terminal" | "pending";
  state: AssistantTaskState;
  stopRequested: boolean;
  stopRequestedAt?: string;
}

export interface CardResult {
  cardId: string;
  status: CardStatus;
  expiresAt: string;
  decision?: "approve" | "approve_always" | "deny";
  options?: string[];
  text?: string;
  answers?: AskBatchAnswer[];
}

export interface StatusResult {
  running: boolean;
  ownerPaired: boolean;
  ownerDisplayName?: string;
  openCards: number;
  activeTasks?: number;
  configMsgId?: number | null;
  pendingConfigActions?: number;
  alwaysAllowCount?: number;
  peerCapabilities?: Record<string, number[]>;
  socketPath: string;
}

export interface SecretRequestParams {
  title?: string;
  prompt: string;
  url?: string;
  allowedHosts?: string[];
  retention?: SecretRetention;
  fields: SecretFieldInput[];
  waitSeconds?: number;
  ttlSeconds?: number;
}

export interface SecretRequestResult {
  cardId: string;
  status: "received" | "cancelled" | "expired" | "pending";
  ref?: string;
  fields?: string[];
  allowedHosts?: string[];
  expiresAt: string;
}

export interface SecretHttpRequestParams {
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface SecretHttpRequestResult {
  status: number;
  statusText: string;
  contentType: string | null;
  body: string;
}

export interface SecretCheckParams {
  ref: string;
  host?: string;
}

export interface SecretCheckResult {
  available: boolean;
  fields: string[];
  allowedHosts: string[];
  hostAllowed?: boolean;
}

export type RpcRequest =
  | { id: string; method: "send"; params: SendParams }
  | { id: string; method: "ask"; params: AskParams }
  | { id: string; method: "approve"; params: ApproveParams }
  | { id: string; method: "hook_approve"; params: HookApproveParams }
  | { id: string; method: "secret_request"; params: SecretRequestParams }
  | { id: string; method: "secret_http_request"; params: SecretHttpRequestParams }
  | { id: string; method: "secret_check_available"; params: SecretCheckParams }
  | { id: string; method: "wait"; params: WaitParams }
  | { id: string; method: "cancel"; params: CancelParams }
  | { id: string; method: "presence"; params: PresenceParams }
  | { id: string; method: "avatar"; params: AvatarParams }
  | { id: string; method: "config_publish"; params: ConfigPublishParams }
  | { id: string; method: "config_get"; params: Record<string, never> }
  | { id: string; method: "config_wait"; params: ConfigWaitParams }
  | { id: string; method: "config_close"; params: Record<string, never> }
  | { id: string; method: "approvals_list"; params: Record<string, never> }
  | { id: string; method: "approvals_revoke"; params: ApprovalsRevokeParams }
  | { id: string; method: "approvals_clear"; params: Record<string, never> }
  | { id: string; method: "task_start"; params: TaskStartParams }
  | { id: string; method: "task_update"; params: TaskUpdateParams }
  | { id: string; method: "task_tick"; params: TaskTickParams }
  | { id: string; method: "task_get"; params: TaskGetParams }
  | { id: string; method: "task_wait_stop"; params: TaskWaitStopParams }
  | { id: string; method: "sync"; params: Record<string, never> }
  | { id: string; method: "status"; params: Record<string, never> }
  | { id: string; method: "shutdown"; params: Record<string, never> };

export type RpcResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: string };

let nextReqId = 1;

export class DaemonClient {
  readonly #paths: DaemonPaths;
  readonly #autoStart: boolean;

  constructor(paths: DaemonPaths, opts?: { autoStart?: boolean }) {
    this.#paths = paths;
    this.#autoStart = opts?.autoStart ?? true;
  }

  get paths(): DaemonPaths {
    return this.#paths;
  }

  async call<T>(
    method: RpcRequest["method"],
    params: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    try {
      return await this.#sendOnce<T>(method, params, opts?.timeoutMs);
    } catch (err) {
      if (!this.#autoStart || !isSocketUnavailable(err)) {
        throw err;
      }
      await this.#spawnDaemon();
      return this.#sendOnce<T>(method, params, opts?.timeoutMs);
    }
  }

  async #spawnDaemon(): Promise<void> {
    const cliFile = import.meta.url.endsWith(".ts") ? "./cli.ts" : "./cli.js";
    const cliEntry = fileURLToPath(new URL(cliFile, import.meta.url));
    const child = spawn(
      process.execPath,
      [cliEntry, "serve", "--data-dir", this.#paths.dataDir],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, WEBXDC_NATIVE_DIR: this.#paths.dataDir },
      },
    );
    child.unref();

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      try {
        await this.#sendOnce("status", {}, 1_500);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    throw new Error(
      "Timed out waiting for webxdc-native-bridge daemon to start (have you run `webxdc-native-bridge setup`?)",
    );
  }

  #sendOnce<T>(
    method: RpcRequest["method"],
    params: Record<string, unknown>,
    timeoutMs = 120_000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const socket = createConnection(this.#paths.socketPath);
      socket.setEncoding("utf8");
      const id = String(nextReqId++);
      let buffer = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`Daemon request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const finish = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.end();
        if (err) reject(err);
        else resolve(value as T);
      };

      socket.on("connect", () => {
        socket.write(`${JSON.stringify({ id, method, params })}\n`);
      });

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        try {
          const resp = JSON.parse(line) as RpcResponse;
          if (resp.ok) finish(null, resp.result as T);
          else finish(new Error(resp.error));
        } catch (parseErr) {
          finish(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
        }
      });

      socket.on("error", (err) => {
        finish(err);
      });

      socket.on("close", () => {
        if (!settled) finish(new Error("Daemon closed connection unexpectedly"));
      });
    });
  }
}

function isSocketUnavailable(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}
