import { expect, it, vi } from "vitest";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { createMessageActionRuntimeAuthority } from "./message-action-context.js";
import {
  createGatewayInflightFailure,
  scheduleDeliveredSourceReplyTranscriptMirror,
} from "./message-operation-result.js";
import { makeContext } from "./send.test-support.js";

it.each(["handoff", "authorization"] as const)(
  "preserves the structured channel refusal from %s",
  (source) => {
    const refusal = errorShape(
      ErrorCodes.FORBIDDEN,
      "Channel access was removed. Review the channel access settings.",
      { details: { reason: "CHANNEL_ACCESS_REMOVED" } },
    );
    const cause = new SessionMutationAuthorizationChangedError(refusal);
    const authority = createMessageActionRuntimeAuthority({
      client: null,
      request: { action: "send", params: {} },
      sessionMutationCommitGuard: () => {
        throw cause;
      },
    });
    const result = createGatewayInflightFailure(
      {
        context: makeContext(),
        dedupeKey: undefined,
        channel: "discord",
        err: source === "handoff" ? cause : new Error("Delivery preparation failed"),
      },
      () => authority.authorize(),
    );
    expect(result).toMatchObject({ ok: false, error: refusal });
  },
);

it("does not warn when a final send intentionally targets another chat", async () => {
  const warn = vi.fn();
  const baseContext = makeContext();
  const context = { ...baseContext, logGateway: { ...baseContext.logGateway, warn } };
  await scheduleDeliveredSourceReplyTranscriptMirror({
    context,
    mirror: {
      action: "send",
      channel: "whatsapp",
      actionParams: { target: "+15550002222", message: "WA-OTHER-99" },
      cfg: {},
      accountId: "default",
      currentAccountId: "default",
      sessionKey: "agent:main:whatsapp:direct:+15550001111",
      toolContext: {
        currentChannelProvider: "whatsapp",
        currentChannelId: "+15550001111",
        currentMessagingTarget: "+15550001111",
        currentChatType: "direct",
      },
      sourceReplyFinal: true,
    },
  });
  expect(warn).not.toHaveBeenCalled();
});

it("still warns when an eligible final source reply cannot be mirrored", async () => {
  const warn = vi.fn();
  const baseContext = makeContext();
  const context = { ...baseContext, logGateway: { ...baseContext.logGateway, warn } };
  await scheduleDeliveredSourceReplyTranscriptMirror({
    context,
    mirror: {
      action: "send",
      channel: "whatsapp",
      actionParams: { target: "+15550001111", message: "" },
      cfg: {},
      accountId: "default",
      currentAccountId: "default",
      sessionKey: "agent:main:whatsapp:direct:+15550001111",
      toolContext: {
        currentChannelProvider: "whatsapp",
        currentChannelId: "+15550001111",
        currentMessagingTarget: "+15550001111",
        currentChatType: "direct",
      },
      sourceReplyFinal: true,
    },
  });
  expect(warn).toHaveBeenCalledWith(
    "Final source reply was delivered but could not be mirrored to the chat history.",
    {
      channel: "whatsapp",
      sessionKey: "agent:main:whatsapp:direct:+15550001111",
    },
  );
});
