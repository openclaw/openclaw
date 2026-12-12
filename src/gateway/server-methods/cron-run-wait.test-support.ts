import { expect, it, vi, type Mock } from "vitest";
import {
  bindCronManagementGrant,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { trackReplyDestination } from "../../auto-reply/reply/active-reply-destinations.js";
import * as channels from "../../channels/plugins/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { destinationReplyCases } from "../../cron/isolated-agent/delivery-dispatch.test-fixtures.js";
import * as cronDeliveryTarget from "../../cron/isolated-agent/delivery-target.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { routeFixture, routePlugin } from "../../infra/outbound/outbound-session.test-helpers.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import {
  createCronCreatorAuthorityRunScope,
  revokeCronCreatorAuthorityRunScope,
} from "../cron-creator-authority-grant.js";
import { getGatewayProcessInstanceId } from "../process-instance.js";
import {
  createCronCallerClient as callerClient,
  createCronJob,
  createCronTestContext,
  createCronTestInvoker,
  expectCronReply,
} from "./cron.validation.test-support.js";
import type { GatewayRequestHandlers } from "./types.js";

export function registerCronRunWaitTests({
  handlers,
  getRuntimeConfig,
}: {
  handlers: GatewayRequestHandlers;
  getRuntimeConfig: Mock<() => OpenClawConfig>;
}) {
  const invokeCron = createCronTestInvoker(handlers, getRuntimeConfig);
  it("runs a padded exact job ID without caller scope", async () => {
    const context = createCronTestContext(
      createCronJob({ id: "cron-1", agentId: "ops" }),
      getRuntimeConfig,
    );
    const { respond } = await invokeCron("cron.run", { id: " cron-1 " }, { context });
    expect(context.cron.readJob).toHaveBeenCalledWith("cron-1");
    expect(context.cron.enqueueRun).toHaveBeenCalledWith("cron-1", "force", {
      commitGuard: expect.any(Function),
    });
    expectCronReply(respond, {
      ok: true,
      enqueued: true,
      runId: "run-1",
      processInstanceId: getGatewayProcessInstanceId(),
    });
  });

  it.each([
    { name: "main", job: { sessionTarget: "main" }, waits: false },
    {
      name: "aliased own session",
      job: { sessionTarget: "session:agent:ops:main" },
      mainKey: "work",
      waits: false,
    },
    {
      name: "current-session announce into the caller",
      job: {
        sessionTarget: "current",
        sessionKey: "agent:ops:main",
        delivery: { mode: "announce" },
      },
      waits: false,
    },
    {
      name: "isolated result commit into the caller",
      job: {
        sessionTarget: "isolated",
        sourceConversation: { sessionKey: "agent:ops:main", sessionId: "creator" },
        delivery: { mode: "announce" },
      },
      waits: false,
    },
    {
      name: "script result commit into the caller",
      job: {
        sessionTarget: "isolated",
        sourceConversation: { sessionKey: "agent:ops:main", sessionId: "creator" },
        payload: { kind: "script", script: "return { notify: 'report' };" },
        delivery: { mode: "announce" },
      },
      waits: false,
    },
    {
      // Quiet current jobs run detached and never commit into the conversation.
      name: "quiet current-session",
      job: { sessionTarget: "current", sessionKey: "agent:ops:main", delivery: { mode: "none" } },
      waits: true,
    },
    {
      // The automations tool stamps the creator's session onto non-isolated jobs.
      name: "other named session created from the caller",
      job: { sessionTarget: "session:reports", sessionKey: "agent:ops:main" },
      waits: true,
    },
  ] as const)(
    "waits for a $name run from an agent turn only when it can finish meanwhile",
    async ({ job, mainKey, waits }) => {
      getRuntimeConfig.mockReturnValue(mainKey ? { session: { mainKey } } : {});
      const context = createCronTestContext(
        createCronJob({ id: "cron-1", agentId: "ops", ...job }),
        getRuntimeConfig,
      );

      const { respond } = await invokeCron(
        "cron.run",
        { id: "cron-1", waitTimeoutMs: 60_000 },
        {
          context,
          client: callerClient("ops", undefined, mainKey ? `agent:ops:${mainKey}` : undefined),
        },
      );

      // The caller's turn holds the main lane and its own session lane, so those runs
      // only start after this request returns; waiting would just burn the budget.
      expect(context.cron.waitForManualRun).toHaveBeenCalledTimes(waits ? 1 : 0);
      expect(respond).toHaveBeenCalledWith(
        true,
        {
          ok: true,
          enqueued: true,
          runId: "run-1",
          processInstanceId: getGatewayProcessInstanceId(),
        },
        undefined,
      );
    },
  );

  it.each([
    { creatorIsCaller: false, destinationIsCaller: true, waits: false },
    { creatorIsCaller: true, destinationIsCaller: false, waits: true },
  ])(
    "waits on the destination lane, not the creator lane ($destinationIsCaller)",
    async ({ creatorIsCaller, destinationIsCaller, waits }) => {
      const callerSessionKey = "agent:ops:telegram:direct:123";
      const destinationSessionKey = destinationIsCaller
        ? callerSessionKey
        : "agent:ops:telegram:direct:456";
      const resolveTarget = vi
        .spyOn(cronDeliveryTarget, "resolveDeliveryTarget")
        .mockResolvedValue({
          ok: true,
          channel: "telegram",
          to: destinationIsCaller ? "123" : "456",
          mode: "explicit",
          sessionRoute: {
            sessionKey: destinationSessionKey,
            baseSessionKey: destinationSessionKey,
            peer: { kind: "direct", id: destinationIsCaller ? "123" : "456" },
            chatType: "direct",
            from: "telegram:123",
            to: destinationIsCaller ? "123" : "456",
          },
        });
      const job = {
        ...createCronJob({
          id: "cron-1",
          agentId: "ops",
          sessionTarget: "isolated",
          delivery: { mode: "announce", channel: "telegram", to: "123" },
        }),
        sourceConversation: {
          sessionKey: creatorIsCaller ? callerSessionKey : "agent:ops:dashboard:creator",
          sessionId: "creator",
        },
      };
      const context = createCronTestContext(job, getRuntimeConfig);
      try {
        const { respond } = await invokeCron(
          "cron.run",
          { id: "cron-1", waitTimeoutMs: 60_000 },
          { context, client: callerClient("ops", undefined, callerSessionKey) },
        );
        expect(context.cron.waitForManualRun).toHaveBeenCalledTimes(waits ? 1 : 0);
        expect(respond).toHaveBeenCalledWith(
          true,
          {
            ok: true,
            enqueued: true,
            runId: "run-1",
            processInstanceId: getGatewayProcessInstanceId(),
          },
          undefined,
        );
      } finally {
        resolveTarget.mockRestore();
      }
    },
  );

  it.each([
    {
      channel: "telegram",
      callerKey: "agent:ops:telegram:group:-100123",
      transportKey: "agent:main:main",
      from: "-100123",
      to: "@pickup_reports",
      waits: true,
      schedule: { kind: "every" as const, everyMs: 60000 },
      payload: { kind: "agentTurn" as const, message: "Report" },
    },
    ...destinationReplyCases.map(({ schedule, payload, holds }) => ({
      channel: "telegram",
      callerKey: "agent:ops:telegram:group:-100123",
      transportKey: "agent:main:telegram:group:-100123",
      from: "-100123",
      to: "-100123",
      schedule,
      payload,
      waits: !holds,
    })),
    {
      schedule: { kind: "every" as const, everyMs: 60000 },
      payload: { kind: "agentTurn" as const, message: "Report" },
      channel: "whatsapp",
      callerKey: "agent:ops:main",
      transportKey: "agent:ops:main",
      from: "+15550100111",
      to: "+15550100222",
      waits: true,
    },
  ])(
    "acknowledges a forced $channel $schedule.kind / $payload.kind run (wait for outcome=$waits)",
    async ({ channel, callerKey, transportKey, from, to, schedule, payload, waits }) => {
      const kind = channel === "telegram" ? ("group" as const) : ("direct" as const);
      const route = vi.spyOn(cronDeliveryTarget, "resolveDeliveryTarget").mockResolvedValue({
        ok: true,
        channel,
        to,
        mode: "explicit",
        sessionRoute: {
          sessionKey: transportKey,
          baseSessionKey: transportKey,
          recipientSessionExact: false,
          peer: { kind, id: to },
          chatType: kind,
          from,
          to,
        },
      });
      const turn = createReplyOperation({
        sessionKey: callerKey,
        agentId: "ops",
        sessionId: "caller",
        resetTriggered: false,
      });
      const prepare = vi.fn(async () => "-100123");
      const lookup =
        to === "@pickup_reports"
          ? vi.spyOn(channels, "getChannelPlugin").mockReturnValue({
              ...routePlugin(channel, routeFixture()),
              messaging: { targetResolver: { resolveConversationTarget: prepare } },
            })
          : undefined;
      trackReplyDestination(turn, { channel, to: from });
      try {
        const job = createCronJob({
          agentId: channel === "telegram" ? "main" : "ops",
          schedule,
          payload,
          delivery: { mode: "announce", channel, to },
        });
        await runAsAdministrator("ops", callerKey, job, waits);
        expect(prepare).not.toHaveBeenCalled();
      } finally {
        turn.complete();
        lookup?.mockRestore();
        route.mockRestore();
      }
    },
  );

  it.each([
    ["command", "main", "agent:main:main", "session:main", true],
    ["own global", "ops", "global", "session:global", false],
    ["other agent's global", "other", "global", "session:global", true],
    ["other conversation", "ops", "agent:ops:reports", "session:global", true],
    ["qualified named global", "ops", "global", "session:agent:ops:global", true],
    ["own main alias", "ops", "global", "session:main", false],
    ["other agent's main alias", "other", "global", "session:main", true],
  ] as const)(
    "waits for an administrator's %s run only when independent",
    async (name, callerAgentId, callerSessionKey, sessionTarget, waits) => {
      const command = name === "command";
      if (!command) {
        getRuntimeConfig.mockReturnValue({ session: { scope: "global" } });
      }
      // Command jobs run as processes, so a target naming the caller's session never
      // queues them behind the caller's turn.
      await runAsAdministrator(
        callerAgentId,
        callerSessionKey,
        createCronJob({
          id: "cron-1",
          agentId: command ? "main" : "ops",
          sessionTarget,
          payload: command
            ? { kind: "command", argv: ["echo", "report"] }
            : { kind: "agentTurn", message: "Review the saved plan" },
          delivery: { mode: "none" },
        }),
        waits,
      );
    },
  );

  async function runAsAdministrator(
    callerAgentId: string,
    callerSessionKey: string,
    job: ReturnType<typeof createCronJob>,
    waits: boolean,
  ) {
    const client = callerClient(callerAgentId, undefined, callerSessionKey);
    const identity = client.internal!.agentRuntimeIdentity!;
    const authority = claimAgentRunDelegatedAuthority(identity.operationalRunInstance);
    identity.delegatedAuthority = { kind: "local", ...authority };
    const scope = createCronCreatorAuthorityRunScope(
      identity.operationalRunInstance.runId,
      { kind: "local" },
      { source: "operator" },
    );
    const context = createCronTestContext(job, getRuntimeConfig);
    try {
      const { respond } = await runWithCronCreatorAuthorityCapability(scope, () =>
        withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, async () => {
          identity.cronManagementGrant = bindCronManagementGrant(scope.runId)!.mint("cron.run");
          return await invokeCron(
            "cron.run",
            { id: "cron-1", waitTimeoutMs: 60_000 },
            { client, context },
          );
        }),
      );
      expect(context.cron.enqueueRun).toHaveBeenCalledOnce();
      if (job.delivery?.to === "@pickup_reports") {
        expect(context.cron.waitForManualRun.mock.calls[0]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ agentId: callerAgentId, sessionKey: callerSessionKey }),
          ]),
        );
      }
      expect(context.cron.waitForManualRun).toHaveBeenCalledTimes(waits ? 1 : 0);
      expectCronReply(respond, {
        ok: true,
        enqueued: true,
        runId: "run-1",
        processInstanceId: getGatewayProcessInstanceId(),
      });
    } finally {
      revokeCronCreatorAuthorityRunScope(scope);
      releaseAgentRunDelegatedAuthority(authority);
    }
  }
}
