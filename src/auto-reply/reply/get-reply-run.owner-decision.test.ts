import "./get-reply-run.runtime-mocks.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import { runReplyAgent } from "./agent-runner-run.js";
import { runPreparedReply } from "./get-reply-run.js";
import { baseParams, cleanupPreparedReplyFixtures } from "./get-reply-run.test-support.js";

describe("runPreparedReply owner decision", () => {
  afterEach(async () => {
    await cleanupPreparedReplyFixtures();
    controllerTesting.resetSessionControllerForTest();
  });

  it("runs a provided reply operation with the owner decision its commands used", async () => {
    const sessionId = "session-owner-decision";
    const operation = createReplyOperation({
      sessionId,
      sessionKey: "session-key",
      resetTriggered: false,
    });
    const params = baseParams({
      isNewSession: false,
      sessionId,
      opts: { replyOperation: operation } as never,
    });
    // A configured owner whose ingress binding has ended: command auth still names the owner.
    params.command = { ...params.command, senderIsOwner: true };
    bindCommandOwnerAuthority(params.ctx, { isCurrent: () => false });
    try {
      await expect(runPreparedReply(params)).resolves.toEqual({ text: "ok" });
      const call = expectDefined(vi.mocked(runReplyAgent).mock.calls.at(-1)?.[0], "run call");
      expect(call.followupRun.run.senderIsOwner).toBe(true);
    } finally {
      operation.complete();
    }
  });

  it.each([
    ["anthropic", "claude-sonnet-4-6", true],
    ["openai", "gpt-5.6", false],
  ] as const)(
    "gates fallback provenance on primary %s/%s",
    async (primaryProvider, primaryModel, kept) => {
      const sessionEntry = {
        sessionId: "s",
        updatedAt: 1,
        modelOverride: "minimax/m2",
        modelOverrideSource: "auto" as const,
        modelOverrideFallbackOriginProvider: "anthropic",
        modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
      };
      await runPreparedReply(
        baseParams({
          cfg: { agents: { defaults: { model: "openai/gpt-5.6" } } },
          sessionEntry,
          sessionStore: { "session-key": sessionEntry },
          primaryProvider,
          primaryModel,
        }),
      );
      const call = expectDefined(vi.mocked(runReplyAgent).mock.calls.at(-1)?.[0], "run");
      expect(call.followupRun.run.hasSessionModelOverride).toBe(kept);
      expect(call.followupRun.run.hasAutoFallbackProvenance).toBe(kept || undefined);
    },
  );
});
