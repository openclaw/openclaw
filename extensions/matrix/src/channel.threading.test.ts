import { describe, expect, it } from "vitest";
import { matrixPlugin } from "./channel.js";
import type { CoreConfig } from "./types.js";

describe("matrix message-tool threading", () => {
  const target = "room:!room:example.org";
  const threading = matrixPlugin.threading!;
  const base = { cfg: {} as CoreConfig, to: target };

  it("routes a thread reply to its room and keeps the selected message separate", () => {
    const reply = threading.operations!.reply!;
    expect(reply.action).toBe("send");
    const threadId = "$Root:example.org";
    expect(reply.resolveTarget({ target, threadId, replyTo: "$selected" })).toEqual({
      target,
      threadId,
    });
    const toolContext = { currentChannelId: target, currentThreadTs: threadId };
    expect(threading.resolveAutoThreadId!({ ...base, toolContext })).toBe(threadId);
    expect(
      threading.resolveAutoThreadId!({ ...base, to: "room:!other:example.org", toolContext }),
    ).toBeUndefined();
    expect(() => reply.resolveTarget({ target, threadId, replyTo: "17" })).toThrow("--reply-to");
  });

  it.each([undefined, "", " ", "$", "other", "$bad event", "$" + "é".repeat(128)])(
    "rejects a missing or malformed root %s even with a reply target",
    (threadId) => {
      expect(() =>
        threading.operations!.reply!.resolveTarget({ target, threadId, replyTo: "$child" }),
      ).toThrow("--thread-id");
      const toolContext = { currentChannelId: target, currentThreadTs: threadId };
      expect(threading.resolveAutoThreadId!({ ...base, toolContext })).toBeUndefined();
    },
  );

  it.each(["send", "poll"] as const)("checks Matrix roots before binding %s", (action) => {
    const select = threading.deliveryThreadIds?.[action];
    expect(select?.({ replyTo: "$quote" })).toBeUndefined();
    for (const threadId of [null, "", "  "]) {
      expect(select?.({ threadId, replyTo: "$quote" })).toBeUndefined();
    }
    expect(select?.({ threadId: " $Root ", replyTo: "$quote" })).toBe("$Root");
    for (const threadId of [17, "$", "$" + "é".repeat(128), "!room:example.org", "$bad event"]) {
      expect(() => select?.({ threadId, replyTo: "$quote" })).toThrow("--thread-id");
    }
  });

  it("does not infer a Matrix room thread without an existing thread root", () => {
    const toolContext = { currentChannelId: target };
    expect(threading.resolveAutoThreadId!({ ...base, toolContext })).toBeUndefined();
  });

  it("does not inherit Matrix room threads from another channel provider", () => {
    const toolContext = {
      currentChannelProvider: "slack" as const,
      currentChannelId: target,
      currentThreadTs: "$thread",
    };
    expect(threading.matchesToolContextTarget!({ target, toolContext })).toBe(false);
    expect(threading.resolveAutoThreadId!({ ...base, toolContext })).toBeUndefined();
  });
});
