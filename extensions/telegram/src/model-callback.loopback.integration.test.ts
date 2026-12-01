import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { buffer as consumeBuffer } from "node:stream/consumers";
import { Bot } from "grammy";
import type { Message } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import * as modelSessionRuntime from "openclaw/plugin-sdk/model-session-runtime";
import {
  clearPluginInteractiveHandlers,
  registerPluginInteractiveHandler,
} from "openclaw/plugin-sdk/plugin-runtime";
import {
  createEmptyPluginRegistry,
  mockPublishedModelRuntimeForTest,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getSessionEntryAsync,
  listSessionEntriesAsync,
} from "openclaw/plugin-sdk/session-store-runtime";
import { useSessionStoreTempDirs } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { TelegramCallbackMessageRuntime } from "./bot-handlers.callback-router-controls.js";
import { createTelegramCallbackRouter } from "./bot-handlers.callback-router.js";
import type { TelegramHandlerAuthorization } from "./bot-handlers.inbound-authorization.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import {
  runWithTelegramSpooledReplayUpdate,
  runWithTelegramUpdateProcessingFrame,
} from "./bot-processing-outcome.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { buildModelsKeyboard } from "./model-buttons.js";
import { buildTelegramOpaqueCallbackData } from "./native-command-callback-data.js";
import { resetTelegramClientOptionsCacheForTests, sendMessageTelegram } from "./send.js";

const TOKEN = "123456:loopback-token";
const CHAT_ID = 1234;
const SESSION_KEY = `agent:main:telegram:direct:${CHAT_ID}`;
const PROVIDER = "ollama";
const MODEL = "xentriom/gemma-4-12B-agentic-fable5-composer2.5-v2:latest";
const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-telegram-model-loopback-");
const callbackMocks = vi.hoisted(() => ({
  getRuntimeConfig:
    vi.fn<typeof import("openclaw/plugin-sdk/runtime-config-snapshot").readRuntimeConfig>(),
  buildModelsProviderData:
    vi.fn<
      typeof import("openclaw/plugin-sdk/models-provider-runtime").buildPreparedModelsProviderData
    >(),
}));
vi.mock("openclaw/plugin-sdk/runtime-config-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-config-snapshot")>()),
  readRuntimeConfig: callbackMocks.getRuntimeConfig,
}));
vi.mock("openclaw/plugin-sdk/models-provider-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/models-provider-runtime")>()),
  buildPreparedModelsProviderData: callbackMocks.buildModelsProviderData,
}));

type TelegramApiRequest = { method: string; payload: Record<string, unknown> };

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const payload: unknown = JSON.parse((await consumeBuffer(request)).toString("utf8"));
  assert(isRecord(payload), "expected a Bot API request object");
  return payload;
}

function readInlineButtons(markup: unknown): unknown[] {
  const keyboard: unknown = isRecord(markup) ? markup.inline_keyboard : undefined;
  return Array.isArray(keyboard) ? keyboard.flat() : [];
}

function sendJson(response: ServerResponse, result: unknown): void {
  // Same-process model selection can stall past the loopback socket's idle timeout.
  response.writeHead(200, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify({ ok: true, result }));
}

function sendError(res: ServerResponse, code: number, description: string, retryAfter?: number) {
  const parameters = retryAfter === undefined ? undefined : { retry_after: retryAfter };
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: false, error_code: code, description, parameters }));
}

const modelButtons = () =>
  buildModelsKeyboard({ provider: PROVIDER, models: [MODEL], currentPage: 1, totalPages: 1 });

function expectedRichModelConfirmation(model: string) {
  const modelName = { type: "bold", text: `ollama/${model}` };
  const runtime = { type: "bold", text: expect.stringMatching(/\S/) };
  const runtimeNotice = [expect.any(String), "Runtime set to ", runtime, expect.any(String)];
  return {
    blocks: [
      { type: "paragraph", text: ["✅ Model changed to ", modelName] },
      { type: "paragraph", text: runtimeNotice },
    ],
    skip_entity_detection: true,
  };
}

function telegramMessage(message_id: number, content: Record<string, unknown>): Message {
  return {
    message_id,
    date: 1_786_404_800 + (message_id === 100 ? 1 : 0),
    chat: { id: CHAT_ID, type: "private", first_name: "Operator" },
    from: telegramBotInfoForTest,
    ...content,
  };
}

function readSession(storePath: string, sessionKey = SESSION_KEY) {
  return getSessionEntryAsync({ agentId: "main", sessionKey, storePath });
}

