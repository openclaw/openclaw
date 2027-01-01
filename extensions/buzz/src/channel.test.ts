import { describe, expect, it } from "vitest";
import { buzzSetupPlugin } from "../setup-plugin-api.js";
import { buzzPlugin } from "./channel.js";

describe("Buzz channel guidance", () => {
  it("keeps the room, thread root and immediate parent separate", () => {
    const reply = buzzPlugin.threading!.operations!.reply!;
    const target = "Builds";
    const threadId = "a".repeat(64);
    const replyTo = "b".repeat(64);
    expect(reply.action).toBe("send");
    expect(reply.resolveTarget({ target, threadId, replyTo })).toEqual({ target, threadId });
    expect(() => reply.resolveTarget({ target, replyTo })).toThrow(/--thread-id/);
    expect(() =>
      reply.resolveTarget({ target, threadId: "64f4debf-e7af-438c-8dcd-d6fbbe77405d" }),
    ).toThrow(/Buzz event ID/);
    expect(() => reply.resolveTarget({ target, threadId, replyTo: "not-an-id" })).toThrow(
      /Buzz event ID/,
    );
  });

  it.each([
    ["runtime", buzzPlugin],
    ["setup", buzzSetupPlugin],
  ] as const)("%s opts into isolated named-account reloads", (_surface, plugin) => {
    expect(plugin.reload).toEqual({
      configPrefixes: ["channels.buzz"],
      accountScopedRestart: true,
    });
  });

  it.each([
    {
      label: "automatic off",
      replyDelivery: { replyToMode: "off" as const },
      explicit: false,
      expected: { threadId: null, replyToId: null },
    },
    {
      label: "automatic all",
      replyDelivery: { replyToMode: "all" as const },
      explicit: false,
      expected: { threadId: "thread-root", replyToId: "thread-root" },
    },
    {
      label: "implicit message tool",
      replyDelivery: undefined,
      explicit: false,
      expected: { threadId: "thread-root", replyToId: "thread-root" },
    },
    {
      label: "explicit child",
      replyDelivery: undefined,
      explicit: true,
      expected: { threadId: "thread-root", replyToId: "requested-parent" },
    },
  ])("routes $label replies at the intended depth", ({ replyDelivery, explicit, expected }) => {
    const original = { threadId: "thread-root", replyToId: "requested-parent" };
    const transport =
      buzzPlugin.threading?.resolveReplyTransport?.({
        cfg: {},
        ...original,
        replyToIsExplicit: explicit,
        replyDelivery,
      }) ?? original;
    expect(transport).toEqual(expected);
  });
  it("advertises directory room targets and native mention syntax", () => {
    const hints = buzzPlugin.agentPrompt?.messageToolHints?.({} as never) ?? [];

    expect(hints).toContain(
      "- Buzz targets: use a configured room UUID, `buzz:<ROOM_UUID>`, or a unique current room name. Use the UUID when room names are ambiguous.",
    );
    expect(hints).toContain(
      "- Buzz mentions: write a unique current room member as `@Display Name`. For an explicit identity, include `nostr:npub...`; the public key must belong to the target room. Any unresolved or ambiguous label needs an explicit identity for every intended member.",
    );
    expect(buzzPlugin.messaging?.targetResolver?.hint).toBe("<room UUID|configured room name>");
  });

  it("validates both Buzz references before binding a send", () => {
    const send = buzzPlugin.threading!.deliveryThreadIds!.send!;
    const threadId = "a".repeat(64);
    expect(send({ threadId, replyTo: "b".repeat(64) })).toBe(threadId);
    expect(() => send({ threadId: " ", replyTo: threadId })).toThrow(/Buzz event ID/);
    expect(() => send({ threadId, replyTo: 42 })).toThrow(/Buzz event ID/);
    expect(() => send({ threadId: Array.from(threadId) })).toThrow(/Buzz event ID/);
  });

  it("rejects a malformed explicit Buzz reference even with a valid sibling", async () => {
    const route = buzzPlugin.messaging!.resolveOutboundSessionRoute!;
    const args = { cfg: {}, agentId: "main", target: "64f4debf-e7af-438c-8dcd-d6fbbe77405d" };
    const root = "a".repeat(64);
    await expect(async () => route({ ...args, threadId: root, replyToId: "bad" })).rejects.toThrow(
      /Buzz event ID/,
    );
    await expect(async () => route({ ...args, threadId: " ", replyToId: root })).rejects.toThrow(
      /Buzz event ID/,
    );
  });

  it("rejects a malformed recovered Buzz root only when selected", async () => {
    const route = buzzPlugin.messaging!.resolveOutboundSessionRoute!;
    const args = { cfg: {}, agentId: "main", target: "64f4debf-e7af-438c-8dcd-d6fbbe77405d" };
    const base = await route(args);
    const currentSessionKey = `${base!.baseSessionKey}:thread:bad`;
    await expect(async () => route({ ...args, currentSessionKey })).rejects.toThrow(
      /Buzz event ID/,
    );
    const threadId = "a".repeat(64);
    expect((await route({ ...args, currentSessionKey, threadId }))?.threadId).toBe(threadId);
  });

  it("routes a nested reply by the same root as its native tags", async () => {
    const target = "64f4debf-e7af-438c-8dcd-d6fbbe77405d";
    const replyToId = "b".repeat(64);
    const threadId = "a".repeat(64);
    const route = buzzPlugin.messaging!.resolveOutboundSessionRoute!;
    const args = { cfg: {}, agentId: "main", target, replyToId };
    const nested = await route({ ...args, threadId });
    expect(nested?.threadId).toBe(threadId);
    expect(nested?.sessionKey).toContain(`:thread:${threadId}`);
    expect((await route(args))?.threadId).toBe(replyToId);
  });

  it("resolves Buzz reply sessions without treating the thread as part of the room UUID", () => {
    const roomId = "64f4debf-e7af-438c-8dcd-d6fbbe77405d";
    const threadId = "584e8d00bab48310ea80ff5f62550f824242bbc333fc4c259d7ae80be025c8aa";

    expect(
      buzzPlugin.messaging?.resolveSessionConversation?.({
        kind: "group",
        rawId: `buzz:${roomId}:thread:${threadId}`,
      }),
    ).toEqual({
      id: roomId,
      threadId,
      baseConversationId: roomId,
      parentConversationCandidates: [roomId],
    });
  });
});
