import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CardResult, DaemonClient } from "./protocol.ts";

const TOOLS = [
  {
    name: "owner_send",
    description:
      "Send a short plain-text update to the paired owner over encrypted 1:1 Delta Chat. Never send secrets or long traces.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: { type: "string", description: "Concise plain-text message for a phone screen" },
      },
    },
  },
  {
    name: "owner_ask",
    description:
      "Send a native interactive webxdc-native ask v1 question card (either 1 question with prompt+options, or a 2-4 question batch via questions[]) to the paired owner. Returns the answer or {status:'pending', cardId, expiresAt} if waitSeconds elapses first.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short card title (1-80 chars)" },
        origin: { type: "string", description: "Optional project/agent label shown in card title" },
        prompt: { type: "string", description: "Single-question prompt (1-500 chars; omit when using questions[])" },
        details: { type: "string", description: "Optional context for single-question card (1-4000 chars)" },
        selection: { type: "string", enum: ["single", "multiple"] },
        options: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "label"],
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
              style: { type: "string", enum: ["default", "primary", "destructive"] },
            },
          },
        },
        allowFreeText: { type: "boolean" },
        questions: {
          type: "array",
          description: "2 to 4 related questions rendered as a 1/N card with atomic submit",
          items: {
            type: "object",
            required: ["id", "prompt", "options"],
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              prompt: { type: "string" },
              details: { type: "string" },
              selection: { type: "string", enum: ["single", "multiple"] },
              allowFreeText: { type: "boolean" },
              options: {
                type: "array",
                items: {
                  type: "object",
                  required: ["id", "label"],
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                    style: { type: "string", enum: ["default", "primary", "destructive"] },
                  },
                },
              },
            },
          },
        },
        waitSeconds: { type: "number", description: "Seconds to wait before returning pending handle (default 50)" },
        ttlSeconds: { type: "number", description: "Card expiry in seconds (default 1200)" },
        idempotencyKey: { type: "string", description: "Deduplication key so retries reuse the same card" },
      },
    },
  },
  {
    name: "owner_request_approval",
    description:
      "Send an advisory webxdc-native ask v1 approval card (Approve / Deny) to the paired owner. For hard enforcement use `webxdc-native-bridge hook`.",
    inputSchema: {
      type: "object",
      required: ["title", "prompt", "details"],
      properties: {
        title: { type: "string", description: "Short action title (1-80 chars)" },
        origin: { type: "string", description: "Optional project/agent label" },
        prompt: { type: "string", description: "Clear question (1-500 chars)" },
        details: { type: "string", description: "Exact parameters/preview to approve (1-4000 chars; no secrets)" },
        approveLabel: { type: "string" },
        denyLabel: { type: "string" },
        waitSeconds: { type: "number", description: "Seconds to wait (default 50)" },
        ttlSeconds: { type: "number", description: "Card expiry in seconds (default 1200)" },
        idempotencyKey: { type: "string" },
      },
    },
  },
  {
    name: "owner_wait",
    description: "Wait for an existing pending card by cardId (idempotent).",
    inputSchema: {
      type: "object",
      required: ["cardId"],
      properties: {
        cardId: { type: "string" },
        waitSeconds: { type: "number", description: "Seconds to wait (default 50)" },
      },
    },
  },
  {
    name: "owner_cancel",
    description: "Explicitly cancel an open card and echo cancelled to the owner's device.",
    inputSchema: {
      type: "object",
      required: ["cardId"],
      properties: {
        cardId: { type: "string" },
      },
    },
  },
  {
    name: "owner_presence",
    description:
      "Send an ephemeral webxdc-native presence v1 activity state (e.g. thinking, working, searching, waiting_for_user, done, error, idle) over webxdc_realtime (uses a one-time tiny anchor message per chat).",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: {
          type: "string",
          enum: [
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
          ],
        },
        label: { type: "string", description: "Optional short single-line status label (1-60 chars)" },
        ttlMs: { type: "integer", description: "Auto-expire TTL in ms (1000-15000, default 6000)" },
      },
    },
  },
  {
    name: "owner_set_avatar",
    description:
      "Send a validated webxdc-native bot-avatar v1 (.avatar.xdc) animated avatar pack to the owner's 1:1 chat.",
    inputSchema: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", description: "Absolute path to a .avatar.xdc pack (<= 1 MB)" },
      },
    },
  },
  {
    name: "owner_config_publish",
    description:
      "Publish or update a silent webxdc-native bot-config v1 card (documents, routines with schedule/status, on-demand routineDetail, permissions, settings, slash commands). Bridge-owned permissions, settings, and /sync command are merged automatically unless replaceAll is true.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Card title (1-80 chars)" },
        notice: { type: "string", description: "Optional transient feedback notice (1-200 chars)" },
        documents: { type: "array", description: "0-8 editable or read-only documents (e.g. SOUL.md, MEMORY.md, RULES.md)" },
        routines: { type: "array", description: "0-12 routines with schedule, enabled, canRunNow, canEdit, canDelete, and execution status" },
        routineDetail: { type: "object", description: "Optional on-demand detail {id, rev, prompt, editable} in response to open_routine" },
        permissions: { type: "array", description: "0-20 revocable permissions {id, label, grantedAt?}" },
        settings: { type: "array", description: "0-12 toggle/select settings" },
        commands: { type: "array", description: "0-20 slash commands {name, description?, args?, options?} for composer autocomplete" },
        newCard: { type: "boolean", description: "Open a brand-new bot-config card instead of updating the live card" },
        replaceAll: { type: "boolean", description: "Skip merging non-security bridge settings/commands (bridge Always allow permissions and kill switch are always preserved)" },
      },
    },
  },
  {
    name: "owner_config_get",
    description: "Read the current live bot-config v1 snapshot, pending external actions count, and bridge settings.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "owner_config_wait",
    description:
      "Wait for the next owner action on the live bot-config v1 card that requires external agent handling (update_document, toggle_routine, run_routine, open_routine, update_routine, delete_routine, external revoke_permission/set_setting, close). Bridge-owned permission revocations and bridge settings are handled automatically by the daemon.",
    inputSchema: {
      type: "object",
      properties: {
        waitSeconds: { type: "number", description: "Seconds to wait before returning {status:'pending'} (default 50)" },
      },
    },
  },
  {
    name: "owner_config_close",
    description: "Close the current live bot-config v1 card (terminal state: closed).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "owner_sync",
    description:
      "Rotate the silent .presence.xdc realtime anchor, re-publish the cached .avatar.xdc pack if present, and refresh the silent bot-config v1 card.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
] as const;

