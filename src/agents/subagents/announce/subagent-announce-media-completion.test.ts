import { afterEach, describe, expect, it, vi } from "vitest";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import {
  expectRecordFields,
  imageCompletionEvents,
  mockCallArg,
  musicCompletionEvents,
} from "../../subagent-test-fixtures.test-helpers.js";
import { testing, deliverSubagentAnnouncement } from "./subagent-announce-delivery.test-support.js";
import type { SubagentAnnounceDeliveryTestDeps } from "./subagent-announce-overrides.test-support.js";

const sessionDeliveryQueueMocks = vi.hoisted(() => ({
  enqueueClaimedSessionDelivery: vi.fn(
    (_payload: unknown, _leaseMs: number, _queueContext: OpenClawStateWorkerContext) => ({
      id: "session-delivery-media",
      claimed: true,
      status: "pending" as "pending" | "failed" | "completed" | "unknown",
    }),
  ),
  releaseSessionDeliveryClaim: vi.fn(async () => {}),
  scheduleSessionDelivery: vi.fn(async () => true),
}));

vi.mock("../completion/subagent-completion-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../completion/subagent-completion-delivery.js")>()),
  admitCorrelatedSubagentSessionDelivery: (params: { payload: Record<string, unknown> }) =>
    sessionDeliveryQueueMocks.enqueueClaimedSessionDelivery(
      params.payload,
      125_000,
      captureOpenClawStateWorkerContext(),
    ),
}));

vi.mock("../../../infra/session-delivery-queue-storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/session-delivery-queue-storage.js")>()),
  enqueueClaimedSessionDelivery: async (
    ...args: Parameters<typeof sessionDeliveryQueueMocks.enqueueClaimedSessionDelivery>
  ) => sessionDeliveryQueueMocks.enqueueClaimedSessionDelivery(...args),
  releaseSessionDeliveryClaim: sessionDeliveryQueueMocks.releaseSessionDeliveryClaim,
}));

vi.mock("../../../infra/session-delivery-queue-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/session-delivery-queue-runtime.js")>()),
  scheduleSessionDelivery: sessionDeliveryQueueMocks.scheduleSessionDelivery,
}));

afterEach(() => {
  testing.setDepsForTest();
  sessionDeliveryQueueMocks.enqueueClaimedSessionDelivery.mockClear();
  sessionDeliveryQueueMocks.releaseSessionDeliveryClaim.mockClear();
  sessionDeliveryQueueMocks.scheduleSessionDelivery.mockClear();
});

type AnnouncementInput = Parameters<typeof deliverSubagentAnnouncement>[0];
const requesterSessionKey = "agent:main:discord:dm:U123";
const requesterSessionId = "requester-session-dm";
const origin = { channel: "discord", to: "dm:U123", accountId: "acct-1" };

function mediaDelivery(
  text: string,
  sessionLookup: Partial<Pick<SubagentAnnounceDeliveryTestDeps, "loadRequesterSessionEntry">> = {},
) {
  const callGateway = vi.fn<SubagentAnnounceDeliveryTestDeps["callGateway"]>(async (opts) => {
    opts.onAccepted?.({ status: "accepted" });
    return { result: { payloads: [{ text }], deliveryStatus: { status: "sent", resultCount: 1 } } };
  });
  const sendMessage = vi.fn<SubagentAnnounceDeliveryTestDeps["sendMessage"]>();
  function deliver(
    input: Pick<
      AnnouncementInput,
      | "sourceTool"
      | "internalEvents"
      | "isSourceSessionAdmissionAllowed"
      | "isSourceSessionEffectsAllowed"
    >,
    sessionId = requesterSessionId,
  ) {
    testing.setDepsForTest({
      callGateway,
      sendMessage,
      getRuntimeConfig: () => ({}),
      ...sessionLookup,
      getRequesterSessionActivity: (sessionKey, requester) => ({
        sessionId,
        isActive: false,
        target: captureSessionTarget({
          storeScope: requester.storePath ?? "/synthetic/announce-delivery/sessions.json",
          sessionKey: requester.canonicalKey,
          aliases: [sessionKey],
          agentId: requester.agentId,
          incarnation: sessionId,
        }),
      }),
    });
    return deliverSubagentAnnouncement({
      triggerMessage: "child done",
      ...input,
      requesterSessionKey,
      targetRequesterSessionKey: requesterSessionKey,
      directOrigin: origin,
      requesterSessionOrigin: origin,
      completionDirectOrigin: origin,
      requesterIsSubagent: false,
      expectsCompletionMessage: true,
      bestEffortDeliver: true,
      sourceRunId: "run-generated-media",
      directIdempotencyKey: "announce-dm-fallback-empty",
    });
  }
  function expectGatewayAgentParams(expected: Record<string, unknown>) {
    const request = expectRecordFields(mockCallArg(callGateway), { method: "agent" });
    expectRecordFields(request.params, expected);
  }
  return { callGateway, sendMessage, deliver, expectGatewayAgentParams };
}

