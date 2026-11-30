// Sibling module: authored silence on a human surface must not end the turn invisibly.
import { beforeEach, describe, expect, it } from "vitest";
import { resolveReplyCompletion, SILENT_TURN_NOTICE_TEXT } from "../../agents/reply-completion.js";
import type { MsgContext } from "../templating.js";
import type { GetReplyOptions } from "../types.js";
import { createDispatcher, emptyConfig } from "./dispatch-from-config.shared.test-harness.js";
import {
  describe2BeforeEach0,
  dispatchReplyFromConfig,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";
import { buildTestCtx } from "./test-ctx.js";

describe("authored silence on a human surface", () => {
  beforeEach(describe2BeforeEach0);

  it.each(["required", "optional", "blocked"] as const)(
    "preserves the public silence projection for an authoritative %s completion",
    async (completion) => {
      setNoAbort();
      const dispatcher = createDispatcher();
      const result = await dispatchReplyFromConfig({
        ctx: buildTestCtx({ ChatType: "direct" }),
        cfg: emptyConfig,
        dispatcher,
        replyResolver: async (_ctx, opts) => {
          const runState = resolveReplyOperationRunState(opts);
          if (!runState) {
            throw new Error("expected reply operation run state");
          }
          runState.replyCompletion =
            completion === "blocked"
              ? resolveReplyCompletion(
                  runState.replyCompletion?.expectation ?? "required",
                  "blocked",
                )
              : resolveReplyCompletion(completion, "silent");
          return completion === "blocked"
            ? undefined
            : [{ text: "Earlier answer" }, { text: "Unsent confirmation" }];
        },
      });

      // A required human turn that ends in authored silence shows that it finished; the
      // public silence projection (no missing-answer fallback) stays untouched.
      if (completion === "required") {
        expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith({
          text: SILENT_TURN_NOTICE_TEXT,
          isStatusNotice: true,
        });
      } else {
        expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
      }
      expect(result.deliberateSilentTerminalReply).toBe(true);
      expect(result.noVisibleReplyFallbackEligible).toBeUndefined();
      expect(result.noVisibleReplyFallbackDelivered).toBeUndefined();
      expect(result.observedReplyDelivery).toBeUndefined();
    },
  );

  it.each([
    [
      "webchat direct",
      buildTestCtx({
        ChatType: "direct",
        Provider: "webchat",
        Surface: "webchat",
        SessionKey: "agent:main:webchat:direct:user1",
      }),
    ],
    [
      "telegram direct",
      buildTestCtx({
        ChatType: "direct",
        Provider: "telegram",
        Surface: "telegram",
        SessionKey: "agent:main:telegram:direct:user1",
      }),
    ],
  ])("shows a finished-turn marker for authored silence in %s", async (_name, ctx) => {
    setNoAbort();
    const dispatcher = createDispatcher();
    const result = await dispatchReplyFromConfig({
      ctx,
      cfg: emptyConfig,
      dispatcher,
      replyResolver: async (_ctx: MsgContext, opts?: GetReplyOptions) => {
        const runState = resolveReplyOperationRunState(opts);
        if (!runState) {
          throw new Error("expected reply operation run state");
        }
        runState.replyCompletion = resolveReplyCompletion("required", "silent");
        return undefined;
      },
    });

    // The model stayed silent on a human surface: the turn still reports that it ended, and the
    // marker must never read as a missing answer the user should ask for again.
    expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith({
      text: SILENT_TURN_NOTICE_TEXT,
      isStatusNotice: true,
    });
    expect(result.deliberateSilentTerminalReply).toBe(true);
    expect(result.noVisibleReplyFallbackDelivered).toBeUndefined();
  });

  it.each([
    [
      "an unaddressed group room",
      buildTestCtx({
        ChatType: "group",
        Provider: "telegram",
        Surface: "telegram",
        SessionKey: "agent:main:telegram:group:oc_group",
        InboundEventKind: "room_event",
      }),
    ],
    [
      "an internal system event",
      buildTestCtx({
        ChatType: "direct",
        Provider: "telegram",
        Surface: "telegram",
        InputProvenance: { kind: "internal_system", sourceTool: "background-test" },
        InternalTurnSource: "event",
      }),
    ],
    [
      "a non-delivery internal channel",
      buildTestCtx({ ChatType: "direct", Provider: "cron", Surface: "cron" }),
    ],
    [
      "a subagent session",
      buildTestCtx({
        ChatType: "direct",
        Provider: "telegram",
        Surface: "telegram",
        SessionKey: "agent:main:subagent:child-1",
      }),
    ],
    [
      // Host-generated input: the shared reply policy declines it, so a peer send stays silent
      // and the sender reports the peer's silence itself.
      "an inter-session peer send on the internal channel",
      buildTestCtx({
        ChatType: "direct",
        Provider: "webchat",
        Surface: "webchat",
        SessionKey: "agent:main:webchat:direct:user1",
        InputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
      }),
    ],
  ])("keeps authored silence quiet in %s", async (_name, ctx) => {
    setNoAbort();
    const dispatcher = createDispatcher();
    const result = await dispatchReplyFromConfig({
      ctx,
      cfg: emptyConfig,
      dispatcher,
      replyResolver: async (_ctx: MsgContext, opts?: GetReplyOptions) => {
        const runState = resolveReplyOperationRunState(opts);
        if (!runState) {
          throw new Error("expected reply operation run state");
        }
        runState.replyCompletion = resolveReplyCompletion("required", "silent");
        return undefined;
      },
    });

    expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
    expect(result.deliberateSilentTerminalReply).toBe(true);
  });
});
