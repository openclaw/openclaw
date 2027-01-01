import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendText: vi.fn(), sendMedia: vi.fn() }));

// mock-isolation: Record adapter routing without loading Urbit network state.
vi.mock("./channel.runtime.js", () => ({
  tlonRuntimeOutbound: mocks,
}));

import { tlonPlugin } from "./channel.js";

const cfg = {};

it("routes explicit Tlon replies independently of the inherited post", () => {
  const route = expectDefined(tlonPlugin.threading?.resolveReplyTransport, "Tlon reply transport");
  const context = { cfg, to: "chat/~nec/general", threadId: "1.234", currentMessageId: "5678" };
  const active = { threadId: "1234", replyToId: "1234" };
  const explicit = { ...context, replyToIsExplicit: true };
  expect(route({ ...explicit, replyToId: "2.345" })).toEqual({
    threadId: "2345",
    replyToId: "2345",
  });
  expect(route({ ...explicit, replyToId: "5.678" })).toEqual(active);
  expect(route({ ...explicit, replyToCurrent: true })).toEqual(active);
  expect(route({ ...explicit, replyToId: "2.345", replyToCurrent: true })).toEqual({
    threadId: "2345",
    replyToId: "2345",
  });
  expect(route({ ...context, replyToId: "5678" })).toEqual(active);
  expect(route({ ...explicit, threadId: null, replyToId: "2345" })).toEqual({
    threadId: "2345",
    replyToId: "2345",
  });
  expect(route({ cfg, to: "~nec", replyToId: "2345", replyToIsExplicit: true })).toBeNull();
});

it("preserves decimal Tlon reply IDs with leading zeros", () => {
  const select = expectDefined(tlonPlugin.threading?.deliveryThreadIds?.send, "Tlon send root");
  const to = "chat/~nec/general";
  expect(select({ to, replyTo: "001234" })).toBe("1234");
  expect(select({ to, threadId: "1.234", replyTo: "001234" })).toBe("1234");
  for (const replyTo of ["000", "01.234", "001.23", "0".repeat(3) + "1".repeat(40)]) {
    expect(() => select({ to, replyTo })).toThrow(/numeric/);
  }
  expect(select({ to, threadId: "1.234", replyTo: "001235" })).toBe("1235");
});

it("selects a canonical Tlon parent before binding ordinary sends", () => {
  const select = expectDefined(tlonPlugin.threading?.deliveryThreadIds?.send, "Tlon send root");
  const to = "chat/~nec/general";
  expect(select({ to, threadId: "1.234", replyTo: "1234" })).toBe("1234");
  expect(select({ target: "group:~nec/general", replyTo: "1.234" })).toBe("1234");
  expect(select({ to, threadId: 1234 })).toBe("1234");
  expect(select({ to, threadId: null })).toBeUndefined();
  expect(select({ to: "~nec" })).toBeUndefined();
  expect(select({ to, threadId: "1234", replyTo: "2.345" })).toBe("2345");
  expect(() => select({ to, threadId: "1234", replyTo: "1.23" })).toThrow(/numeric/);
  for (const threadId of [
    "",
    " ",
    "1.23",
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    false,
    [1234],
    {},
  ]) {
    expect(() => select({ to, threadId })).toThrow(/numeric/);
  }
});

it("uses the same numeric group post in the command and session route", async () => {
  const operation = expectDefined(tlonPlugin.threading?.operations?.reply, "Tlon thread reply");
  const target = "chat/~nec/general";
  const root = operation.resolveTarget({
    target: "tlon:group:~nec/general",
    threadId: "1.700.000.000.000",
    replyTo: "1700000000000",
  });
  expect(root).toEqual({ target, threadId: "1700000000000" });
  const route = await tlonPlugin.messaging?.resolveOutboundSessionRoute?.({
    cfg,
    agentId: "main",
    ...root,
  });
  expect(route?.threadId).toBe("1700000000000");
  expect(route?.sessionKey).toBe(route?.baseSessionKey);
  expect(() => operation.resolveTarget({ target })).toThrow(/--thread-id/);
  const quoted = await tlonPlugin.messaging?.resolveOutboundSessionRoute?.({
    cfg,
    agentId: "main",
    target,
    threadId: "1234",
    replyToId: "2.345",
  });
  expect(quoted?.threadId).toBe("2345");
  expect(() => operation.resolveTarget({ target, threadId: "12", replyTo: "13" })).toThrow(
    /one numeric/,
  );
  for (const threadId of ["~nec/general", "12.1", "0", "~zod/1700000000000", "../../settings"]) {
    expect(() => operation.resolveTarget({ target, threadId })).toThrow(/post ID/);
  }
});

