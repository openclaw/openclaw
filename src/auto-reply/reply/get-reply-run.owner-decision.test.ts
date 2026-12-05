import "./get-reply-run.runtime-mocks.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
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
    { kind: "session event", turnSource: "event", expectedOwners: ["1001"] },
    {
      kind: "progress card refresh",
      turnSource: "progress-card-refresh",
      expectedOwners: ["1001"],
    },
    { kind: "WebChat message", turnSource: undefined, expectedOwners: undefined },
  ] as const)(
    "takes the owner line from the session route only for an internal turn ($kind)",
    async ({ turnSource, expectedOwners }) => {
      // An exec started in a parent's sessions_send turn completes on that turn's WebChat route,
      // whose owner list holds no telegram owner; the prompt keeps the session's owners.
      const params = baseParams({
        isNewSession: false,
        sessionId: "session-event-owner",
        cfg: {
          session: {},
          channels: {},
          agents: { defaults: {} },
          commands: { ownerAllowFrom: ["telegram:1001"] },
        },
        sessionEntry: {
          sessionId: "session-event-owner",
          updatedAt: Date.now(),
          delivery: normalizeSessionDeliveryState({
            context: { channel: "telegram", to: "1001" },
            origin: { provider: "telegram", surface: "telegram", chatType: "direct" },
          }),
        },
      });
      Object.assign(params.ctx, {
        InternalTurnSource: turnSource,
        OriginatingChannel: "webchat",
        Surface: "webchat",
        Provider: "webchat",
      });
      params.command = { ...params.command, surface: "webchat", channel: "webchat", ownerList: [] };

      await runPreparedReply(params);
      const call = expectDefined(vi.mocked(runReplyAgent).mock.calls.at(-1)?.[0], "run call");
      expect(call.followupRun.run.ownerNumbers).toEqual(expectedOwners);
      expect(call.followupRun.run.senderIsOwner).not.toBe(true);
    },
  );
});
