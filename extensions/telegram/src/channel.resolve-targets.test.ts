import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createNonExitingRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import { lookupTelegramChatId } from "./api-fetch.js";
import { telegramPlugin } from "./channel.js";
import { queuedChatId, withQueuedRecipient } from "./queued-recipient.js";

vi.mock("./api-fetch.js", () => ({
  lookupTelegramChatId: vi.fn(),
}));

describe("telegram target resolution", () => {
  it("isolates concurrent handle lookups by attempt and sending account", async () => {
    const accountId = "orders";
    const handle = "@pickup_reports";
    await Promise.all(
      ["-100123", "-100456"].map((chatId) =>
        withQueuedRecipient({ accountId, handle, chatId }, async () => {
          await Promise.resolve();
          expect(queuedChatId(accountId, handle)).toBe(chatId);
          expect(queuedChatId("other", handle)).toBeUndefined();
          expect(queuedChatId(accountId, "@other")).toBeUndefined();
        }),
      ),
    );
    expect(queuedChatId(accountId, handle)).toBeUndefined();
  });

  it.each([
    ["@pickup_reports", "-100123"],
    ["pickup_reports", "-100123"],
    ["https://t.me/pickup_reports", "-100123"],
    ["telegram:@pickup_reports:topic:4", "-100123:topic:4"],
    ["tg:@pickup_reports:4", "-100123:4"],
    ["@pickup_reports:direct-topic:4", "-100123:direct-topic:4"],
  ])("resolves %s for conversation comparison without losing its topic", async (to, expected) => {
    const cfg = {
      channels: { telegram: { accounts: { orders: { botToken: "123456:ABC-DEF" } } } },
    };
    const lookup = vi.mocked(lookupTelegramChatId).mockResolvedValue("-100123");
    const resolve = telegramPlugin.messaging?.targetResolver?.resolveConversationTarget;
    expect(await resolve?.({ cfg, accountId: "orders", to })).toMatchObject({ to: expected });
    expect(lookup).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "@pickup_reports", token: "123456:ABC-DEF" }),
    );
  });

  it("skips numeric chats and rejects unconfirmed alias lookups", async () => {
    const cfg = { channels: { telegram: { botToken: "123456:ABC-DEF" } } };
    const lookup = vi
      .mocked(lookupTelegramChatId)
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("invalid");
    const resolve = telegramPlugin.messaging?.targetResolver?.resolveConversationTarget;
    expect(await resolve?.({ cfg, to: "-100123:topic:4" })).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    expect(await resolve?.({ cfg, to: "@pickup_reports" })).toBeUndefined();
    expect(await resolve?.({ cfg, to: "@pickup_reports" })).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("uses configured runtime routing for a channel username lookup", async () => {
    const lookupMock = vi.mocked(lookupTelegramChatId).mockReset();
    lookupMock.mockResolvedValue("-1001234567890");

    const cfg: OpenClawConfig = {
      channels: {
        telegram: {
          botToken: "123456:ABC-DEF",
          proxy: "http://my-proxy",
          apiRoot: "https://my-api-root",
        },
      },
    };

    const resolveTargets = telegramPlugin.resolver?.resolveTargets;
    if (!resolveTargets) {
      throw new Error("expected Telegram target resolver");
    }

    const results = await resolveTargets({
      cfg,
      accountId: "default",
      inputs: ["@testchannel"],
      // Generic target detection classifies @names before Telegram resolves the chat type.
      kind: "user",
      runtime: createNonExitingRuntimeEnv(),
    });

    expect(results).toEqual([
      {
        input: "@testchannel",
        resolved: true,
        id: "-1001234567890",
        name: "@testchannel",
      },
    ]);

    expect(lookupMock).toHaveBeenCalledWith(
      expect.objectContaining({
        proxyUrl: "http://my-proxy",
        apiRoot: "https://my-api-root",
      }),
    );
  });
});