export async function startMcpStdioServer(client: DaemonClient): Promise<void> {
  const server = new Server(
    { name: "webxdc-native-bridge", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...TOOLS],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const waitSeconds = typeof args.waitSeconds === "number" ? args.waitSeconds : 50;
    const timeoutMs = Math.max(15_000, (waitSeconds + 15) * 1000);

    try {
      let result: unknown;
      if (name === "owner_send") {
        result = await client.call("send", args, { timeoutMs: 15_000 });
      } else if (name === "owner_ask") {
        result = await client.call<CardResult>("ask", { ...args, waitSeconds }, { timeoutMs });
      } else if (name === "owner_request_approval") {
        result = await client.call<CardResult>("approve", { ...args, waitSeconds }, { timeoutMs });
      } else if (name === "owner_wait") {
        result = await client.call<CardResult>("wait", { ...args, waitSeconds }, { timeoutMs });
      } else if (name === "owner_cancel") {
        result = await client.call<CardResult>("cancel", args, { timeoutMs: 15_000 });
      } else if (name === "owner_presence") {
        result = await client.call("presence", args, { timeoutMs: 15_000 });
      } else if (name === "owner_set_avatar") {
        result = await client.call("avatar", args, { timeoutMs: 30_000 });
      } else if (name === "owner_config_publish") {
        result = await client.call("config_publish", args, { timeoutMs: 20_000 });
      } else if (name === "owner_config_get") {
        result = await client.call("config_get", {}, { timeoutMs: 10_000 });
      } else if (name === "owner_config_wait") {
        result = await client.call("config_wait", { waitSeconds }, { timeoutMs });
      } else if (name === "owner_config_close") {
        result = await client.call("config_close", {}, { timeoutMs: 15_000 });
      } else if (name === "owner_sync") {
        result = await client.call("sync", {}, { timeoutMs: 30_000 });
      } else {
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
