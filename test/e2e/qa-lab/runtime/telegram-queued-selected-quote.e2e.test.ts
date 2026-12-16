import { withServer, withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, test } from "vitest";
import {
  createQaGatewayChild,
  startQaMockOpenAiServer,
} from "../../../../extensions/qa-lab/api.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  bindTelegramProof,
  createTelegramApi,
  telegramProofChannel,
  telegramGatewayOptions,
  telegramRequestHandler,
  forwardTelegramProvider,
  readTelegramRequest,
  settleTelegramCleanup,
} from "./telegram-gateway.test-support.js";

const chat = { id: -1002468135790, type: "supergroup", title: "Quote check" };
const from = { id: 777, is_bot: false, first_name: "QA" };
const bot = { id: 424242, is_bot: true, first_name: "Probe", username: "quoted_probe_bot" };
const token = String(bot.id) + ":" + "A".repeat(35);
const quote = { text: "selected words", position: 7, is_manual: true };
const timeout = 35_000;

test("compares a Telegram selected quote on idle and queued delivery", async () => {
  const api = createTelegramApi({ token, bot, chat, messageId: (n) => 9000 + n });
  let seq = 100;
  function send(text: string, quoted: boolean) {
    const id = ++seq;
    const date = Math.floor(Date.now() / 1000);
    api.updates.enqueue({
      update_id: id,
      message: {
        message_id: id,
        date,
        from,
        chat,
        text,
        ...(text.startsWith("/followup")
          ? { entities: [{ type: "bot_command", offset: 0, length: 9 }] }
          : {}),
        ...(quoted
          ? {
              reply_to_message: {
                message_id: 50,
                from,
                chat,
                date,
                text: "Before selected words after",
              },
              quote,
            }
          : {}),
      },
    });
  }
  const sends = () => api.calls.filter((x) => x.method === "sendMessage").map((x) => x.body);
  const sent = (text: string) => sends().find((x) => x.text === text);
  const mock = await startQaMockOpenAiServer();
  const owner = createQaGatewayChild();
  const hold = Promise.withResolvers<void>();
  let held = false;
  try {
    await withServer(
      telegramRequestHandler(async (req, res) => {
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        if (!pathname.startsWith("/v1/")) {
          return api.handle(req, res);
        }
        const raw = await readTelegramRequest(req);
        if (pathname.endsWith("/responses") && raw.includes("QUOTE-SLOW") && !held) {
          held = true;
          await hold.promise;
        }
        const reply = await forwardTelegramProvider(req, mock.baseUrl, pathname, raw);
        res.writeHead(reply.status, {
          "content-type": reply.headers.get("content-type") ?? "application/json",
        });
        res.end(await reply.text());
      }),
      async (apiRoot) =>
        withTempDir("telegram-quote-", async (workspace) => {
          await owner.start(
            telegramGatewayOptions({
              workspace,
              apiRoot,
              providerMode: "mock-openai",
              providerBaseUrl: apiRoot + "/v1",
              telegram: telegramProofChannel(apiRoot, token, {
                replyToMode: "all",
                streaming: { mode: "off" },
                groupPolicy: "allowlist",
                groupAllowFrom: ["777"],
                allowFrom: ["777"],
                groups: { "*": { requireMention: false } },
              }),
              messages: { groupChat: { visibleReplies: "automatic" } },
              mutateConfig: bindTelegramProof,
            }),
          );
          try {
            send("Reply exactly: QUOTE-IDLE", true);
            await expect.poll(() => sent("QUOTE-IDLE"), { timeout }).toBeTruthy();
            expect(sent("QUOTE-IDLE")?.reply_parameters).toMatchObject({
              message_id: 50,
              quote: quote.text,
              quote_position: 7,
            });
            send("Reply exactly: QUOTE-SLOW", false);
            await expect.poll(() => held, { timeout }).toBe(true);
            send("/followup Reply exactly: QUOTE-QUEUED", true);
            await expect
              .poll(() => sends().some((x) => String(x.text).includes("queued for a new turn")), {
                timeout,
              })
              .toBe(true);
            hold.resolve();
            await expect.poll(() => sent("QUOTE-QUEUED"), { timeout }).toBeTruthy();
            console.log("SENDS", JSON.stringify(sends()));
            expect(sent("QUOTE-SLOW")).toBeTruthy();
            expect(sent("QUOTE-QUEUED")?.reply_parameters).toMatchObject({
              message_id: 50,
              quote: quote.text,
              quote_position: 7,
            });
          } finally {
            hold.resolve();
            await stopQaGatewayFixture(owner);
            for (const res of api.updates.pendingPolls) {
              res.destroy();
            }
          }
        }),
    );
  } finally {
    hold.resolve();
    await settleTelegramCleanup(
      () => stopQaGatewayFixture(owner),
      () => mock.stop(),
    );
  }
}, 180_000);
