import { startDeltaChat, type DeltaChatOverJsonRpcServer } from "@deltachat/stdio-rpc-server";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildStatusUpdateEnvelope,
  getAskXdcBuffer,
  type AskSnapshot,
} from "./ask.ts";
import {
  buildAssistantTaskEnvelope,
  getAssistantTaskXdcBuffer,
  type AssistantTaskSnapshot,
} from "./assistant-task.ts";
import {
  buildBotConfigEnvelope,
  getBotConfigXdcBuffer,
  type BotConfigSnapshot,
} from "./bot-config.ts";
import { getPresenceXdcBuffer } from "./presence.ts";
import {
  buildSecretEnvelope,
  getSecretXdcBuffer,
  type SecretSnapshot,
} from "./secret.ts";
import type { OwnerBinding } from "./store.ts";

export interface BridgeTransport {
  sendText(chatId: number, text: string): Promise<number>;
  sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number>;
  sendAskUpdate(chatId: number, msgId: number, snapshot: AskSnapshot, isOpening: boolean): Promise<void>;
  sendSecretCard?(chatId: number, cardId: string, openSnapshot: SecretSnapshot): Promise<number>;
  sendSecretUpdate?(chatId: number, msgId: number, snapshot: SecretSnapshot, isOpening: boolean): Promise<void>;
  sendBotConfigCard?(chatId: number, snapshot: BotConfigSnapshot): Promise<number>;
  sendBotConfigUpdate?(chatId: number, msgId: number, snapshot: BotConfigSnapshot, isOpening: boolean): Promise<void>;
  sendAssistantTaskCard?(chatId: number, taskId: string, openSnapshot: AssistantTaskSnapshot): Promise<number>;
  sendAssistantTaskUpdate?(
    chatId: number,
    msgId: number,
    snapshot: AssistantTaskSnapshot,
    opts?: { notify?: boolean },
  ): Promise<void>;
  sendPresenceChannelCard(chatId: number): Promise<number>;
  sendBotAvatarPack(chatId: number, filePath: string, filename: string): Promise<number>;
  setSelfAvatar?(imagePath: string): Promise<void>;
  advertiseRealtime(msgId: number): Promise<void>;
  sendRealtimeData(msgId: number, data: Uint8Array): Promise<void>;
  fetchWebxdcUpdates(msgId: number, lastKnownSerial?: number): Promise<Array<{ serial: number; payload: unknown }>>;
  startAndSync(
    onCardUpdate: (msgId: number) => Promise<void>,
    syncWaitMs: number,
    onRealtimeAdvertisement?: (msgId: number) => void,
    onIncomingText?: (chatId: number, text: string) => Promise<void>,
    onRealtimeData?: (msgId: number, data: Uint8Array) => void,
  ): Promise<void>;
  close(): Promise<void>;
}

export class DeltaChatBridge implements BridgeTransport {
  readonly #dc: DeltaChatOverJsonRpcServer;
  readonly #accountId: number;
  readonly #xdcDir: string;