it.each(["live", "recovery"] as const)("checks Tlon roots before %s delivery", (phase) => {
  const admit = expectDefined(
    tlonPlugin.message?.durableFinal?.admitDeferredDelivery,
    "Tlon delivery admission",
  );
  const accountConfig = { channels: { tlon: { ship: "~zod" } } };
  const check = (to: string, threadId?: string) =>
    admit({ cfg: accountConfig, phase, channel: "tlon", to, threadId });
  for (const [to, valid, malformed] of [
    ["~bus", "~zod/1.234", "~bus/1.23"],
    ["club:0v1.abcde", "~nec/1.234", "~bus/1.23"],
  ] as const) {
    expect(check(to)).toEqual({ status: "allowed" });
    expect(check(to, valid)).toEqual({ status: "allowed" });
    expect(check(to, malformed)).toEqual({
      status: "permanent_rejection",
      reason: expect.stringContaining("root post ID"),
    });
  }
  for (const root of [undefined, "1.234", "1.23"]) {
    expect(check("chat/~nec/general", root)).toEqual({ status: "allowed" });
  }
  expect(check("not/a/target", "1234")).toMatchObject({ status: "permanent_rejection" });
  expect(check("~bus", "~nec/1.234")).toEqual({
    status: "permanent_rejection",
    reason: expect.stringContaining("participant"),
  });
});

it.each(["~bus", "club:0v1.abcde"])("selects a routed Tlon chat root for %s", (to) => {
  const route = expectDefined(tlonPlugin.threading?.resolveReplyTransport, "Tlon reply transport");
  const ctx = {
    cfg,
    to,
    threadId: "~zod/1234",
    currentMessageId: "~bus/5.678",
    replyToIsExplicit: true,
  };
  for (const replyToId of ["~bus/5678", "5678", "5.678"]) {
    expect(route({ ...ctx, replyToId })).toEqual({
      threadId: "~zod/1.234",
      replyToId: "~zod/1.234",
    });
  }
  expect(route({ ...ctx, replyToId: "~bus/9012" })).toEqual({
    threadId: "~bus/9.012",
    replyToId: "~bus/9.012",
  });
  const fresh = { ...ctx, threadId: undefined, replyToId: "~bus/9012" };
  expect(route(fresh)).toEqual({ threadId: "~bus/9.012", replyToId: "~bus/9.012" });
  expect(route({ ...fresh, replyToId: "~bus/1.23" })).toEqual({
    threadId: "~bus/1.23",
    replyToId: "~bus/1.23",
  });
  expect(route({ ...fresh, replyToId: "1.234" })).toBeNull();
  expect(route({ ...fresh, replyToIsExplicit: false })).toBeNull();
  expect(route({ ...fresh, replyToId: "~bus/5678" })).toBeNull();
  expect(route({ ...fresh, replyToCurrent: true })).toEqual(route(fresh));
  expect(route({ ...ctx, replyToId: "~bus/9012", replyToCurrent: true })).toEqual(route(fresh));
  expect(route({ ...fresh, replyToId: "~bus/5678", replyToCurrent: true })).toBeNull();
});

