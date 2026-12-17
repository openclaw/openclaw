import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendText: vi.fn(), sendMedia: vi.fn() }));

// mock-isolation: Record adapter routing without loading Urbit network state.
vi.mock("./channel.runtime.js", () => ({
  tlonRuntimeOutbound: mocks,
}));

import { tlonPlugin } from "./channel.js";

const cfg = {};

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
  expect(() => operation.resolveTarget({ target, threadId: "12", replyTo: "13" })).toThrow(
    /one numeric/,
  );
  for (const threadId of ["~nec/general", "12.1", "0", "~zod/1700000000000", "../../settings"]) {
    expect(() => operation.resolveTarget({ target, threadId })).toThrow(/post ID/);
  }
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
