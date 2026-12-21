import { clearRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseXPost } from "./api.js";
import { xPlugin } from "./channel.js";
import { sendXDelivery } from "./send.js";
import { normalizeXReplyTarget } from "./target.js";
import { createXTestApi as createXApiClient } from "./test-support/api-client.js";
import { client, config, fixture, post as makePost } from "./test-support/monitor-fixture.js";

vi.mock("./client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client.js")>()),
  getXApi: vi.fn(),
}));
afterEach(() => clearRuntimeConfigSnapshot());

function createReplyFixture(signature = "", failSecondPost = false) {
  const cfg = { ...config, channels: { x: { ...config.channels?.x, replySignature: signature } } };
  fixture({ posts: [], cfg });
  const sent: { text: string; reply: { in_reply_to_tweet_id: string } }[] = [];
  const api = createXApiClient({
    fetch: async (input, init) => {
      if (input.endsWith("/oauth2/token")) {
        return Response.json({ access_token: "access" });
      }
      if (typeof init?.body !== "string") {
        throw new Error("Expected a serialized reply request body");
      }
      sent.push(JSON.parse(init.body));
      return failSecondPost && sent.length === 2
        ? new Response(null, { status: 403 })
        : Response.json({ data: { id: String(100 + sent.length) } });
    },
  });
  client.getXApi.mockResolvedValue(api);
  const send = (
    text: string,
    visibleWorkSessions?: Parameters<typeof sendXDelivery>[0]["visibleWorkSessions"],
  ) => sendXDelivery({ cfg, text, to: "x:90", mention: makePost("90", "10"), visibleWorkSessions });
  return { api, sent, send };
}

describe("X public reply delivery", () => {
  it("validates explicit conversation and post targets before sending", async () => {
    const { sent } = createReplyFixture();
    const reply = xPlugin.threading?.operations?.reply;
    if (!reply) {
      throw new Error("missing X reply operation");
    }
    const target = "https://x.com/writer/status/90";
    expect(reply.resolveTarget({ target })).toEqual({ target: "90" });
    expect(reply.resolveTarget({ target, threadId: "500", replyTo: "x:90" })).toEqual({
      target: "90",
      threadId: "500",
    });
    expect(() => reply.resolveTarget({ target, threadId: "500", replyTo: "91" })).toThrow(
      /one X reply target/,
    );
    expect(() => reply.resolveTarget({ target, threadId: "abc" })).toThrow(/digits/);
    for (const extra of [
      { threadId: "90" },
      { threadId: "600" },
      { replyToId: "91" },
      { mention: makePost("91", "10") },
    ]) {
      await expect(
        sendXDelivery({
          cfg: config,
          to: target,
          text: "ok",
          mention: makePost("90", "10"),
          ...extra,
        }),
      ).rejects.toThrow(/reply target/);
    }
    expect(sent).toEqual([]);
  });

  it("checks X conversation ID syntax before routing a send", () => {
    const select = xPlugin.threading!.deliveryThreadIds!.send!;
    for (const threadId of [
      "",
      "  ",
      "x:500",
      "9".repeat(20),
      5.5,
      Number.MAX_SAFE_INTEGER + 1,
      ["500"],
    ]) {
      expect(() => select({ threadId })).toThrow(/1 to 19 digits/);
    }
    const max = "1234567890123456789";
    expect(select({ threadId: " " + max + " " })).toBe(max);
    expect(select({ threadId: 500 })).toBe("500");
    expect(select({ threadId: null, replyTo: "501" })).toBeUndefined();
    expect(select({ replyTo: "501" })).toBeUndefined();
  });

  it("rejects out-of-range X post and conversation IDs before sending", async () => {
    const { sent } = createReplyFixture();
    const postId = "1234567890123456789";
    const tooLong = postId + "0";
    expect(normalizeXReplyTarget("x:" + postId)).toBe(postId);
    expect(normalizeXReplyTarget("x:" + tooLong)).toBeUndefined();
    expect(normalizeXReplyTarget("https://x.com/writer/status/" + tooLong)).toBeUndefined();
    const params = { cfg: config, to: "x:90", mention: makePost("90", "10"), text: "ok" };
    await expect(sendXDelivery({ ...params, threadId: tooLong })).rejects.toThrow(/digits/);
    await expect(
      sendXDelivery({ ...params, mention: { ...params.mention, conversation_id: tooLong } }),
    ).rejects.toThrow(/conversation/);
    expect(sent).toEqual([]);
  });

  it("validates X conversation IDs in provider responses", () => {
    const post = makePost("90", "10");
    const long = "9".repeat(20);
    expect(parseXPost(post)).toMatchObject({ id: "90", conversation_id: "500" });
    expect(parseXPost({ ...post, id: long })).toBeUndefined();
    expect(parseXPost({ ...post, conversation_id: long })).toBeUndefined();
  });

  it("honors URL and Unicode weights and reserves the signature for the last self-reply", async () => {
    const { api, sent, send } = createReplyFixture("— signed 🦞");
    const url = `https://example.com/sessions/${"a".repeat(300)}`;
    const result = await send("界".repeat(145), [{ sessionKey: "work", url, publicRead: true }]);
    expect(result.receipt.platformMessageIds).toEqual(["101", "102"]);
    expect(result.receipt).toMatchObject({
      threadId: "500",
      replyToId: "90",
      parts: [
        { threadId: "500", replyToId: "90", raw: { target: { kind: "conversation", id: "90" } } },
        { threadId: "500", replyToId: "101", raw: { target: { kind: "conversation", id: "90" } } },
      ],
    });
    expect(sent.map((post) => post.reply.in_reply_to_tweet_id)).toEqual(["90", "101"]);
    expect(sent[0]!.text).toBe("界".repeat(140));
    expect(sent[1]!.text).toBe(`${"界".repeat(5)}\n${url}\n— signed 🦞`);
    expect(await api.spend.status()).toMatchObject({ dayUsd: 0.22, cycleUsd: 0.22 });
  });

  it("reports already-posted ids when a later chunk fails without replaying the first", async () => {
    const { sent, send } = createReplyFixture("", true);
    await expect(send("a".repeat(300))).rejects.toMatchObject({
      code: "CHANNEL_PARTIAL_DELIVERY",
      message:
        "X reply chain failed after one or more posts were sent | X API /2/tweets failed (HTTP 403) | OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED",
      deliveryResult: {
        visibleReplySent: true,
        receipt: { platformMessageIds: ["101"], threadId: "500", replyToId: "90" },
        content: "a".repeat(280),
      },
    });
    expect(sent).toHaveLength(2);
  });

  it.each([
    { label: "punctuation around URLs", value: "(https://example.com/a_(b)).", weight: 26 },
  ])("splits $label only above the 280-character weight limit", async ({ value, weight }) => {
    const { sent, send } = createReplyFixture();
    const prefix = "a".repeat(279 - weight);
    const output = value;
    await send(`${prefix} ${value}`);
    expect(sent.map((post) => post.text)).toEqual([`${prefix} ${output}`]);
    sent.length = 0;
    await send(`${prefix}a ${value}`);
    expect(sent.map((post) => post.text)).toEqual([`${prefix}a`, output]);
  });

  it.each([
    ["https://x.com/maintainer/status/123", "123"],
    ["https://x.com.evil.test/maintainer/status/123", undefined],
  ] as const)("resolves only post targets: %s", (input, expected) => {
    expect(normalizeXReplyTarget(input)).toBe(expected);
  });
});