  private constructor(dc: DeltaChatOverJsonRpcServer, accountId: number, tempDir: string) {
    this.#dc = dc;
    this.#accountId = accountId;
    this.#xdcDir = join(tempDir, "xdc");
    mkdirSync(this.#xdcDir, { recursive: true });
  }

  static async openExisting(accountsDir: string, tempDir: string, accountId: number): Promise<DeltaChatBridge> {
    mkdirSync(accountsDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    const dc = startDeltaChat(accountsDir, { muteStdErr: true });
    return new DeltaChatBridge(dc, accountId, tempDir);
  }

  /**
   * Interactive SecureJoin pairing: creates a `bot: "1"` account if needed,
   * prints the Digues / Delta Chat invite URI, and waits for the owner to scan
   * and complete SecureJoin so `contactId` and `chatId` are cryptographically bound.
   */
  static async pairOwner(opts: {
    accountsDir: string;
    tempDir: string;
    accountUri: string;
    botName: string;
    onInvite: (diguesUrl: string, deltaChatUrl: string) => void;
    timeoutMs?: number;
  }): Promise<OwnerBinding> {
    mkdirSync(opts.accountsDir, { recursive: true });
    mkdirSync(opts.tempDir, { recursive: true });
    const dc = startDeltaChat(opts.accountsDir, { muteStdErr: true });
    try {
      const accounts = await dc.rpc.getAllAccounts();
      const accountId = accounts.length > 0 ? accounts[0]!.id : await dc.rpc.addAccount();
      const info = await dc.rpc.getAccountInfo(accountId);
      if (info.kind === "Unconfigured") {
        await dc.rpc.batchSetConfig(accountId, {
          bot: "1",
          displayname: opts.botName,
        });
        await dc.rpc.addTransportFromQr(accountId, opts.accountUri);
      } else {
        await dc.rpc.batchSetConfig(accountId, {
          bot: "1",
          displayname: opts.botName,
        });
      }

      await dc.rpc.startIo(accountId);
      const deltaChatUrl = await dc.rpc.getChatSecurejoinQrCode(accountId, null);
      const diguesUrl = deltaChatUrl.replace("https://i.delta.chat/", "https://i.digues.me/");
      opts.onInvite(diguesUrl, deltaChatUrl);

      const timeoutMs = opts.timeoutMs ?? 300_000;
      const contactId = await new Promise<number>((resolve, reject) => {
        const events = dc.getContextEvents(accountId);
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for owner to complete SecureJoin pairing"));
        }, timeoutMs);

        events.on("SecurejoinInviterProgress", (ev) => {
          if (ev.progress === 1000 && ev.contactId > 0) {
            clearTimeout(timer);
            resolve(ev.contactId);
          }
        });
      });

      const chatId = await dc.rpc.createChatByContactId(accountId, contactId);
      const contact = await dc.rpc.getContact(accountId, contactId);
      await dc.rpc.sendMsg(accountId, chatId, {
        text: "Paired as owner. This chat will receive your agent prompts and approval cards.",
        html: null,
        viewtype: null,
        file: null,
        filename: null,
        location: null,
        overrideSenderName: null,
        quotedMessageId: null,
        quotedText: null,
      });

      return {
        accountId,
        contactId,
        chatId,
        displayName: contact.displayName || contact.address,
      };
    } finally {
      try {
        await dc.rpc.stopIoForAllAccounts();
      } catch {
        // Ignore shutdown errors.
      }
      dc.close();
    }
  }

  async startAndSync(
    onCardUpdate: (msgId: number) => Promise<void>,
    syncWaitMs: number,
    onRealtimeAdvertisement?: (msgId: number) => void,
    onIncomingText?: (chatId: number, text: string) => Promise<void>,
    onRealtimeData?: (msgId: number, data: Uint8Array) => void,
  ): Promise<void> {
    const events = this.#dc.getContextEvents(this.#accountId);
    events.on("WebxdcStatusUpdate", (ev) => {
      void onCardUpdate(ev.msgId);
    });
    if (onRealtimeAdvertisement) {
      events.on("WebxdcRealtimeAdvertisementReceived", (ev) => {
        onRealtimeAdvertisement(ev.msgId);
      });
    }
    if (onRealtimeData) {
      events.on("WebxdcRealtimeData", (ev) => {
        onRealtimeData(ev.msgId, new Uint8Array(ev.data));
      });
    }
    if (onIncomingText) {
      events.on("IncomingMsg", (ev) => {
        void (async () => {
          try {
            const msg = await this.#dc.rpc.getMessage(this.#accountId, ev.msgId);
            if (msg.isInfo || msg.fromId === 1) return;
            const text = (msg.text ?? "").trim();
            if (!text) return;
            await onIncomingText(msg.chatId, text);
          } catch {
            // Ignore transient RPC read errors on incoming messages.
          }
        })();
      });
    }

    await this.#dc.rpc.startIo(this.#accountId);

    // Wait briefly for initial relay sync before expiring any open cards.
    if (syncWaitMs > 0) {
      await new Promise((r) => setTimeout(r, syncWaitMs));
    }
  }