async function tapModel(
  bot: Bot,
  data: string | undefined,
  message: Message,
  { updateId = 1, spooled = false } = {},
) {
  const update = {
    update_id: updateId,
    callback_query: {
      id: `loopback-callback-${updateId}`,
      chat_instance: "loopback-chat",
      data,
      from: { id: 9, is_bot: false, first_name: "Operator", username: "operator" },
      message,
    },
  };
  if (!spooled) {
    await bot.handleUpdate(update);
    return { result: undefined };
  }
  const { result } = await runWithTelegramUpdateProcessingFrame(() =>
    runWithTelegramSpooledReplayUpdate(update, () => bot.handleUpdate(update)),
  );
  return { result };
}

async function withApi(
  handler: (method: string, payload: Record<string, unknown>, response: ServerResponse) => void,
  run: (apiRoot: string, requests: TelegramApiRequest[]) => Promise<void>,
) {
  const requests: TelegramApiRequest[] = [];
  const server = createServer((request, response) => {
    void readJsonBody(request)
      .then((payload) => {
        const method = request.url?.split("/").at(-1) ?? "";
        requests.push({ method, payload });
        handler(method, payload, response);
      })
      .catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : new Error(String(error)));
      });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert(address && typeof address !== "string");
    await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    server.close();
    server.closeAllConnections();
    server.unref();
  }
}

function configureRouter(
  apiRoot: string,
  storePath: string,
  options: { steps?: string[]; media?: boolean; models?: string[] } = {},
) {
  const { steps = [], media = false, models = [MODEL] } = options;
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        model: "anthropic/claude-opus-4-6",
        models: {
          "anthropic/claude-opus-4-6": {},
          ...Object.fromEntries(models.map((model) => [`${PROVIDER}/${model}`, {}])),
        },
      },
    },
    channels: { telegram: { apiRoot, botToken: TOKEN, dmPolicy: "open", allowFrom: ["*"] } },
    session: { store: storePath },
  };
  callbackMocks.getRuntimeConfig.mockReturnValue(config);
  callbackMocks.buildModelsProviderData.mockImplementation(async () => {
    steps.push("catalog");
    return {
      byProvider: new Map([
        ["anthropic", new Set(["claude-opus-4-6"])],
        [PROVIDER, new Set(models)],
      ]),
      providers: ["anthropic", PROVIDER],
      resolvedDefault: { provider: "anthropic", model: "claude-opus-4-6" },
      modelNames: new Map<string, string>(),
      modelCatalog: models.map((model) => ({
        provider: PROVIDER,
        id: model,
        name: model,
        api: "ollama" satisfies "ollama",
        contextWindow: 32_768,
        reasoning: true,
      })),
    };
  });
  const noGroupAllow = { entries: [], invalidEntries: [], hasEntries: false, hasWildcard: false };
  const authorization: TelegramHandlerAuthorization = {
    resolveTelegramEventAuthorizationContext: async () => {
      steps.push("context");
      return {
        threadSpec: { scope: "none" },
        storeAllowFrom: [],
        effectiveGroupAllow: noGroupAllow,
        hasGroupAllowOverride: false,
        commandAuthorizedByConfig: false,
        cfg: config,
        telegramCfg: { dmPolicy: "open" },
        dmPolicy: "open",
      };
    },
    authorizeTelegramEventSender: async () => {
      steps.push("sender");
      return true;
    },
    isTelegramModelCallbackAuthorized: async () => {
      steps.push("model");
      return true;
    },
    authorizeInboundMessage: async () => ({ allowed: false }),
  };
  const message: TelegramCallbackMessageRuntime = {
    processMessageWithReplyChain: async () => {
      throw new Error("model callback must not enter generic callback dispatch");
    },
    resolveTelegramSessionState: async () => {
      const sessionKey = media ? `${SESSION_KEY}:media` : SESSION_KEY;
      return {
        agentId: "main",
        bindingMode: { kind: "none" },
        sessionEntry: await readSession(storePath, sessionKey),
        sessionKey,
        storePath,
        model: undefined,
      };
    },
  };
  const bot = new Bot(TOKEN, { botInfo: telegramBotInfoForTest, client: { apiRoot } });
  const router = createTelegramCallbackRouter({
    params: {
      accountId: "default",
      bot,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      shouldSkipUpdate: () => false,
    } as unknown as RegisterTelegramHandlerParams,
    message,
    authorization,
  });
  bot.on("callback_query", (context) => router.route(context));
  return { config, bot };
}

