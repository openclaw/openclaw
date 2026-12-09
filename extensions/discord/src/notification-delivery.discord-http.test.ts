import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiscordLoopbackRest } from "./send.test-harness.js";

let discordPlugin: typeof import("./channel.js").discordPlugin;

// The payload OpenClaw builds for a chat app notification: a linked title, the body, and
// authored fallback text. Session titles are untrusted text, and the link must survive
// query strings.
const title = "Fix *bold* _x_ `code` [a](b) <@1> | end";
const body = "Agent finished. Shipped it.";
const url = "https://claw.example/chat/a(1)?x=1&y=<2>";
const payload = {
  text: [title, body, url].join("\n"),
  presentation: { title, titleUrl: url, blocks: [{ type: "text" as const, text: body }] },
  presentationTextMode: "fallback" as const,
};
const cfg = { channels: { discord: { token: "fixture-token" } } } as OpenClawConfig;

type Refusal = { status: number; code: number };

describe("notification delivery through the Discord adapter", () => {
  let loopback: Awaited<ReturnType<typeof createDiscordLoopbackRest>>;
  let refusal: Refusal | undefined;
  const posts = () => loopback.requests.filter((request) => request.method === "POST");
  const send = () =>
    sendDurableMessageBatch({
      cfg,
      channel: "discord",
      to: "user:123",
      payloads: [payload],
      skipQueue: true,
    });
  const isMessagePost = (request: { method?: string; path?: string }) =>
    request.method === "POST" && request.path?.includes("/messages") === true;

  beforeAll(async () => {
    ({ discordPlugin } = await import("./channel.js"));
  });
  beforeEach(async () => {
    refusal = undefined;
    loopback = await createDiscordLoopbackRest({
      respond: (request) =>
        isMessagePost(request) && refusal
          ? { code: refusal.code, message: "Cannot send messages to this user" }
          : request.path?.includes("/users/@me/channels")
            ? { id: "dm-1", type: 1 }
            : request.method === "GET"
              ? { id: "dm-1", type: 1 }
              : { id: "message-1", channel_id: "dm-1" },
      status: (request) => (isMessagePost(request) && refusal ? refusal.status : 200),
    });
    vi.stubEnv(
      "DISCORD_API_URL",
      `${expectDefined(loopback.rest.options.baseUrl, "loopback base URL")}/api/v10`,
    );
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
    );
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    resetPluginRuntimeStateForTest();
    await loopback.close();
  });

  it("opens the DM and sends a bold linked title with literal text", async () => {
    expect((await send()).status).toBe("sent");

    expect(posts().map((request) => request.path)).toEqual([
      "/api/v10/users/@me/channels",
      "/api/v10/channels/dm-1/messages",
    ]);
    expect(JSON.parse(expectDefined(posts()[0], "DM open").body)).toEqual({ recipient_id: "123" });
    const message = JSON.parse(expectDefined(posts()[1], "message").body) as {
      components: Array<{ components?: Array<{ content?: string }> }>;
    };
    const texts = message.components.flatMap((component) =>
      (component.components ?? []).flatMap((child) => (child.content ? [child.content] : [])),
    );
    expect(texts).toEqual([
      "**[Fix \\*bold\\* \\_x\\_ \\`code\\` \\[a\\]\\(b\\) \\<@1\\> \\| end](<https://claw.example/chat/a(1)?x=1&y=%3C2%3E>)**",
      body,
    ]);
  });

  it.each([
    [
      403,
      RESTJSONErrorCodes.CannotSendMessagesToThisUser,
      "Discord won't let this bot message you. Allow direct messages from members of a server you share with the bot, or unblock it.",
    ],
    [
      403,
      RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds,
      "Discord won't let this bot message you because you don't share a server with it. Join a server the bot is in.",
    ],
  ])("names a %s code %s refusal after one attempt", async (status, code, reason) => {
    refusal = { status, code };

    const outcome = await send();

    expect(outcome.status).toBe("failed");
    expect(loopback.requests.filter(isMessagePost)).toHaveLength(1);
    const error = outcome.status === "failed" ? outcome.error : undefined;
    expect(discordPlugin.messaging!.describeDirectSendFailure!({ cfg, error })).toBe(reason);
  });

  it("names an unknown user when Discord cannot open the DM", async () => {
    await loopback.close();
    loopback = await createDiscordLoopbackRest({
      respond: () => ({ code: RESTJSONErrorCodes.UnknownUser, message: "Unknown User" }),
      status: () => 404,
    });
    vi.stubEnv(
      "DISCORD_API_URL",
      `${expectDefined(loopback.rest.options.baseUrl, "loopback base URL")}/api/v10`,
    );

    const outcome = await send();

    expect(outcome.status).toBe("failed");
    const error = outcome.status === "failed" ? outcome.error : undefined;
    expect(discordPlugin.messaging!.describeDirectSendFailure!({ cfg, error })).toBe(
      "Discord has no user with this ID. Link the numeric Discord user ID.",
    );
  });

  it("does not blame the person for other send failures", async () => {
    refusal = { status: 403, code: RESTJSONErrorCodes.MissingAccess };

    const outcome = await send();

    const error = outcome.status === "failed" ? outcome.error : undefined;
    expect(discordPlugin.messaging!.describeDirectSendFailure!({ cfg, error })).toBeUndefined();
  });

  it("maps linked sender ids to the DM the inbound side reports", () => {
    const messaging = discordPlugin.messaging!;
    for (const senderId of ["123", "user:123", "<@123>", "discord:123"]) {
      expect(messaging.resolveDirectTarget!({ cfg, senderId })).toEqual({
        kind: "direct",
        to: "user:123",
      });
    }
    // A DM reply's origin and the DM target are the same conversation.
    expect(messaging.normalizeTarget!("user:123")).toBe(messaging.normalizeTarget!("discord:123"));
    expect(messaging.normalizeTarget!("channel:123")).not.toBe(
      messaging.normalizeTarget!("user:123"),
    );
    expect(messaging.resolveDirectTarget!({ cfg, senderId: "josh.dev" })).toMatchObject({
      kind: "unreachable",
    });
    expect(
      messaging.resolveDirectTarget!({
        cfg,
        senderId: "pk:3f2a1c4e-0000-4000-8000-000000000000",
      }),
    ).toBeUndefined();
    expect(messaging.resolveDirectTarget!({ cfg, senderId: "channel:123" })).toBeUndefined();
  });
});
