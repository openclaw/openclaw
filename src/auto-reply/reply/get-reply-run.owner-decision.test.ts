import "./get-reply-run.runtime-mocks.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import { runReplyAgent } from "./agent-runner-run.js";
import * as loaders from "./get-reply-run-helpers.js";
import { runPreparedReply } from "./get-reply-run.js";
import {
  baseParams,
  cleanupPreparedReplyFixtures,
  createPreparedReplyTurn,
} from "./get-reply-run.test-support.js";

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

  it("stops WebChat without waiting for the shared reply runner", async ({ signal }) => {
    const sessionId = "webchat-startup";
    const operation = createReplyOperation({
      sessionId,
      sessionKey: "session-key",
      resetTriggered: false,
    });
    const entered = createDeferred();
    const ready = createDeferred();
    using _ = vi.spyOn(loaders, "loadAgentRunnerRuntime").mockImplementationOnce(async () => {
      entered.resolve();
      await ready.promise;
      return { runReplyAgent };
    });
    const turn = runPreparedReply(
      baseParams({
        ...createPreparedReplyTurn("hello", {
          Provider: "webchat",
          Surface: "webchat",
          ChatType: "direct",
        }),
        sessionId,
        opts: { replyOperation: operation, abortSignal: operation.abortSignal },
      }),
    );
    try {
      await withinTest(
        awaitGateBeforeSettlement(entered.promise, turn, "Runner not requested"),
        signal,
      );
      operation.abortByUser();
      await expect(withinTest(turn, signal)).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      ready.resolve();
      await turn.catch(() => {});
      operation.complete();
    }
  });
});