it.each([
  ["tlon:dm/nec", "~nec"],
  ["club:0v1.abcde", "club:0v1.abcde"],
])("retains the chat author and root in %s", async (input, target) => {
  const operation = expectDefined(tlonPlugin.threading?.operations?.reply, "Tlon thread reply");
  const root = operation.resolveTarget({
    target: input,
    threadId: "~nec/1234",
    replyTo: "~nec/1.234",
  });
  expect(root).toEqual({ target, threadId: "~nec/1.234" });
  const route = await tlonPlugin.messaging?.resolveOutboundSessionRoute?.({
    cfg,
    agentId: "main",
    ...root,
  });
  expect(route?.threadId).toBe("~nec/1.234");
  const quoted = await tlonPlugin.messaging?.resolveOutboundSessionRoute?.({
    cfg,
    agentId: "main",
    ...root,
    replyToId: "~zod/5.678",
  });
  expect(quoted?.threadId).toBe(root.threadId);
  expect(quoted?.sessionKey).toBe(route?.sessionKey);
  const select = expectDefined(tlonPlugin.threading?.deliveryThreadIds?.send, "Tlon send root");
  expect(select({ to: target, replyTo: "~nec/1234" })).toBe("~nec/1.234");
  for (const replyTo of ["1.23", "~nec/1.23"]) {
    expect(() => select({ to: target, replyTo })).toThrow(/author/);
  }
  expect(operation.resolveTarget({ target: input, replyTo: "~nec/1234" })).toEqual(root);
  expect(() => select({ to: target, threadId: root.threadId, replyTo: "~zod/5.678" })).toThrow(
    /author/,
  );
  for (const replyToId of ["1234", "~nec/1.234"]) {
    const quote = await tlonPlugin.messaging?.resolveOutboundSessionRoute?.({
      cfg,
      agentId: "main",
      target,
      replyToId,
    });
    expect(quote?.to).toBe("tlon:" + target);
    expect(quote?.threadId).toBeUndefined();
  }
  const inline = expectDefined(tlonPlugin.threading?.resolveAutoThreadId, "Tlon inline reply");
  expect(inline({ cfg, to: target })).toBeUndefined();
  expect(inline({ cfg, to: target, replyToId: "~nec/1.23" })).toBe("~nec/1.23");
  expect(inline({ cfg, to: "not/a/target", replyToId: "~nec/1234" })).toBeUndefined();
  expect(() => select({ to: "not/a/target", replyTo: "~nec/1234" })).toThrow(/Invalid Tlon target/);
  for (const replyTo of ["1234", "1.234"]) {
    expect(select({ to: target, replyTo })).toBeUndefined();
    expect(inline({ cfg, to: target, replyToId: replyTo })).toBeUndefined();
    expect(() => operation.resolveTarget({ target, replyTo })).toThrow(/root post ID/);
  }
  expect(inline({ cfg, to: target, replyToId: "~nec/1234" })).toBe("~nec/1.234");

  expect(() => operation.resolveTarget({ target, threadId: "1234" })).toThrow(/author/);
  expect(() =>
    operation.resolveTarget({ target, threadId: "~nec/1.234", replyTo: "~bus/1234" }),
  ).toThrow(/author/);
});

it("tlon target classification distinguishes ships from group nests", () => {
  expect(tlonPlugin.messaging?.inferTargetChatType?.({ to: "~sampel-palnet" })).toBe("direct");
  expect(tlonPlugin.messaging?.inferTargetChatType?.({ to: "chat/~sampel-palnet/operators" })).toBe(
    "group",
  );
});

it.each([
  ["tlon:dm/sampel-palnet", "direct", "~sampel-palnet", "agent:main:main"],
  [
    "tlon:group:sampel-palnet/operators",
    "group",
    "chat/~sampel-palnet/operators",
    "agent:main:tlon:group:chat/~sampel-palnet/operators",
  ],
  ["tlon:club:0v1.abcde", "group", "club:0v1.abcde", "agent:main:tlon:group:club:0v1.abcde"],
  ["club:0v1.xyz", null, "", ""],
  ["not/a/target", null, "", ""],
] as const)("tlon outbound session routing resolves %s", (target, kind, id, sessionKey) => {
  const resolveOutboundSessionRoute = expectDefined(
    tlonPlugin.messaging?.resolveOutboundSessionRoute,
    "Tlon outbound session routing",
  );
  expect(
    resolveOutboundSessionRoute({ cfg, agentId: "main", accountId: "default", target }),
  ).toStrictEqual(
    kind === null
      ? null
      : {
          sessionKey,
          baseSessionKey: sessionKey,
          recipientSessionExact: true,
          peer: { kind, id },
          chatType: kind,
          from: kind === "group" && !id.startsWith("club:") ? `tlon:group:${id}` : `tlon:${id}`,
          to: `tlon:${id}`,
        },
  );
});

it("preserves reply and thread metadata in the preferred adapter receipt", async () => {
  mocks.sendText.mockReset().mockResolvedValue({
    channel: "tlon",
    messageId: "~zod/1700000000000",
    conversationId: "~nec/general",
  });
  const adapter = expectDefined(tlonPlugin.message, "Tlon message adapter");
  const sendText = expectDefined(adapter.send?.text, "Tlon text sender");
  const params = {
    cfg,
    to: "chat/~nec/general",
    accountId: "default",
    text: "threaded",
    replyToId: "1700000000000",
    threadId: "1700000000000",
  };
  const result = await sendText(params);
  expect(mocks.sendText).toHaveBeenLastCalledWith(params);
  expect(result.receipt.replyToId).toBe("1700000000000");
  expect(result.receipt.threadId).toBe("1700000000000");
});
