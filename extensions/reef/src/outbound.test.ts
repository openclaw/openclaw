import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalBytes, PipelineError, REEF_MAX_PLAINTEXT_BYTES } from "../protocol/index.js";
import { ReefMessageFlow } from "./flow.js";
import { allow, createFlow, resetFlowStoresForTests } from "./flow.test-helpers.js";
import { reefMessageAdapter, reefOutboundAdapter } from "./outbound.js";
import { createReefRuntimeAuthority, getActiveReef } from "./runtime.js";

function createDispatchingFlowSend(afterDispatch: () => string) {
  return vi.fn(
    async (
      _peer: string,
      _text: string,
      context: { onPlatformSendDispatch?: () => Promise<void> },
    ) => {
      await context.onPlatformSendDispatch?.();
      return afterDispatch();
    },
  );
}

const message = { cfg: {}, to: "reef:Alice", text: "hello" };
const messageId = "01JZ0000000000000000000200";
const replyToId = "01JZ0000000000000000000199";
const threadId = "01JZ0000000000000000000198";

afterEach(resetFlowStoresForTests);

describe("reefOutboundAdapter", () => {
  it("removes internal tool text while preserving user-visible examples", () => {
    const sanitize = (text: string) =>
      reefOutboundAdapter.sanitizeText!({ text, payload: { text } });
    const fenced = ["```xml", '<tool_call>{"name":"exec"}</tool_call>', "```"].join("\n");

    expect(sanitize("Done.\n⚠️ 🛠️ `search repos (agent)` failed")).toBe("Done.");
    expect(sanitize('<tool_call>{"name":"exec"}</tool_call>Message sent.')).toBe("Message sent.");
    expect(sanitize(fenced)).toBe(fenced);
  });

  it("keeps a quoted envelope at the top level when the root is absent", async () => {
    const send = createDispatchingFlowSend(() => messageId);
    createReefRuntimeAuthority().activate({ flow: { send }, friends: {}, reviews: {} } as never);
    const result = await reefMessageAdapter.send.text({
      ...message,
      accountId: "default",
      replyToId,
      preparedMessageId: messageId,
    });
    expect(result).toMatchObject({ receipt: { replyToId } });
    expect(result).not.toHaveProperty("receipt.threadId");
    expect(send.mock.calls[0]?.[2]).toMatchObject({ replyTo: replyToId });
    expect(send.mock.calls[0]?.[2]).not.toHaveProperty("thread");
  });

  it.each(["outbound", "message"] as const)(
    "normalizes and marks %s dispatch before I/O",
    async (adapter) => {
      const order: string[] = [];
      const send = createDispatchingFlowSend(() => {
        order.push("send");
        return messageId;
      });
      createReefRuntimeAuthority().activate({ flow: { send }, friends: {}, reviews: {} } as never);
      const params = {
        ...message,
        accountId: "default",
        threadId,
        replyToId,
        preparedMessageId: messageId,
        onPlatformSendDispatch: async () => {
          order.push("dispatch");
        },
      };
      const result = await (adapter === "outbound"
        ? reefOutboundAdapter.sendText!(params as never)
        : reefMessageAdapter.send.text(params));
      if (adapter === "outbound") {
        expect(result).toEqual({
          channel: "reef",
          messageId,
          target: { kind: "chat", id: "alice" },
          toJid: "reef:alice",
          receipt: expect.any(Object),
        });
      }
      expect(result).toMatchObject({
        messageId,
        receipt: {
          platformMessageIds: [messageId],
          threadId,
          replyToId,
          parts: [{ platformMessageId: messageId, threadId, replyToId, kind: "text" }],
        },
      });
      expect(order).toEqual(["dispatch", "send"]);
      expect(send).toHaveBeenCalledWith("alice", "hello", {
        thread: threadId,
        replyTo: replyToId,
        messageId,
        onPlatformSendDispatch: expect.any(Function),
      });
    },
  );

  it("revokes a borrowed encrypted flow before a paused guard reaches the replaced relay", async () => {
    const guardEntered = createDeferred<void>();
    const guardPaused = createDeferred<void>();
    const firstAuthority = createReefRuntimeAuthority();
    const { flow: original, classifier, relay } = await createFlow();
    classifier.classify.mockImplementation(async () => {
      guardEntered.resolve();
      await guardPaused.promise;
      return allow;
    });
    const flow = new ReefMessageFlow({
      ...original.options,
      authoritySignal: firstAuthority.signal,
    });
    firstAuthority.activate({ flow, friends: {}, reviews: {} } as never);
    const stale = reefMessageAdapter.send
      .text({ cfg: {}, to: "reef:alice", text: "stale" })
      .catch((error: unknown) => error);
    const replacementAuthority = createReefRuntimeAuthority();
    try {
      await Promise.race([guardEntered.promise, stale]);
      expect(classifier.classify).toHaveBeenCalledOnce();

      const replacement = { flow: {}, friends: {}, reviews: {} } as never;
      replacementAuthority.activate(replacement);
      guardPaused.resolve();
      const staleResult = await stale;

      expect(relay.sendEnvelope).not.toHaveBeenCalled();
      expect(staleResult).toBeInstanceOf(PlatformMessageNotDispatchedError);
      expect(getActiveReef()).toBe(replacement);
    } finally {
      replacementAuthority.release();
      firstAuthority.release();
      guardPaused.resolve();
      await stale;
    }
  });

  it("terminally rejects unapproved Reef peers", async () => {
    const { flow, trusted } = await createFlow();
    await trusted.remove("alice");
    const authority = createReefRuntimeAuthority();
    authority.activate({ flow, friends: {}, reviews: {} } as never);
    try {
      const error = await reefMessageAdapter.send.text(message).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(PlatformMessageNotDispatchedError);
      expect(error).toMatchObject({
        cause: {
          name: "ReefOutboundRejectedError",
          message: expect.stringContaining("not approved"),
        },
        retryable: false,
      });
    } finally {
      authority.release();
    }
  });

  it("keeps guard availability failures retryable before dispatch", async () => {
    const cause = new PipelineError("guard", "guard unavailable", {
      ...allow,
      decision: "deny",
      category: "guard_failure",
    });
    const send = vi.fn(async () => {
      throw cause;
    });
    createReefRuntimeAuthority().activate({ flow: { send }, friends: {}, reviews: {} } as never);

    const error = await reefMessageAdapter.send.text(message).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlatformMessageNotDispatchedError);
    expect(error).toMatchObject({ cause, retryable: true });
  });

  it("keeps published dispatch ambiguous when account authority closes", async () => {
    const cause = new Error("relay outcome unknown");
    const authority = createReefRuntimeAuthority();
    const send = createDispatchingFlowSend(() => {
      throw cause;
    });
    const onPlatformSendDispatch = vi.fn(async () => authority.release());
    authority.activate({ flow: { send }, friends: {}, reviews: {} } as never);

    const error = await reefMessageAdapter.send
      .text({
        ...message,
        onPlatformSendDispatch,
      })
      .catch((caught: unknown) => caught);

    expect(onPlatformSendDispatch).toHaveBeenCalledOnce();
    expect(error).toBe(cause);
  });

  it.each([42, "", "thread:123"])(
    "rejects an invalid thread root %j before preparation or dispatch",
    async (invalid) => {
      const input = { ...message, accountId: "default", threadId: invalid };
      expect(() => reefOutboundAdapter.prepareConversationTurnMessageId!(input)).toThrow(/ULIDs/);
      await expect(reefOutboundAdapter.sendText!(input)).rejects.toMatchObject({
        message: expect.stringContaining("ULIDs"),
        retryable: false,
      });
    },
  );

  it("prepares a protocol-valid id without requiring an active Gateway runtime", () => {
    expect(reefOutboundAdapter.prepareConversationTurnMessageId!(message)).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{26}$/u,
    );
  });

  it("permanently rejects correlated text enlarged after its initial preflight", async () => {
    const rawText = "x".repeat(REEF_MAX_PLAINTEXT_BYTES - 256);
    const preparedMessageId = reefOutboundAdapter.prepareConversationTurnMessageId!({
      ...message,
      text: rawText,
    });
    const send = vi.fn(async () => messageId);
    createReefRuntimeAuthority().activate({ flow: { send }, friends: {}, reviews: {} } as never);

    const error = await reefOutboundAdapter.sendText!({
      ...message,
      accountId: "default",
      text: `${"p".repeat(512)} ${rawText}`,
      preparedMessageId,
    } as never).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlatformMessageNotDispatchedError);
    expect(error).toMatchObject({
      message: expect.stringContaining("atomic message limit"),
      retryable: false,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("chunks ordinary text by canonical plaintext bytes", () => {
    const text = `${"a".repeat(40_000)}${"🦞".repeat(10_000)}`;
    const chunks = reefOutboundAdapter.chunker!(text, REEF_MAX_PLAINTEXT_BYTES);

    expect(chunks.join("")).toBe(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(
        canonicalBytes({
          text: chunk,
          replyTo: "0".repeat(26),
          thread: "0".repeat(26),
        }).length,
      ).toBeLessThanOrEqual(REEF_MAX_PLAINTEXT_BYTES);
    }
  });
});