  async sendText(chatId: number, text: string): Promise<number> {
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      text,
      html: null,
      viewtype: null,
      file: null,
      filename: null,
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    });
  }

  async sendAskCard(chatId: number, cardId: string, openSnapshot: AskSnapshot): Promise<number> {
    const safeId = cardId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const xdcPath = join(this.#xdcDir, "ask-v1.ask.xdc");
    writeFileSync(xdcPath, getAskXdcBuffer());

    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      text: null,
      html: null,
      viewtype: null,
      file: xdcPath,
      filename: `${safeId}.ask.xdc`,
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    });
    await this.sendAskUpdate(chatId, msgId, openSnapshot, true);
    return msgId;
  }

  async sendAskUpdate(
    _chatId: number,
    msgId: number,
    snapshot: AskSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    const envelope = buildStatusUpdateEnvelope(snapshot, { isOpening });
    await this.#dc.rpc.sendWebxdcStatusUpdate(
      this.#accountId,
      msgId,
      JSON.stringify(envelope),
      envelope.summary,
    );
  }

  async sendSecretCard(chatId: number, cardId: string, openSnapshot: SecretSnapshot): Promise<number> {
    const safeId = cardId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const xdcPath = join(this.#xdcDir, "secret-v1.secret.xdc");
    writeFileSync(xdcPath, getSecretXdcBuffer());

    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      text: null,
      html: null,
      viewtype: null,
      file: xdcPath,
      filename: `${safeId}.secret.xdc`,
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    });
    await this.sendSecretUpdate(chatId, msgId, openSnapshot, true);
    return msgId;
  }

  async sendSecretUpdate(
    _chatId: number,
    msgId: number,
    snapshot: SecretSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    const envelope = buildSecretEnvelope(snapshot, { isOpening });
    await this.#dc.rpc.sendWebxdcStatusUpdate(
      this.#accountId,
      msgId,
      JSON.stringify(envelope),
      envelope.summary,
    );
  }

  async sendBotConfigCard(chatId: number, snapshot: BotConfigSnapshot): Promise<number> {
    const xdcPath = join(this.#xdcDir, "settings.config.xdc");
    writeFileSync(xdcPath, getBotConfigXdcBuffer());
    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      text: null,
      html: null,
      viewtype: null,
      file: xdcPath,
      filename: "settings.config.xdc",
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    });
    await this.sendBotConfigUpdate(chatId, msgId, snapshot, true);
    return msgId;
  }

  async sendBotConfigUpdate(
    _chatId: number,
    msgId: number,
    snapshot: BotConfigSnapshot,
    isOpening: boolean,
  ): Promise<void> {
    const envelope = buildBotConfigEnvelope(snapshot, { isOpening, silent: true });
    await this.#dc.rpc.sendWebxdcStatusUpdate(
      this.#accountId,
      msgId,
      JSON.stringify(envelope),
      envelope.summary,
    );
  }

  async sendAssistantTaskCard(
    chatId: number,
    taskId: string,
    openSnapshot: AssistantTaskSnapshot,
  ): Promise<number> {
    const safeId = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const xdcPath = join(this.#xdcDir, "assistant-task-v1.task.xdc");
    writeFileSync(xdcPath, getAssistantTaskXdcBuffer());
    const msgId = await this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      text: null,
      html: null,
      viewtype: null,
      file: xdcPath,
      filename: `${safeId}.task.xdc`,
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    });
    await this.sendAssistantTaskUpdate(chatId, msgId, openSnapshot, { notify: true });
    return msgId;
  }

  async sendAssistantTaskUpdate(
    _chatId: number,
    msgId: number,
    snapshot: AssistantTaskSnapshot,
    opts?: { notify?: boolean },
  ): Promise<void> {
    const envelope = buildAssistantTaskEnvelope(snapshot, opts);
    await this.#dc.rpc.sendWebxdcStatusUpdate(
      this.#accountId,
      msgId,
      JSON.stringify(envelope),
      envelope.summary,
    );
  }

  async sendPresenceChannelCard(chatId: number): Promise<number> {
    const xdcPath = join(this.#xdcDir, "channel.presence.xdc");
    writeFileSync(xdcPath, getPresenceXdcBuffer());
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      text: null,
      html: null,
      viewtype: null,
      file: xdcPath,
      filename: "channel.presence.xdc",
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    });
  }

  async sendBotAvatarPack(chatId: number, filePath: string, filename: string): Promise<number> {
    return this.#dc.rpc.sendMsg(this.#accountId, chatId, {
      text: null,
      html: null,
      viewtype: null,
      file: filePath,
      filename,
      location: null,
      overrideSenderName: null,
      quotedMessageId: null,
      quotedText: null,
    });
  }

  async setSelfAvatar(imagePath: string): Promise<void> {
    await this.#dc.rpc.setConfig(this.#accountId, "selfavatar", imagePath);
  }

  async advertiseRealtime(msgId: number): Promise<void> {
    await this.#dc.rpc.sendWebxdcRealtimeAdvertisement(this.#accountId, msgId);
  }

  async sendRealtimeData(msgId: number, data: Uint8Array): Promise<void> {
    await this.#dc.rpc.sendWebxdcRealtimeData(this.#accountId, msgId, Array.from(data));
  }

  async fetchWebxdcUpdates(
    msgId: number,
    lastKnownSerial = 0,
  ): Promise<Array<{ serial: number; payload: unknown }>> {
    const raw = await this.#dc.rpc.getWebxdcStatusUpdates(this.#accountId, msgId, lastKnownSerial);
    const parsed = JSON.parse(raw) as Array<{ serial: number; payload: unknown }>;
    return Array.isArray(parsed) ? parsed : [];
  }

  async close(): Promise<void> {
    try {
      await this.#dc.rpc.stopIo(this.#accountId);
    } catch {
      // Ignore shutdown errors.
    }
    this.#dc.close();
  }
}
