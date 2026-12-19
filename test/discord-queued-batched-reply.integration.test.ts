import { assert, expect, it, vi } from "vitest";
import { discordPlugin } from "../extensions/discord/api.js";
import { createDiscordLoopbackRest } from "../extensions/discord/test-api.js";
import { resolveFollowupDeliveryPayloads } from "../src/auto-reply/reply/followup-delivery-payloads.js";
import { installRouteReplyFixture } from "../src/auto-reply/reply/route-reply.fixture.test-support.js";
import { routeReply } from "../src/auto-reply/reply/route-reply.js";
import { setActivePluginRegistry } from "../src/plugins/runtime.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";

installRouteReplyFixture();

it("quotes the source only on the first chunk of a queued Discord batch unless explicitly tagged", async () => {
  const id = "223456789012345678";
  const cfg = { channels: { discord: { token: "test-token", maxLinesPerMessage: 5 } } };
  const text = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join("\n");
  const channelId = "323456789012345678";
  const api = await createDiscordLoopbackRest({
    respond: ({ method }) =>
      method === "GET" ? { id: channelId, type: 0 } : { id, channel_id: channelId },
  });
  try {
    vi.stubEnv("DISCORD_API_URL", `${api.rest.options.baseUrl}/api/v10`);
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
    );
    for (const explicit of [false, true]) {
      const [payload] = await resolveFollowupDeliveryPayloads({
        cfg,
        originatingChannel: "discord",
        originatingReplyToMode: "batched",
        originatingReplyThreading: { implicitCurrentMessage: "allow" },
        implicitReplyToId: id,
        payloads: [{ text: explicit ? `[[reply_to:${id}]] ${text}` : text }],
      });
      assert(payload);
      const start = api.requests.length;
      const result = await routeReply({
        cfg,
        channel: "discord",
        to: `channel:${channelId}`,
        currentMessageId: id,
        payload,
        replyKind: "final",
        mirror: false,
      });
      expect(result, result.error).toMatchObject({ ok: true, delivered: true });
      const posts = api.requests.slice(start).filter((r) => r.method === "POST");
      expect(posts.map((r) => JSON.parse(r.body).message_reference?.message_id)).toEqual([
        id,
        explicit ? id : undefined,
      ]);
    }
  } finally {
    await api.close();
  }
});
