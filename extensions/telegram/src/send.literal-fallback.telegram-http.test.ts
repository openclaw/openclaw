import * as bindings from "openclaw/plugin-sdk/session-binding-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareTelegramConversationFork } from "./conversation-fork.js";
import { sendMessageTelegram } from "./send.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import { freezeTelegramCommandPages } from "./telegram-text-delivery.js";
import type { TelegramTextDeliveryPage } from "./telegram-text-delivery.js";

describe("literal recap fallback over Telegram HTTP", () => {
  const fixture = useTelegramHttpFixture();
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { revoke: false, rich: false },
    { revoke: true, rich: false },
    { revoke: false, rich: true },
  ])(
    "preserves copied code entities after formatting rejection (rich: $rich, revoked: $revoke)",
    async ({ revoke, rich }) => {
      const cfg = {
        channels: { telegram: { ...fixture.cfg.channels.telegram, richMessages: rich } },
      };
      vi.spyOn(bindings.getSessionBindingService(), "getCapabilities").mockReturnValue({
        adapterAvailable: true,
        bindSupported: true,
        unbindSupported: false,
        placements: ["current"],
      });
      const prepared = await prepareTelegramConversationFork({
        cfg,
        accountId: "default",
        source: { conversationId: "-100123:topic:7" },
        isGroup: true,
        senderId: "42",
        assertCurrent() {},
      });
      if (!prepared.ok) {
        throw new Error(prepared.reason);
      }
      const copied = "😀 User: @copied https://example.invalid/a?x=1&y=2 <b>literal</b>\n";
      const recap = prepared.formatRecap!(copied);
      const rejection = rich
        ? "Bad Request: RICH_MESSAGE_TEXT_INVALID"
        : "Bad Request: can't parse entities";
      let current = true;
      fixture.handleRequest = (_method, _fields, response) => {
        if (fixture.requests.length !== 1) {
          return false;
        }
        current = !revoke;
        response.statusCode = 400;
        response.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: rejection,
          }),
        );
        return true;
      };
      const sent = sendMessageTelegram("-100123:topic:89", recap.text!, {
        cfg,
        api: fixture.bot.api,
        linkPreview: false,
        assertPlatformSendAuthorized: () => {
          if (!current) {
            throw new Error("recap authority revoked");
          }
        },
      });
      if (revoke) {
        await expect(sent).rejects.toThrow("recap authority revoked");
        expect(fixture.requests).toHaveLength(1);
        return;
      }
      await sent;
      expect(fixture.requests).toHaveLength(2);
      expect(fixture.requests[0]?.method).toBe(rich ? "sendRichMessage" : "sendMessage");
      if (!rich) {
        expect(fixture.requests[0]?.fields.parse_mode).toBe("HTML");
      }
      // Rich pre blocks omit the fence terminator; legacy HTML retains its newline.
      const fallbackText = copied + (rich ? "" : "\n");
      expect(fixture.requests[1]).toEqual({
        method: "sendMessage",
        fields: {
          chat_id: "-100123",
          message_thread_id: 89,
          text: fallbackText,
          entities: [{ type: "pre", offset: 0, length: fallbackText.length }],
          link_preview_options: { is_disabled: true },
        },
      });
    },
  );

  it("sends authored tg-time as a rich date_time and falls back to its text", async () => {
    const cfg = {
      channels: { telegram: { ...fixture.cfg.channels.telegram, richMessages: true } },
    };
    fixture.rejections.push("Bad Request: RICH_MESSAGE_TEXT_INVALID");
    await sendMessageTelegram(
      "123",
      'Call at <tg-time unix="1647531900" format="t">A &amp;amp; B</tg-time>',
      { cfg, api: fixture.bot.api },
    );
    expect(fixture.requests.map(({ method }) => method)).toEqual([
      "sendRichMessage",
      "sendMessage",
    ]);
    expect(fixture.requests[0]?.fields.rich_message).toEqual({
      blocks: [
        {
          type: "paragraph",
          text: [
            "Call at ",
            { type: "date_time", text: "A &amp; B", unix_time: 1647531900, date_time_format: "t" },
          ],
        },
      ],
    });
    expect(fixture.requests[1]?.fields.text).toBe("Call at A &amp; B");
  });

  it("continues a saved command after Telegram definitively rejects its middle page", async () => {
    const remaining = ["ONE", "TWO", "THREE"].map((plainText) => ({
      plainText,
      sourceText: plainText,
      sourceTextMode: "markdown" as const,
    }));
    fixture.handleRequest = (_method, fields, response) => {
      if (fields.text !== "TWO") {
        return false;
      }
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: "Bad Request: synthetic rejected chunk",
        }),
      );
      return true;
    };
    const outcomes: string[] = [];
    const run = sendMessageTelegram("123", "ONE TWO THREE", {
      cfg: fixture.cfg,
      api: fixture.bot.api,
      preparedText: { remaining, accepted: 0 },
      onDeliveryResult: (result) => {
        outcomes.push(
          result.outcome === "not_sent"
            ? `gap:${result.meta?.telegramSkippedText}`
            : `sent:${result.meta?.telegramDeliveredText}`,
        );
      },
    });
    await expect(run).rejects.toMatchObject({ deliveryResult: { messageIds: ["1", "3"] } });
    expect(outcomes).toEqual(["sent:ONE", "gap:TWO", "sent:THREE"]);
    expect(fixture.requests.map((r) => r.fields.text)).toEqual(["ONE", "TWO", "THREE"]);
  });

  it("resumes only the remaining plain fallback after a rich page was partially accepted", async () => {
    const prefix = "x".repeat(4000),
      tail = "TAIL";
    const text = prefix + tail;
    const first: TelegramTextDeliveryPage = {
      plainText: text,
      sourceText: text,
      sourceTextMode: "markdown",
      literalOnly: true,
      richMessage: { blocks: [{ type: "pre", text }] },
    };
    const cfg = {
      channels: { telegram: { ...fixture.cfg.channels.telegram, richMessages: true } },
    };
    fixture.rejections.push("Bad Request: RICH_MESSAGE_TEXT_INVALID");
    let remaining = freezeTelegramCommandPages([first]);
    const ids: string[] = [];
    const firstPlanFallback = remaining[0]!.fallback!;
    const send: typeof sendMessageTelegram = (to, body, opts) =>
      sendMessageTelegram(to, body, { ...opts, api: fixture.bot.api });
    const run = () => {
      const body = remaining.map((page) => page.plainText).join("\n");
      const deliveryId = "local-command";
      return fixture.telegramOutbound.sendPayload!({
        cfg,
        deps: { telegram: send },
        to: "123",
        text: body,
        deliveryQueueId: deliveryId,
        replyToId: "7",
        replyToMode: "all",
        payload: { text: body },
        preparedText: { remaining, accepted: ids.length },
        onDeliveryResult: async (result) => {
          ids.push(result.messageId);
          if (ids.length === 1) {
            expect(result.meta?.telegramDeliveredText).toBe(prefix);
            remaining = firstPlanFallback.slice(1);
            throw new Error("interrupted after first checkpoint");
          }
          expect(result.meta?.telegramDeliveredText).toBe(tail);
          remaining = [];
        },
      });
    };
    await expect(run()).rejects.toThrow("interrupted after first checkpoint");
    expect(fixture.requests.map((r) => r.method)).toEqual(["sendRichMessage", "sendMessage"]);
    expect(remaining.map((page) => page.plainText)).toEqual([tail]);
    await run();
    const accepted = fixture.requests.slice(1);
    expect(accepted.map((r) => r.fields.text)).toEqual([prefix, tail]);
    expect(accepted.map((r) => r.fields.entities)).toEqual(
      [prefix, tail].map((part) => [{ type: "pre", offset: 0, length: part.length }]),
    );
    expect(ids).toEqual(["2", "3"]);
    expect(remaining).toEqual([]);
  });

  it("keeps ordinary prose fallback free of literal entities", async () => {
    fixture.rejections.push("Bad Request: can't parse entities");
    await sendMessageTelegram("123", "**Read** https://example.invalid", {
      cfg: fixture.cfg,
      api: fixture.bot.api,
    });
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1]?.fields.text).toBe("Read https://example.invalid");
    expect(fixture.requests[1]?.fields).not.toHaveProperty("entities");
    expect(fixture.requests[1]?.fields).not.toHaveProperty("parse_mode");
  });
});
