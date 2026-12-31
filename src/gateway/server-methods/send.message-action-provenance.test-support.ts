import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, type Mock } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import type { dispatchChannelMessageAction } from "../../channels/plugins/message-action-dispatch.js";
import { readSourceReplyProgress } from "../../sessions/session-controller.contracts.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { firstRespondCall, messageActionClientForTests } from "./send.test-helpers.js";
import type { MessageMethodDriver, MessageMethodPlugins } from "./send.test-support.js";

type ProvenanceTestHarness = Pick<MessageMethodDriver, "runMessageActionRequest"> &
  Pick<MessageMethodPlugins, "registerMessageActionPlugin"> & {
    mocks: {
      dispatchChannelMessageAction: Mock<typeof dispatchChannelMessageAction>;
    };
  };

export function registerMessageActionProvenanceTests({
  mocks,
  registerMessageActionPlugin,
  runMessageActionRequest,
}: ProvenanceTestHarness): void {
  it.each([
    "missing context",
    "session mismatch",
    "foreign source-reply agent",
    "expired context",
  ] as const)("validates ingress-issued message action authority: %s", async (failure) => {
    const missing = failure === "missing context";
    if (missing) {
      registerMessageActionPlugin({ id: "whatsapp" });
      mocks.dispatchChannelMessageAction.mockResolvedValueOnce(jsonResult({ ok: true }));
    }
    const sessionKey = "agent:main:whatsapp:direct:alice";
    const { respond } = await runMessageActionRequest(
      {
        channel: "whatsapp",
        action: "react",
        params: { messageId: "wamid.1", emoji: "ok" },
        requesterAccountId: "default",
        requesterSenderId: "forged-sender",
        sessionKey: failure === "session mismatch" ? "agent:main:whatsapp:direct:bob" : sessionKey,
        sessionId: "session-1",
        agentId: "main",
        toolContext: { currentChannelProvider: "whatsapp", currentChannelId: "user:bob" },
        idempotencyKey: `invalid-context-${failure}`,
      },
      messageActionClientForTests(sessionKey, {
        messageActionContext: missing
          ? undefined
          : {
              expiresAtMs: Date.now() + (failure === "expired context" ? -1 : 60_000),
              sessionId: "session-1",
              ...(failure === "foreign source-reply agent"
                ? { sourceReplySessionKey: "agent:other:main" }
                : {}),
              toolContext: { currentChannelProvider: "whatsapp", currentChannelId: "user:alice" },
            },
      }),
    );
    expect(firstRespondCall(respond)[0]).toBe(missing);
    if (missing) {
      expect(mocks.dispatchChannelMessageAction).toHaveBeenCalledWith(
        expect.objectContaining({
          requesterAccountId: undefined,
          requesterSenderId: undefined,
          toolContext: undefined,
        }),
      );
    } else {
      expect(firstRespondCall(respond)[2]?.message).toContain(
        failure === "expired context"
          ? "agent runtime context has expired"
          : "agent runtime identity does not match the requested session",
      );
      expect(mocks.dispatchChannelMessageAction).not.toHaveBeenCalled();
    }
  });

  it("applies Discord's confirmed delete to the owning run before serializing the public ok", async () => {
    const sessionKey = "agent:main:discord:channel:222";
    const sessionId = "gateway-delete-owner";
    const client = messageActionClientForTests(sessionKey);
    const runId = client.internal.agentRuntimeIdentity.operationalRunInstance.runId;
    const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    operation.attachBackend({ kind: "embedded", runId, cancel() {} });
    onTestFinished(() => operation.complete());
    const progress = expectDefined(readSourceReplyProgress(operation), "progress history");
    const channel = "discord";
    const params = { channelId: "222", messageId: "333" };
    const mutation = { ...params, accountId: "work" };
    const text = "visible",
      messageIds = [params.messageId];
    progress.push({ ...mutation, channel, text, normalized: text, messageIds });
    registerMessageActionPlugin({ id: channel, action: "delete" });
    mocks.dispatchChannelMessageAction.mockResolvedValueOnce(
      Object.assign(jsonResult({ ok: true }), {
        [Symbol.for("openclaw.messageAction.appliedMutation")]: mutation,
      }),
    );
    const { respond } = await runMessageActionRequest(
      { channel, action: "delete", sessionKey, sessionId, params },
      client,
    );
    const response = firstRespondCall(respond);
    expect(response.slice(0, 3)).toEqual([true, { ok: true }, undefined]);
    expect(response[3]?.channel).toBe("discord");
    expect(progress).toEqual([]);
  });
}
