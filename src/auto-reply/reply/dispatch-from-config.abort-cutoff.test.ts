import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MISSING_REPLY_NOTICE_TEXT } from "../../agents/reply-completion.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import { createDispatcher, emptyConfig } from "./dispatch-from-config.shared.test-harness.js";
import * as dispatch from "./dispatch-from-config.test-support.js";
import { clearInlineDirectives } from "./get-reply-directives-utils.js";
import { handleInlineActions } from "./get-reply-inline-actions.js";
import { buildTestCtx } from "./test-ctx.js";
import { createMockTypingController } from "./test-helpers.js";

beforeAll(dispatch.globalBeforeAll0);
beforeEach(() => {
  dispatch.describe0BeforeEach0();
  dispatch.setNoAbort();
});

it.each<{
  name: string;
  message: Partial<MsgContext>;
  cancelled: boolean;
  cutoff?: Pick<SessionEntry, "abortCutoffMessageSid" | "abortCutoffTimestamp">;
}>([
  { name: "cutoff message ID", message: { MessageSid: "42" }, cancelled: true },
  { name: "older timestamp", message: { Timestamp: 999 }, cancelled: true },
  { name: "newer message ID", message: { MessageSid: "43" }, cancelled: false },
  { name: "newer timestamp", message: { Timestamp: 1001 }, cancelled: false },
  ...[
    { name: "older Slack message", sid: "1798063381.123075", cancelled: true },
    { name: "same Slack message", sid: "1798063381.123100", cancelled: true },
    {
      name: "newer Slack message in the same millisecond",
      sid: "1798063381.123200",
      cancelled: false,
    },
  ].map(({ name, sid, cancelled }) => ({
    name,
    message: { MessageSid: sid, Timestamp: 1_798_063_381_123, Provider: "slack", Surface: "slack" },
    cancelled,
    cutoff: {
      abortCutoffMessageSid: "1798063381.123100",
      abortCutoffTimestamp: 1_798_063_381_123,
    },
  })),
])(
  "settles $name without waiving a newer missing reply",
  async ({ message, cancelled, cutoff }) => {
    const channel = message.Provider === "slack" ? "slack" : "discord";
    const sessionKey = `agent:main:${channel}:direct:abort-cutoff`;
    const sessionEntry: SessionEntry = {
      sessionId: "cutoff-session",
      updatedAt: 0,
      abortCutoffMessageSid: "42",
      abortCutoffTimestamp: 1000,
      abortedLastRun: true,
      ...cutoff,
    };
    const typing = createMockTypingController();
    const dispatcher = createDispatcher();
    const continueTurn = vi.fn(async () => undefined);
    const ctx = buildTestCtx({
      Provider: channel,
      Surface: channel,
      SessionKey: sessionKey,
      Body: "queued input",
      CommandBody: "queued input",
      ...message,
    });
    const result = await dispatch.dispatchReplyFromConfig({
      ctx,
      cfg: emptyConfig,
      dispatcher,
      replyResolver: async (inbound, opts) => {
        const inline = await handleInlineActions({
          ctx: inbound,
          sessionCtx: inbound as TemplateContext,
          cfg: emptyConfig,
          agentId: "main",
          sessionKey,
          runtimePolicySessionKey: sessionKey,
          sessionEntry,
          sessionStore: { [sessionKey]: sessionEntry },
          workspaceDir: "/unused",
          isGroup: false,
          opts,
          typing,
          allowTextCommands: false,
          inlineStatusRequested: false,
          command: {
            surface: channel,
            channel,
            channelId: channel,
            ownerList: [],
            senderIsOwner: false,
            isAuthorizedSender: false,
            abortKey: sessionKey,
            rawBodyNormalized: "queued input",
            commandBodyNormalized: "queued input",
          },
          directives: clearInlineDirectives("queued input"),
          cleanedBody: "queued input",
          elevatedEnabled: false,
          elevatedAllowed: false,
          elevatedFailures: [],
          defaultActivation: () => "always",
          resolveModelLevels: async () => ({
            resolvedThinkLevel: undefined,
            resolvedReasoningLevel: "off",
          }),
          resolvedVerboseLevel: undefined,
          resolvedElevatedLevel: "off",
          resolveDefaultThinkingLevel: async () => "off",
          provider: "openai",
          model: "test-model",
          contextTokens: 0,
          abortedLastRun: true,
          sessionScope: "per-sender",
        });
        return inline.kind === "reply" ? inline.reply : continueTurn();
      },
    });

    expect(continueTurn).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    expect(result.deliberateSilentTerminalReply).toBe(cancelled ? true : undefined);
    expect(result.noVisibleReplyFallbackDelivered).toBe(cancelled ? undefined : true);
    if (cancelled) {
      expect(typing.cleanup).toHaveBeenCalledOnce();
      expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
      expect(sessionEntry.abortCutoffMessageSid).toBe(cutoff?.abortCutoffMessageSid ?? "42");
    } else {
      expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith({
        text: MISSING_REPLY_NOTICE_TEXT,
        isError: true,
        isStatusNotice: true,
      });
      expect(sessionEntry.abortCutoffMessageSid).toBeUndefined();
      expect(sessionEntry.abortCutoffTimestamp).toBeUndefined();
    }
  },
);
