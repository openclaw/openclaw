import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import type { executeAgentTurn } from "../../auto-reply/reply/agent-runner-execution.js";
import { SessionTranscriptProjectionUnavailableError } from "../../config/sessions/session-transcript-projection-error.js";
import * as skillSelection from "../../skills/library/selection.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  dispatchInboundMessageMock,
  gatewayReplyMock,
  installGatewayTestHooks,
} from "../test-helpers.js";
import { successfulChatTurn } from "./chat-send-authority.test-support.js";
import { handleTrustedInternalChatSend } from "./chat-send-handler.js";
import {
  setClientProfile,
  useBrowserFollowupFixture,
} from "./chat-send-pending-inputs.test-support.js";
import type { RespondFn } from "./types.js";

const runtime = vi.hoisted(() => ({ execute: vi.fn<typeof executeAgentTurn>() }));

vi.mock("../../auto-reply/reply/agent-runner-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/agent-runner-execution.js")>()),
  executeAgentTurn: runtime.execute,
}));

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture({ gatewayScope: true });

it("settles internal run registration before ACK and dispatch", async ({ signal }) => {
  const fixture = await createFixture({ active: false });
  const registrationGate = createEnteredGate();
  const respond = vi.fn<RespondFn>();
  const release = vi.fn();
  const sending = fixture.send(respond, undefined, fixture.params, (request) =>
    handleTrustedInternalChatSend(
      {
        ...request,
      },
      undefined,
      {
        beforeDispatch: async ({ runId }) => {
          expect(runId).toBe(fixture.params.idempotencyKey);
          await registrationGate.hold();
          return release;
        },
      },
    ),
  );
  try {
    await registrationGate.waitForEntry(
      sending,
      "chat.send returned before awaiting run registration",
      signal,
    );
    expect(respond).not.toHaveBeenCalled();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    registrationGate.release();
    await sending;
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ status: "started" });
    await withinTest(fixture.dispatchedRecorder, signal);
    expect(release).not.toHaveBeenCalled();
  } finally {
    registrationGate.release();
    await sending;
    await fixture.cleanup();
  }
});

it("dispatches acknowledged inputs in order through stalled skill preparation and retry", async ({
  signal,
}) => {
  const fixture = await createFixture({ active: false });
  const { scope, params } = fixture;
  params.idempotencyKey = "ordered-first";
  const profile = ensureProfileForEmail("ordered-preparation@example.test");
  onTestFinished((await prepareUserProfileCatalog()).release);
  setClientProfile(fixture.client, profile, "Ordering fixture");
  dispatchInboundMessageMock.mockReset();
  const actualReply = await vi.importActual<typeof import("../../auto-reply/reply/get-reply.js")>(
    "../../auto-reply/reply/get-reply.js",
  );
  const executionOrder: string[] = [];
  let retried = false;
  gatewayReplyMock.mockImplementation(async (ctx, options, configOverride) => {
    if (ctx.MessageSid === params.idempotencyKey && !retried) {
      retried = true;
      throw new SessionTranscriptProjectionUnavailableError(scope.sessionId);
    }
    return await actualReply.getReplyFromConfig(ctx, options, configOverride);
  });
  runtime.execute.mockImplementation(async ({ followupRun, opts }) => {
    const runId = expectDefined(opts?.runId, "executing input");
    executionOrder.push(runId);
    await expectDefined(
      followupRun.userTurnTranscriptRecorder,
      "input transcript",
    ).persistApproved();
    opts?.onAgentRunStart?.(runId);
    return successfulChatTurn(runId, `Reply to ${runId}`);
  });
  const firstPreparationGate = createEnteredGate();
  const seed = skillSelection.prepareSkillLibrarySession;
  const seedSpy = vi
    .spyOn(skillSelection, "prepareSkillLibrarySession")
    .mockImplementationOnce(async (...args) => {
      await firstPreparationGate.hold();
      return seed(...args);
    });
  const firstResponse = vi.fn<RespondFn>();
  const secondResponse = vi.fn<RespondFn>();
  const firstSending = fixture.send(firstResponse);
  let secondSending: ReturnType<typeof fixture.send> | undefined;
  const secondParams = {
    ...params,
    idempotencyKey: "ordered-second",
    message: "Run this only after the first message.",
  };
  try {
    await withinTest(firstPreparationGate.entered, signal);
    expect(firstResponse.mock.calls[0]?.[1]).toMatchObject({
      runId: params.idempotencyKey,
      status: "started",
      messageSeq: 2,
    });
    secondSending = fixture.send(secondResponse, undefined, secondParams);
    await withinTest(secondSending, signal);
    expect(secondResponse.mock.calls[0]?.[1]).toMatchObject({
      runId: secondParams.idempotencyKey,
      status: "started",
    });
    expect(gatewayReplyMock).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();

    firstPreparationGate.release();
    await Promise.all([firstSending, secondSending]);
    await withinTest(fixture.finishDispatch(), signal);
    expect(retried).toBe(true);
    expect(executionOrder).toEqual([params.idempotencyKey, secondParams.idempotencyKey]);
    expect(firstResponse).toHaveBeenCalledOnce();
    expect(secondResponse).toHaveBeenCalledOnce();
    expect(
      fixture
        .readTranscript()
        .map((entry) => asOptionalRecord(asOptionalRecord(entry)?.message))
        .filter((message) => message?.role === "user")
        .map((message) => message?.content),
    ).toEqual(["Keep working on the current task.", params.message, secondParams.message]);
  } finally {
    firstPreparationGate.release();
    await Promise.allSettled([firstSending, secondSending]);
    await fixture.cleanup();
    seedSpy.mockRestore();
    runtime.execute.mockReset();
  }
});