describe("Telegram model callback loopback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearPluginInteractiveHandlers();
    resetTelegramClientOptionsCacheForTests();
    resetPluginRuntimeStateForTest();
  });

  it("browses equivalent routes and selects the retained runtime and an opaque model over HTTP", async () => {
    const stateDir = sessionDirs.make();
    let sentMessage: Message | undefined;
    await withApi(
      (method, payload, response) => {
        if (method === "sendMessage") {
          for (const button of readInlineButtons(payload.reply_markup)) {
            if (
              !isRecord(button) ||
              typeof button.callback_data !== "string" ||
              Buffer.byteLength(button.callback_data, "utf8") > 64
            ) {
              sendError(response, 400, "BUTTON_DATA_INVALID");
              return;
            }
          }
          sentMessage = telegramMessage(88, {
            text: payload.text,
            reply_markup: payload.reply_markup,
          });
          sendJson(response, sentMessage);
        } else if (method === "answerCallbackQuery") {
          sendJson(response, true);
        } else if (method === "editMessageText") {
          sentMessage = telegramMessage(88, {
            text: payload.text,
            reply_markup: payload.reply_markup,
          });
          sendJson(response, sentMessage);
        } else {
          sendError(response, 404, method);
        }
      },
      async (apiRoot, requests) => {
        const storePath = join(stateDir, "sessions.json");
        const callbackSteps: string[] = [];
        const { config, bot } = configureRouter(apiRoot, storePath, { steps: callbackSteps });
        config.agents = {
          defaults: {
            model: "anthropic/claude-opus-4-6",
            models: {
              "anthropic/claude-opus-4-6": { agentRuntime: { id: "claude-cli" } },
              [`${PROVIDER}/${MODEL}`]: {},
            },
          },
        };
        const registry = createEmptyPluginRegistry();
        registry.cliBackends.push({
          pluginId: "anthropic",
          source: "fixture",
          backend: {
            id: "claude-cli",
            modelProvider: "anthropic",
            config: { command: "unused-fixture-cli" },
          },
        });
        setActivePluginRegistry(registry);
        const catalog = [
          { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus" },
          { provider: "claude-cli", id: "claude-opus-4-6", name: "Claude Opus (CLI)" },
          { provider: PROVIDER, id: MODEL, name: MODEL, api: "ollama" as const },
        ];
        // Fix external inventory/auth facts; grouping, callback routing, HTTP and persistence stay real.
        await mockPublishedModelRuntimeForTest({
          config,
          facts: {
            authModes: { "claude-cli": "api_key" },
            modelCatalog: { entries: catalog, routeVariants: catalog },
          },
          paths: { agentDir: join(stateDir, "agent"), workspaceDir: stateDir },
          authStore: {
            version: 1,
            profiles: Object.fromEntries(
              ["anthropic", "claude-cli", PROVIDER].map((provider) => [
                provider,
                { type: "api_key" as const, provider, key: "synthetic-key" },
              ]),
            ),
          },
        });
        const actual = await vi.importActual<
          typeof import("openclaw/plugin-sdk/models-provider-runtime")
        >("openclaw/plugin-sdk/models-provider-runtime");
        callbackMocks.buildModelsProviderData.mockImplementation(async (...args) => {
          callbackSteps.push("catalog");
          return actual.buildPreparedModelsProviderData(...args);
        });
        await sendMessageTelegram(String(CHAT_ID), "Browse models:", {
          cfg: config,
          token: TOKEN,
          buttons: [[{ text: "Browse providers", callback_data: "mdl_prov" }]],
        });

        let updateId = 0;
        const tap = async (data: string) => {
          if (!sentMessage) {
            throw new Error("Expected the sent model keyboard message");
          }
          await tapModel(bot, data, sentMessage, { updateId: ++updateId });
        };
        const renderedButtons = () =>
          sentMessage?.reply_markup?.inline_keyboard
            .flat()
            .filter((button) => "callback_data" in button) ?? [];
        const selectButton = async (
          predicate: (button: ReturnType<typeof renderedButtons>[number]) => boolean,
        ) => {
          const button = renderedButtons().find(predicate);
          assert(button, "expected the requested callback button");
          await tap(button.callback_data);
        };

        await tap("mdl_prov");
        expect(renderedButtons().map((button) => button.text)).toEqual([
          "anthropic (1)",
          "ollama (1)",
        ]);
        await selectButton((button) => button.text === "anthropic (1)");
        await selectButton((button) => button.text.includes("Claude Opus"));
        expect(requests.at(-1)?.payload.text).toContain(
          "Runtime set to <b>claude-cli</b> from configured policy.",
        );
        const defaultEntry = await readSession(storePath);
        expect(defaultEntry).toBeDefined();
        expect(defaultEntry?.modelOverride).toBeUndefined();
        expect(defaultEntry?.agentRuntimeOverride).toBeUndefined();

        await tap("mdl_prov");
        await selectButton((button) => button.text === "ollama (1)");
        const modelButton = renderedButtons().find((button) =>
          button.callback_data.startsWith("mdl1~m:"),
        );
        assert(modelButton, "expected an opaque model callback button");
        expect(modelButton.callback_data).toMatch(/^mdl1~m:[A-Za-z0-9_-]{43}$/);
        expect(Buffer.byteLength(modelButton.callback_data, "utf8")).toBeLessThanOrEqual(64);
        await tap(modelButton.callback_data);

        expect(requests.map(({ method }) => method)).toEqual([
          "sendMessage",
          ...Array.from({ length: 6 }).flatMap(() => ["answerCallbackQuery", "editMessageText"]),
        ]);
        // Compact callbacks cross generic-interactive and model auth; opaque refs skip generic dispatch.
        const compactSteps = ["context", "sender", "model", "model", "catalog"];
        const opaqueSteps = ["context", "sender", "model", "catalog"];
        expect(callbackSteps).toEqual(
          [...Array.from({ length: 5 }, () => compactSteps), opaqueSteps].flat(),
        );
        expect(
          (await listSessionEntriesAsync({ agentId: "main", storePath }))[0]?.entry,
        ).toMatchObject({
          providerOverride: PROVIDER,
          modelOverride: MODEL,
          modelOverrideSource: "user",
          liveModelSwitchPending: true,
        });
        expect(requests.at(-1)?.payload.text).toContain(
          `Model changed to <b>${PROVIDER}/${MODEL}</b>`,
        );
      },
    );
  });

  it("clears stale buttons through the live router when a media callback message can't be edited or deleted", async () => {
    const stateDir = sessionDirs.make();
    const buttons = modelButtons();
    const mediaMessage = telegramMessage(99, {
      photo: [{ file_id: "photo", file_unique_id: "photo-fixture", width: 1, height: 1 }],
      caption: "Select a model:",
      reply_markup: { inline_keyboard: buttons },
    });

    await withApi(
      (method, payload, response) => {
        if (method === "answerCallbackQuery") {
          sendJson(response, true);
        } else if (method === "editMessageText") {
          sendError(response, 400, "Bad Request: there is no text in the message to edit");
        } else if (method === "deleteMessage") {
          sendError(response, 400, "Bad Request: message can't be deleted");
        } else if (method === "editMessageReplyMarkup") {
          sendJson(response, { ...mediaMessage, reply_markup: payload.reply_markup });
        } else if (method === "sendMessage") {
          sendJson(response, telegramMessage(100, { text: payload.text }));
        } else {
          sendError(response, 404, method);
        }
      },
      async (apiRoot, requests) => {
        const storePath = join(stateDir, "sessions.json");
        const { bot } = configureRouter(apiRoot, storePath, { media: true });
        const callbackData = buttons?.[0]?.[0]?.callback_data;
        expect(callbackData).toMatch(/^mdl1~m:[A-Za-z0-9_-]{43}$/);

        await tapModel(bot, callbackData, mediaMessage);

        // Retire the stale controls only after the replacement has been accepted.
        expect(requests.map(({ method }) => method)).toEqual([
          "answerCallbackQuery",
          "editMessageText",
          "sendMessage",
          "deleteMessage",
          "editMessageReplyMarkup",
        ]);
        expect(requests[1]?.payload).not.toHaveProperty("rich_message");
        expect(requests[4]?.payload).toMatchObject({
          chat_id: CHAT_ID,
          message_id: 99,
          reply_markup: { inline_keyboard: [] },
        });
        expect(requests[2]?.payload.text).toContain(`Model changed to <b>${PROVIDER}/${MODEL}</b>`);
      },
    );
  });

  it.each([
    { name: "rich delivery", delivery: "rich", richAfter: true },
    { name: "rich send rejected", delivery: "rich-fallback", richAfter: true },
    { name: "plain picker", delivery: "text", richAfter: false },
    { name: "HTML picker", delivery: "html", richAfter: false },
    { name: "rich enabled after a text send", delivery: "text", richAfter: true },
    { name: "rich disabled after a rich send", delivery: "rich", richAfter: false },
  ])(
    "keeps the delivered picker format across pages and selection ($name)",
    async ({ delivery, richAfter }) => {
      const pickerText = "Browse models:";
      const model = "literal_*[`<&";
      const models = [...Array.from({ length: 8 }, (_, index) => `fixture-${index}`), model];
      const storePath = join(sessionDirs.make(), "sessions.json");
      const rich = delivery === "rich";
      const html = delivery === "html";
      const fellBack = delivery === "rich-fallback";
      let message: Message | undefined;
      await withApi(
        (method, payload, response) => {
          if (method === "answerCallbackQuery") {
            sendJson(response, true);
            return;
          }
          if (method === "sendRichMessage" && fellBack) {
            sendError(response, 400, "Bad Request: RICH_MESSAGE_ENTITIES_INVALID");
            return;
          }
          if (!["sendRichMessage", "sendMessage", "editMessageText"].includes(method)) {
            sendError(response, 404, method);
            return;
          }
          const richContent = payload.rich_message;
          const parsedHtml =
            method === "sendMessage" &&
            html &&
            payload.parse_mode === "HTML" &&
            payload.text === "<b>Browse models:</b>";
          const content = isRecord(richContent)
            ? { rich_message: { blocks: richContent.blocks } }
            : parsedHtml
              ? { text: pickerText, entities: [{ type: "bold", offset: 0, length: 14 }] }
              : { text: payload.text, ...(payload.entities ? { entities: payload.entities } : {}) };
          message = telegramMessage(88, { ...content, reply_markup: payload.reply_markup });
          sendJson(response, message);
        },
        async (apiRoot, requests) => {
          const { bot, config } = configureRouter(apiRoot, storePath, { models });
          const withRichMessages = (richMessages: boolean): OpenClawConfig => ({
            ...config,
            channels: { telegram: { ...config.channels?.telegram, richMessages } },
          });
          await sendMessageTelegram(String(CHAT_ID), html ? "<b>Browse models:</b>" : pickerText, {
            cfg: withRichMessages(rich || fellBack),
            token: TOKEN,
            ...(html ? { textMode: "html" } : {}),
            buttons: [[{ text: "Browse providers", callback_data: "mdl_prov" }]],
          });
          const sendMethods = fellBack
            ? ["sendRichMessage", "sendMessage"]
            : [rich ? "sendRichMessage" : "sendMessage"];
          const returnedRich = rich ? { blocks: expect.any(Array) } : undefined;
          expect(requests.map(({ method }) => method)).toStrictEqual(sendMethods);
          expect(message?.text).toBe(rich ? undefined : pickerText);
          expect(message?.rich_message).toStrictEqual(returnedRich);
          expect(message?.entities).toStrictEqual(
            html ? [{ type: "bold", offset: 0, length: 14 }] : undefined,
          );
          const fallbackPayload = fellBack ? requests.at(-1)?.payload : undefined;
          expect(fallbackPayload?.parse_mode).toBeUndefined();
          expect(fallbackPayload?.entities).toBeUndefined();

          callbackMocks.getRuntimeConfig.mockReturnValue(withRichMessages(richAfter));
          const callbacks = [
            "mdl_prov",
            "mdl_list_ollama_1",
            "mdl_list_ollama_2",
            `mdl_sel_ollama/${model}`,
          ];
          for (const [index, data] of callbacks.entries()) {
            assert(message, "expected the picker message from the previous Bot API response");
            expect(message).toMatchObject({
              reply_markup: {
                inline_keyboard: expect.arrayContaining([
                  expect.arrayContaining([expect.objectContaining({ callback_data: data })]),
                ]),
              },
            });
            const start = requests.length;
            await tapModel(bot, data, message, { updateId: index + 1 });
            expect(requests.slice(start).map(({ method }) => method)).toStrictEqual([
              "answerCallbackQuery",
              "editMessageText",
            ]);
            const payload = requests.at(-1)?.payload;
            const final = index === callbacks.length - 1;
            const pageText =
              index === 0
                ? "Select a provider:"
                : expect.stringContaining("Selecting a model also applies its configured runtime.");
            const page = { type: "paragraph", text: pageText };
            const pageBlocks = index === 0 ? [page] : expect.arrayContaining([page]);
            const richContent = final
              ? expectedRichModelConfirmation(model)
              : { blocks: pageBlocks, skip_entity_detection: true };
            const content = rich
              ? { rich_message: richContent }
              : final
                ? {
                    text: expect.stringContaining(
                      "✅ Model changed to <b>ollama/literal_*[`&lt;&amp;</b>",
                    ),
                    parse_mode: "HTML",
                  }
                : { text: pageText };
            expect(payload).toStrictEqual({
              chat_id: CHAT_ID,
              message_id: 88,
              ...content,
              ...(final ? {} : { reply_markup: { inline_keyboard: expect.any(Array) } }),
            });
          }
        },
      );
    },
  );

  const serverError = "Internal Server Error: retry later";
  it.each([
    { code: 429, description: "Too Many Requests: retry later", retryAfter: 0, failAll: false },
    { code: 500, description: serverError, failAll: false },
    { code: 500, description: serverError, failAll: true },
  ])(
    "handles Telegram $code on a spooled rich confirmation edit (failAll=$failAll)",
    async ({ code, description, retryAfter, failAll }) => {
      const storePath = join(sessionDirs.make(), "sessions.json");
      const buttons = modelButtons();
      const message = telegramMessage(88, {
        rich_message: { blocks: [{ type: "paragraph", text: "Select a model:" }] },
        reply_markup: { inline_keyboard: buttons },
      });
      let edits = 0;
      await withApi(
        (method, payload, response) => {
          if (method === "answerCallbackQuery") {
            sendJson(response, true);
          } else if (method === "editMessageText" && (edits++ === 0 || failAll)) {
            sendError(response, code, description, retryAfter);
          } else if (method === "editMessageText") {
            sendJson(response, telegramMessage(88, { rich_message: payload.rich_message }));
          } else {
            sendError(response, 404, method);
          }
        },
        async (apiRoot, requests) => {
          const { bot } = configureRouter(apiRoot, storePath);
          const applyModel = vi.spyOn(modelSessionRuntime, "applySessionModelSelection");
          const data = buttons[0]?.[0]?.callback_data;
          const processing = await tapModel(bot, data, message, { spooled: true });

          const richMessage = expectedRichModelConfirmation(MODEL);
          const edit = {
            method: "editMessageText",
            payload: { chat_id: CHAT_ID, message_id: 88, rich_message: richMessage },
          };
          expect(requests).toStrictEqual([
            expect.objectContaining({ method: "answerCallbackQuery" }),
            edit,
            ...(code === 500 ? [edit] : []),
          ]);
          expect(processing.result).toBeUndefined();
          expect(applyModel).toHaveBeenCalledOnce();
          expect(await readSession(storePath)).toMatchObject({
            providerOverride: PROVIDER,
            modelOverride: MODEL,
          });
        },
      );
    },
  );

  it.each([
    {
      name: "commands pagination",
      data: "commands_page_1:main",
      expected: { text: expect.any(String), parse_mode: "HTML" },
    },
    {
      name: "plugin callback",
      data: buildTelegramOpaqueCallbackData("fixture:rich-edit"),
      expected: { text: "Updated by plugin" },
    },
  ])("keeps $name text-only on rich messages", async ({ data, expected }) => {
    registerPluginInteractiveHandler("fixture-plugin", {
      channel: "telegram",
      namespace: "fixture",
      handler: async (ctx) => {
        const respond = isRecord(ctx) ? ctx.respond : undefined;
        if (!isRecord(respond) || typeof respond.editMessage !== "function") {
          throw new Error("expected plugin respond.editMessage");
        }
        await respond.editMessage({ text: "Updated by plugin" });
        return { handled: true };
      },
    });
    const message = telegramMessage(88, {
      rich_message: { blocks: [{ type: "paragraph", text: "Commands" }] },
      reply_markup: { inline_keyboard: [[{ text: "Page 1", callback_data: data }]] },
    });
    await withApi(
      (method, payload, response) => {
        const result =
          method === "editMessageText" ? telegramMessage(88, { text: payload.text }) : true;
        sendJson(response, result);
      },
      async (apiRoot, requests) => {
        const { bot } = configureRouter(apiRoot, join(sessionDirs.make(), "sessions.json"));
        await tapModel(bot, data, message);
        expect(requests.map(({ method }) => method)).toStrictEqual([
          "answerCallbackQuery",
          "editMessageText",
        ]);
        expect(requests[1]?.payload).toMatchObject({
          chat_id: CHAT_ID,
          message_id: 88,
          ...expected,
        });
        expect(requests[1]?.payload).not.toHaveProperty("rich_message");
      },
    );
  });
});
