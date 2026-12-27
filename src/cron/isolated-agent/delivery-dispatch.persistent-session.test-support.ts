import { expect, it, type Mock } from "vitest";
import type { commitBackgroundResultToSession } from "../../sessions/background-session-result.js";
import { resolveCronDeliveryPlan } from "../delivery-plan.js";
import { dispatchCronDelivery } from "./delivery-dispatch.js";
import { makeBaseParams, makeResolvedDelivery } from "./delivery-dispatch.test-fixtures.js";

export function registerPersistentSessionDeliveryTests({
  commitBackgroundResultToSessionMock,
  deliverOutboundPayloads,
  appendAssistantMessageToSessionTranscript,
  expectDeliveryCall,
  outboundSend,
}: {
  commitBackgroundResultToSessionMock: Mock<typeof commitBackgroundResultToSession>;
  deliverOutboundPayloads: unknown;
  appendAssistantMessageToSessionTranscript: unknown;
  expectDeliveryCall: (callIndex: number, expected: Record<string, unknown>) => void;
  outboundSend: { mock: { calls: unknown[][] } };
}) {
  it.each([false, true])(
    "publishes a persistent session final once with notification=%s",
    async (deliveryRequested) => {
      const params = makeBaseParams({
        deliveryRequested,
        sessionTarget: "session:agent:main:cron:test-job",
        synthesizedText: "The release approval is ready.",
      });
      params.job.delivery = { mode: deliveryRequested ? "announce" : "none" };
      params.deliveryPlan = resolveCronDeliveryPlan(params.job);
      params.resolvedDelivery = makeResolvedDelivery({
        sessionRoute: {
          ...makeResolvedDelivery().sessionRoute!,
          sessionKey: params.agentSessionKey,
        },
      });
      await dispatchCronDelivery(params);
      expect(commitBackgroundResultToSessionMock).toHaveBeenCalledOnce();
      expect(commitBackgroundResultToSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: params.agentSessionKey,
          text: "The release approval is ready.",
          displayOnly: true,
        }),
      );
      expect(deliverOutboundPayloads).toHaveBeenCalledTimes(deliveryRequested ? 1 : 0);
    },
  );

  it.each([
    {
      deliveryRequested: true,
      recorded: {
        type: "text",
        text: "Attachment sent to the channel. Preview unavailable in chat history.",
      },
    },
    { deliveryRequested: false, recorded: { type: "attachment_error" } },
  ])(
    "reports a missing attachment preview as a failure only without notification=$deliveryRequested",
    async ({ deliveryRequested, recorded }) => {
      const params = makeBaseParams({
        deliveryRequested,
        sessionTarget: "session:agent:main:cron:test-job",
        synthesizedText: "Weekly chart",
      });
      params.deliveryPayloads = [{ text: "Weekly chart", mediaUrl: "charts/removed.png" }];
      params.resolvedDelivery = makeResolvedDelivery({
        sessionRoute: {
          ...makeResolvedDelivery().sessionRoute!,
          sessionKey: params.agentSessionKey,
        },
      });
      await dispatchCronDelivery(params);
      const commit = commitBackgroundResultToSessionMock.mock.lastCall?.[0];
      expect(await commit?.prepareDisplayContent?.()).toMatchObject([
        { type: "text", text: "Weekly chart" },
        recorded,
      ]);
    },
  );

  it("does not publish quiet or already visible error output for a persistent session", async () => {
    const params = makeBaseParams({
      deliveryRequested: false,
      sessionTarget: "session:agent:main:cron:test-job",
      synthesizedText: "Still waiting.",
    });
    params.job.delivery = { mode: "none" };
    params.deliveryPlan = resolveCronDeliveryPlan(params.job);
    params.skipDelivery = "silent";
    await dispatchCronDelivery(params);
    params.skipDelivery = undefined;
    params.undeliveredRunStatus = "error";
    await dispatchCronDelivery(params);
    expect(commitBackgroundResultToSessionMock).not.toHaveBeenCalled();
    expect(deliverOutboundPayloads).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "normalized execution destination",
      executionKey: "telegram:group:-100123:topic:42",
      destinationThread: "42",
      commits: 1,
    },
    {
      name: "different destination thread",
      executionKey: "agent:main:telegram:group:-100123:topic:42",
      destinationThread: "43",
      commits: 0,
    },
  ])(
    "publishes one settled transcript result for $name",
    async ({ executionKey, destinationThread, commits }) => {
      const params = makeBaseParams({
        synthesizedText: "Persistent session report",
        sessionTarget: `session:${executionKey}`,
      });
      params.agentSessionKey = executionKey;
      params.sourceSessionKey = "agent:main:telegram:group:-100123:topic:42";
      params.sourceSessionGeneration = {
        sessionId: "execution-session-id",
        lifecycleRevision: "execution-lifecycle-revision",
      };
      const destinationKey = `agent:main:telegram:group:-100123:topic:${destinationThread}`;
      const sessionRoute = {
        sessionKey: destinationKey,
        baseSessionKey: "agent:main:telegram:group:-100123",
        peer: { kind: "group" as const, id: "-100123" },
        chatType: "group" as const,
        from: "telegram:-100123",
        to: "-100123",
        threadId: destinationThread,
      };
      params.resolvedDelivery = makeResolvedDelivery({
        to: "-100123",
        threadId: destinationThread,
        sessionRoute,
      });

      expect(await dispatchCronDelivery(params)).toMatchObject({
        deliveryAttempted: true,
        delivered: true,
      });
      expect(deliverOutboundPayloads).toHaveBeenCalledOnce();
      expectDeliveryCall(0, {
        channel: "telegram",
        to: "-100123",
        threadId: destinationThread,
        payloads: [{ text: "Persistent session report" }],
      });
      expect(outboundSend.mock.calls[0]?.[0]).toMatchObject({ transcriptRoute: sessionRoute });
      expect(commitBackgroundResultToSessionMock).toHaveBeenCalledTimes(commits);
      if (commits) {
        expect(commitBackgroundResultToSessionMock).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionKey: destinationKey,
            text: "Persistent session report",
            displayOnly: true,
          }),
        );
      }
      expect(appendAssistantMessageToSessionTranscript).not.toHaveBeenCalled();
    },
  );
}
