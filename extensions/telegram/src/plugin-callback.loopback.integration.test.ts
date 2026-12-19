import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer as consumeBuffer } from "node:stream/consumers";
import { Bot } from "grammy";
import type { CallbackQuery, Message, Update } from "grammy/types";
import {
  createEmptyPluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { createTelegramCallbackMessageActions } from "./bot-handlers.callback-actions.js";
import { handleTelegramInteractiveCallback } from "./bot-handlers.callback-router-controls.js";
import type { TelegramChannelIngressResolver } from "./bot-message-context.types.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import type { TelegramContext } from "./bot/types.js";
import type { TelegramInteractiveHandlerContext } from "./interactive-dispatch.js";

const TOKEN = "123456:proof-plugin-callback";
const CHAT_ID = 1234;
const SENDER_ID = 111;

let callbackSequence = 0;

type CapturedRequest = { method: string; payload: Record<string, unknown> };
type CallbackEdit = { text: string; textMode?: "html" | "markdown" };

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return JSON.parse((await consumeBuffer(request)).toString("utf8")) as Record<string, unknown>;
}

function sendJson(response: ServerResponse, result: unknown): void {
  response.writeHead(200, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify({ ok: true, result }));
}

async function withApi(
  run: (apiRoot: string, requests: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const requests: CapturedRequest[] = [];
  const server = createServer((request, response) => {
    void readJsonBody(request)
      .then((payload) => {
        const method = (request.url ?? "/").split("/").at(-1) ?? "";
        requests.push({ method, payload });
        if (
          method === "editMessageText" ||
          method === "sendMessage" ||
          method === "answerCallbackQuery"
        ) {
          sendJson(response, method === "answerCallbackQuery" ? true : { message_id: 77, date: 0 });
          return;
        }
        sendJson(response, true);
      })
      .catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const apiRoot = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(apiRoot, requests);
  } finally {
    server.close();
  }
}

function fixtureMessage(): Message {
  return {
    message_id: 77,
    date: 0,
    chat: { id: CHAT_ID, type: "private", first_name: "Fixture" },
    from: { id: SENDER_ID, is_bot: false, first_name: "Fixture", username: "fixture" },
    text: "Page 1",
  } as Message;
}

async function pressPluginButton(apiRoot: string, edit: CallbackEdit = { text: "<b>Page 2</b>" }) {
  const bot = new Bot(TOKEN, { botInfo: telegramBotInfoForTest, client: { apiRoot } });
  const registry = createEmptyPluginRegistry();
  registry.interactiveHandlers.push({
    pluginId: "proof-plugin",
    channel: "telegram",
    namespace: "proof",
    handler: async (context) => {
      const handlerContext = context as TelegramInteractiveHandlerContext;
      await handlerContext.respond.editMessage({
        text: edit.text,
        ...(edit.textMode ? { textMode: edit.textMode } : {}),
      });
      return { handled: true };
    },
  });
  setActivePluginRegistry(registry);
  const message = fixtureMessage();
  const callback = {
    id: `callback-${++callbackSequence}`,
    from: message.from,
    data: "proof:next",
    chat_instance: "fixture",
    message,
  } as CallbackQuery;
  const update = { update_id: 1, callback_query: callback } as Update;
  const unresolvedIngress: TelegramChannelIngressResolver = async () => {
    throw new Error("unexpected ingress resolution");
  };
  const handled = await handleTelegramInteractiveCallback({
    accountId: "default",
    callback,
    ctx: {
      me: bot.botInfo,
      getFile: bot.api.getFile.bind(bot.api),
      update,
    } as unknown as Pick<TelegramContext, "me" | "getFile" | "update">,
    callbackMessage: message,
    data: "proof:next",
    pluginCallbackData: "proof:next",
    callbackConversationId: String(CHAT_ID),
    senderId: String(SENDER_ID),
    senderUsername: "fixture",
    isGroup: false,
    isForum: false,
    storeAllowFrom: [],
    channelIngress: unresolvedIngress,
    actions: createTelegramCallbackMessageActions({
      bot,
      callbackMessage: message,
      threadSpec: { scope: "none" },
    }),
    messageRuntime: {
      processMessageWithReplyChain: async () => {
        throw new Error("unexpected reply dispatch");
      },
      resolveTelegramSessionState: async () => {
        throw new Error("unexpected session resolution");
      },
    },
    authorizeCallback: async () => true,
    tableMode: "code",
  });
  return handled;
}

describe("Telegram plugin callback loopback", () => {
  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it("edits a formatted card through the real Telegram transport when textMode is set", async () => {
    await withApi(async (apiRoot, requests) => {
      await expect(
        pressPluginButton(apiRoot, { text: "<b>Page 2</b>", textMode: "html" }),
      ).resolves.toBe(true);
      const edit = requests.find((request) => request.method === "editMessageText");
      expect(edit?.payload).toMatchObject({ text: "<b>Page 2</b>", parse_mode: "HTML" });
    });
  });

  it("normalizes caller html before the edit reaches the Bot API", async () => {
    await withApi(async (apiRoot, requests) => {
      await expect(
        pressPluginButton(apiRoot, { text: "<b>Queue</b>: 3 < 5", textMode: "html" }),
      ).resolves.toBe(true);
      const edit = requests.find((request) => request.method === "editMessageText");
      expect(edit?.payload).toMatchObject({
        text: "<b>Queue</b>: 3 &lt; 5",
        parse_mode: "HTML",
      });
    });
  });

  it("renders markdown tables with the resolved account table mode", async () => {
    await withApi(async (apiRoot, requests) => {
      await expect(
        pressPluginButton(apiRoot, {
          text: "**Stats**\n\n| Name | Count |\n|---|---|\n| A | 1 |",
          textMode: "markdown",
        }),
      ).resolves.toBe(true);
      const edit = requests.find((request) => request.method === "editMessageText");
      const text = String(edit?.payload.text);
      expect(text).toContain("<b>Stats</b>");
      expect(text).toContain("<pre><code>| Name | Count |");
    });
  });

  it("keeps the previous plain edit when the handler passes no textMode", async () => {
    await withApi(async (apiRoot, requests) => {
      await expect(pressPluginButton(apiRoot)).resolves.toBe(true);
      const edit = requests.find((request) => request.method === "editMessageText");
      expect(edit?.payload.text).toBe("<b>Page 2</b>");
      expect(edit?.payload).not.toHaveProperty("parse_mode");
    });
  });
});
