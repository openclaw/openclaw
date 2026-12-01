import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { telegramPlugin } from "../../extensions/telegram/api.js";
import { getOrCreateAccountThrottler } from "../../extensions/telegram/src/account-throttler.js";
import { apiThrottler } from "../../extensions/telegram/src/bot.runtime.js";
import { deliverReplies } from "../../extensions/telegram/src/bot/delivery.js";
import { resetTelegramAccountThrottlersForTest } from "../../extensions/telegram/src/runtime.test-support.js";
import { useTelegramHttpFixture } from "../../extensions/telegram/src/send.telegram-http.test-support.js";
import { sendDurableMessageBatchCore } from "../../src/channels/message/runtime.js";
import { renderPresentationForDelivery } from "../../src/channels/plugins/outbound/presentation-delivery.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { buildNotificationChatPayload } from "../../src/gateway/notification-presentation.js";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../src/plugin-sdk/plugin-test-runtime.js";

// Session titles and summaries are untrusted text; the link must survive query strings.
const payload = buildNotificationChatPayload({
  copy: {
    title: "Fix *bold* _x_ `code` [a](b) & \\ end",
    body: "Compare a<b && c>d. **Shipped** it.",
  },
  url: 'https://claw.example/chat/a(1)?x=1&y="2"',
});

describe("notification delivery through the Telegram adapter", () => {
  const fixture = useTelegramHttpFixture();
  const { requests, rejections } = fixture;
  const messaging = telegramPlugin.messaging!;
  const config = (richMessages = false) =>
    ({
      channels: { telegram: { ...fixture.cfg.channels.telegram, richMessages } },
    }) as OpenClawConfig;
  const send = (cfg: OpenClawConfig) =>
    sendDurableMessageBatchCore({
      cfg,
      channel: "telegram",
      to: "123",
      payloads: [payload],
      skipQueue: true,
    });

  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    getOrCreateAccountThrottler(fixture.cfg.channels.telegram.botToken, () =>
      apiThrottler({ global: {}, group: { maxConcurrent: 1 }, out: { maxConcurrent: 1 } }),
    );
  });
  afterEach(() => {
    resetTelegramAccountThrottlersForTest();
    resetPluginRuntimeStateForTest();
  });

  it("sends a bold linked title with literal text and an intact link", async () => {
    expect((await send(config())).status).toBe("sent");

    expect(requests).toEqual([
      {
        method: "sendMessage",
        fields: {
          chat_id: "123",
          parse_mode: "HTML",
          text: [
            '<a href="https://claw.example/chat/a(1)?x=1&amp;y=%222%22"><b>Fix *bold* _x_ `code` [a](b) &amp; \\ end</b></a>',
            "Compare a&lt;b &amp;&amp; c&gt;d. <b>Shipped</b> it.",
          ].join("\n\n"),
        },
      },
    ]);
  });

  it("sends the same title as a rich message link", async () => {
    expect((await send(config(true))).status).toBe("sent");

    expect(requests.map(({ method }) => method)).toEqual(["sendRichMessage"]);
    const richMessage = requests[0]?.fields.rich_message as { blocks: unknown[] };
    expect(richMessage.blocks[0]).toEqual({
      type: "paragraph",
      text: {
        type: "bold",
        text: {
          type: "url",
          text: "Fix *bold* _x_ `code` [a](b) & \\ end",
          url: "https://claw.example/chat/a(1)?x=1&y=%222%22",
        },
      },
    });
  });

  it("escapes the title as HTML when the send uses HTML text", async () => {
    const cfg = config();
    const outbound = telegramPlugin.outbound!;
    const formatting = { parseMode: "HTML" as const };
    const rendered = await renderPresentationForDelivery(
      {
        presentationCapabilities: outbound.resolvePresentationCapabilities!({ cfg, formatting }),
        renderPresentation: async (adapted, sourcePresentation) =>
          await outbound.renderPresentation!({
            payload: adapted,
            presentation: adapted.presentation!,
            sourcePresentation,
            ctx: { cfg, to: "123", text: adapted.text ?? "", payload: adapted, formatting },
          }),
      },
      payload,
    );
    expect(rendered.text?.split("\n\n")[0]).toBe(
      '<b><a href="https://claw.example/chat/a(1)?x=1&amp;y=&quot;2&quot;">Fix *bold* _x_ `code` [a](b) &amp; \\ end</a></b>',
    );
  });

  it("keeps an HTML link when the reply funnel sends HTML text", async () => {
    await deliverReplies({
      cfg: config(),
      bot: fixture.bot,
      chatId: "123",
      token: fixture.cfg.channels.telegram.botToken,
      runtime: fixture.runtime,
      // A presentation-only reply: its text comes from the rendered presentation.
      replies: [{ presentation: payload.presentation }],
      replyToMode: "off",
      textLimit: 4000,
      textMode: "html",
    } as never);

    expect(requests.map(({ method }) => method)).toEqual(["sendMessage"]);
    expect(requests[0]?.fields).toMatchObject({ parse_mode: "HTML" });
    expect(String(requests[0]?.fields.text).split("\n\n")[0]).toBe(
      '<b><a href="https://claw.example/chat/a(1)?x=1&amp;y=&quot;2&quot;">Fix *bold* _x_ `code` [a](b) &amp; \\ end</a></b>',
    );
  });

  it.each([
    [
      403,
      "Forbidden: bot can't initiate conversation with a user",
      "Telegram won't let this bot message you until you open it in Telegram and press Start.",
    ],
    [
      400,
      "Bad Request: chat not found",
      "Telegram won't let this bot message you until you open it in Telegram and press Start.",
    ],
    [
      403,
      "Forbidden: bot was blocked by the user",
      "You blocked this Telegram bot. Unblock it in Telegram to get notifications here.",
    ],
    [403, "Forbidden: user is deactivated", "This Telegram account is deactivated."],
  ])("names a %s %s refusal after one attempt", async (code, description, reason) => {
    rejections.push({ error_code: code, description });
    const cfg = config();

    const outcome = await send(cfg);

    expect(outcome.status).toBe("failed");
    expect(requests).toHaveLength(1);
    const error = outcome.status === "failed" ? outcome.error : undefined;
    expect(messaging.describeDirectSendFailure!({ cfg, accountId: "default", error })).toBe(reason);
  });

  it("does not blame the person for other send failures", async () => {
    rejections.push({ error_code: 400, description: "Bad Request: message is too long" });
    const cfg = config();

    const outcome = await send(cfg);

    const error = outcome.status === "failed" ? outcome.error : undefined;
    expect(messaging.describeDirectSendFailure!({ cfg, error })).toBeUndefined();
  });

  it("maps linked sender ids to the DM the inbound side reports", () => {
    const cfg = config();
    for (const senderId of ["123", "tg:123", "telegram:123"]) {
      expect(messaging.resolveDirectTarget!({ cfg, senderId })).toEqual({
        kind: "direct",
        to: "123",
      });
    }
    // A DM reply's origin and the DM target are the same conversation.
    expect(messaging.normalizeTarget!("telegram:123")).toBe(messaging.normalizeTarget!("123"));
    expect(messaging.normalizeTarget!("telegram:-1001:topic:123")).not.toBe(
      messaging.normalizeTarget!("123"),
    );
    expect(messaging.resolveDirectTarget!({ cfg, senderId: "@alice_bot" })).toEqual({
      kind: "unreachable",
      reason:
        "Telegram bots cannot open a DM with @alice_bot by username; use the numeric user id.",
    });
    expect(messaging.resolveDirectTarget!({ cfg, senderId: "-1001" })).toBeUndefined();
  });
});