describe("live generated-media completion", () => {
  it("delivers a generated-media failure notice through the ordinary input path", async () => {
    const events = musicCompletionEvents({
      status: "error",
      statusLabel: "failed",
      result: "All music generation models failed.",
      mediaUrls: undefined,
    });
    const { callGateway, sendMessage, deliver, expectGatewayAgentParams } = mediaDelivery(
      "Music generation failed. Please try again.",
    );
    const result = await deliver({
      sourceTool: "music_generate",
      internalEvents: events,
    });
    expect(result).toMatchObject({ delivered: true, path: "direct" });
    expectGatewayAgentParams({
      internalEvents: events,
      inputProvenance: expect.objectContaining({ sourceTool: "music_generate" }),
    });
    expect(callGateway).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sessionDeliveryQueueMocks.enqueueClaimedSessionDelivery).not.toHaveBeenCalled();
  });

  it.each(["current", "retired", "replaced"] as const)(
    "admits a media completion only after its file receipt with a %s owner",
    async (owner) => {
      let sourceAllowed = true;
      const { callGateway, sendMessage, deliver, expectGatewayAgentParams } = mediaDelivery(
        "The image is ready.",
        {
          loadRequesterSessionEntry: (key) => ({
            cfg: {},
            canonicalKey: key,
            entry: {
              sessionId: requesterSessionId,
              lifecycleRevision: "media-lifecycle",
              updatedAt: 1,
            },
          }),
        },
      );
      const params = {
        sourceTool: "image_generate",
        internalEvents: imageCompletionEvents(),
        isSourceSessionAdmissionAllowed: () => sourceAllowed,
        isSourceSessionEffectsAllowed: () => sourceAllowed,
      };
      const pending = await deliver(params);
      expect(pending).toMatchObject({ delivered: false, path: "queued" });
      expect(callGateway).not.toHaveBeenCalled();
      expect(sendMessage).not.toHaveBeenCalled();
      sessionDeliveryQueueMocks.enqueueClaimedSessionDelivery.mockImplementationOnce(() => {
        sourceAllowed = owner !== "retired";
        return { id: "session-delivery-media", claimed: false, status: "completed" };
      });
      const result = await deliver(
        params,
        owner === "replaced" ? "replacement" : requesterSessionId,
      );
      const delivered = owner !== "retired";
      expect(result).toMatchObject(
        delivered
          ? { delivered: true, path: "direct" }
          : { delivered: false, reason: "source_owner_changed" },
      );
      expect(callGateway).toHaveBeenCalledTimes(delivered ? 1 : 0);
      if (delivered) {
        expectGatewayAgentParams({
          expectedExistingSessionId: owner === "replaced" ? "replacement" : "requester-session-dm",
          inputProvenance: expect.objectContaining({
            kind: "inter_session",
            sourceChannel: "internal",
            sourceTool: "image_generate",
          }),
        });
      }
      expect(sendMessage).not.toHaveBeenCalled();
      expect(sessionDeliveryQueueMocks.scheduleSessionDelivery).toHaveBeenCalledOnce();
    },
  );
});
