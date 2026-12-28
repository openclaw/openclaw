import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { readAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  bindActiveCronCreatorAuthorityResolver,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityResolver,
} from "../../agents/cron-creator-authority-context.js";
import { withPreparedEmbeddedGatewayTools } from "../../agents/embedded-agent-runner/run/attempt-gateway-tools.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { invalidateGatewayDeviceRevocation } from "../../gateway/device-revocation.js";
import { decideChannelOwnerPrincipal } from "../../gateway/operator-admission.js";
import {
  captureChannelOperatorRunAuthority,
  prepareGatewayOperatorRunAuthority,
} from "../../gateway/operator-run-authority.js";
import { createOperatorRecoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import { callCron } from "../../gateway/server-methods/cron-read.test-support.js";
import {
  admission,
  cron as creatorCron,
  createCronFixture,
  inRun,
  SESSION,
  SESSION_ID,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { persistDevicePairingStoreState } from "../../infra/device-pairing-store.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createGatewaySchedulerClock } from "../../test-utils/gateway-scheduler-clock.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import {
  readScheduledMemoryParent,
  readScheduledToolTargets,
  type ScheduledToolTargets,
} from "../execution-context-registry.js";
import type { CronEvent } from "../service.js";
import { onTimer } from "../service/timer.test-support.js";
import { cronJobNeedsCreatorReauthorization } from "../tools-allow.js";
import type { CronJobCreate } from "../types.js";
import {
  createControlUiDevice,
  installOperatorRunFixture,
  withCreatorAutomations,
} from "./run.authority-fixture.test-support.js";
import { prepareAuthorityConfig, withAuthorityTools } from "./run.authority.test-support.js";
import { createOperatorContinuationService } from "./run.operator-continuation.test-support.js";
import {
  getChannelPluginMock,
  loadRunCronIsolatedAgentTurn,
  runEmbeddedAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

function requesterActor() {
  return {
    type: "human",
    source: "profile",
    id: ensureProfileForEmail("child-requester@example.test").id,
  } as const;
}

const accessor = await installOperatorRunFixture(requesterActor);
const DEVICE = createControlUiDevice();

it.each([
  { timing: "recurring", retained: false },
  { timing: "recurring in-session", retained: false },
  { timing: "local in-session", retained: false },
  { timing: "recurring", retained: true },
  { timing: "one-time", retained: false },
  { timing: "rescheduled one-time", retained: false },
  { timing: "one-time", retained: true },
] as const)(
  "recovers a $timing Telegram job through its creator's tools (retained Gateway source=$retained)",
  async ({ timing, retained }) => {
    const reschedule = timing === "rescheduled one-time";
    const timed = timing === "one-time" || reschedule;
    const local = timing === "local in-session";
    const inSession = timing === "recurring in-session" || local;
    const model = inSession ? vi.fn() : runEmbeddedAgentMock;
    if (inSession) {
      runEmbeddedAgentMock.mockImplementation((params: RunEmbeddedAgentParams) =>
        withAuthorityTools(
          params,
          async () => {
            model();
            await params.onExecutionStarted?.();
            params.onExecutionPhase?.({ phase: "model_call_started" });
            await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
            return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
          },
          { messageProvider: params.messageProvider ?? params.messageChannel },
        ),
      );
    }
    const config = await prepareAuthorityConfig({
      channels: { telegram: { accounts: { work: {} } } },
      commands: { ownerAllowFrom: ["telegram:123"] },
      cron: { defaultTools: ["notes__search"] },
    });
    const { context, read } = createCronFixture(undefined, config);
    const profileId = ensureProfileForEmail("child-operator@example.test").id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const sessionKey = inSession
      ? "agent:main:telegram:work:direct:123"
      : "agent:main:main:thread:report";
    const owner = { agentId: "main", sessionKey, accountId: "work" };
    const { snapshot, client, target } = await createOperatorRecoveryFixture({
      stateDir,
      context,
      config,
      profileId,
      sessionKey,
      device: DEVICE,
    });
    const conversationKey = "agent:main:daily";
    if (inSession) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey: conversationKey, storePath: target.storePath },
        {
          sessionId: "daily",
          updatedAt: Date.now(),
          lifecycleRevision: "daily",
          delivery: local
            ? normalizeSessionDeliveryState({
                context: { channel: "telegram", accountId: "work", to: "123" },
              })
            : undefined,
          createdActor: { type: "human", source: "profile", id: profileId },
        },
      );
    }
    const toolsAllow = ["read", "exec", "skills_read", "message"];
    const everyMs = 3 * 60 * 60_000;
    const at = (time: number) => ({ kind: "at" as const, at: new Date(time).toISOString() });
    const definition: CronJobCreate = {
      name: "Report",
      sessionKey,
      enabled: true,
      schedule: timed ? at(Date.now() + everyMs) : { kind: "every", everyMs },
      deleteAfterRun: false,
      sessionTarget: inSession ? `session:${conversationKey}` : "isolated",
      wakeMode: "next-heartbeat",
      payload: { kind: "agentTurn", message: "Read the report", toolsAllow },
      delivery: { mode: "none" },
      failureAlert: { after: 1 },
    };
    if (local) {
      getChannelPluginMock.mockReturnValue({ config: { listAccountIds: () => ["work"] } });
    }
    const saved = await creatorCron.add(
      { ...definition, owner },
      {
        toolsAllowProvenance: local
          ? { version: 1, source: "final-executable-surface", callerOrigin: { kind: "local" } }
          : undefined,
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: sessionKey,
          ownerAccountId: owner.accountId,
        },
        operatorSource: retained
          ? {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "creation",
              snapshot,
            }
          : undefined,
      },
    );
    creatorCron.stop();
    await creatorCron.waitForIdle();
    const stored = expectDefined((await read())[0], "saved automation");
    expect(Boolean(stored.operatorSource)).toBe(retained);
    if (!local) {
      expect(cronJobNeedsCreatorReauthorization({ job: stored })).toBe(true);
    }
    const clock = createGatewaySchedulerClock(Date.now());
    const { cron, state } = createOperatorContinuationService({
      config,
      stateDir,
      clock: clock.clock,
      resolveGatewayContext: () => context,
      runIsolated: runCronIsolatedAgentTurn,
      onEvent: undefined,
    });
    context.cron = cron;
    const notifyOwner = vi.fn<NonNullable<typeof state.deps.enqueueSessionEvent>>(async () => ({
      ok: true,
    }));
    state.deps.enqueueSessionEvent = notifyOwner;
    const runSession = vi.spyOn(state.deps, "runSessionEvent");
    try {
      await cron.start();
      const due = expectDefined(cron.getJob(saved.id)?.state.nextRunAtMs, "first occurrence");
      clock.setTime(due);
      await onTimer(state);
      await cron.waitForIdle();
      const firstRun = expectDefined((await read())[0], "first scheduled run");
      if (local) {
        expect(firstRun.state.lastRunStatus, firstRun.state.lastError).toBe("ok");
        expect(model).toHaveBeenCalledOnce();
        const check = async (required: boolean) => {
          const detail = await callCron(context, "cron.get", { id: saved.id });
          expect
            .soft(detail.mock.calls[0]?.[1])
            .toMatchObject({ reauthorizationRequired: required });
          expect.soft((await cron.status()).reauthorizationRequired).toBe(Number(required));
          const list = await callCron(context, "cron.list", {
            includeDisabled: true,
            includeDeliveryPreviews: false,
          });
          expect
            .soft(list.mock.calls[0]?.[1])
            .toMatchObject({ jobs: [{ id: saved.id, reauthorizationRequired: required }] });
        };
        const enable = (enabled: boolean) =>
          callCron(
            context,
            "cron.update",
            { id: saved.id, patch: { enabled } },
            { client, hasCurrentClientAuthority: () => true },
          );
        expect((await enable(false)).mock.calls[0]?.[0]).toBe(true);
        await check(false);
        expect((await enable(true)).mock.calls[0]?.[0]).toBe(true);
        expect((await enable(false)).mock.calls[0]?.[0]).toBe(true);
        await replaceSessionEntry(
          { agentId: "main", sessionKey: conversationKey, storePath: target.storePath },
          {
            sessionId: "daily",
            updatedAt: Date.now(),
            lifecycleRevision: "daily",
            createdActor: { type: "human", source: "profile", id: profileId },
          },
        );
        await check(true);
        const before = await read();
        const refused = await enable(true);
        expect(refused.mock.calls[0]?.[2]?.message).toContain("needs its creator channel");
        expect(await read()).toEqual(before);
        return;
      }
      expect(firstRun.state.lastError).toContain("no recorded creator channel");
      expect(model).not.toHaveBeenCalled();
      if (inSession) {
        const detail = { kind: "missing-creator-channel", requiresGatewayAuthorization: retained };
        expect(runSession).toHaveBeenCalledOnce();
        await expect(runSession.mock.results[0]?.value).resolves.toMatchObject({
          status: "error",
          executionStarted: false,
          delivered: false,
          deliveryAttempted: false,
          errorClassification: detail,
          failureNotificationDetail: detail,
        });
      }
      expect(firstRun.enabled).toBe(!timed);
      expect(firstRun.state.nextRunAtMs).toBe(timed ? undefined : due + everyMs);
      const retryAt = due + 60_000;
      if (timed) {
        expect(firstRun.state.oneShotEnded).toBe(true);
        clock.setTime(retryAt);
      }

      expect(notifyOwner).toHaveBeenCalledOnce();
      expect(notifyOwner).toHaveBeenCalledWith(
        expect.stringContaining(
          retained ? "original Gateway authorization" : "creator's conversation",
        ),
        expect.objectContaining({ sessionKey, noticeMode: "owner-post" }),
      );

      const runId = "renew-from-owner-chat";
      const principal = expectDefined(
        decideChannelOwnerPrincipal(config, {
          channelId: "telegram",
          accountId: owner.accountId,
          senderId: "123",
        }),
        "Telegram owner",
      );
      const authority = captureChannelOperatorRunAuthority({
        ...principal,
        getRuntimeConfig: () => config,
      });
      const capability = expectDefined(
        createCronCreatorAuthorityCapability(
          runId,
          { kind: "external", channel: "telegram" },
          { source: "channel-owner" },
        ),
        "creator",
      );
      const tools = toolsAllow.map((name) =>
        name === "exec"
          ? { name, execTarget: { host: "gateway" as const, ask: "always" as const } }
          : name,
      );
      const recover = async () => {
        const tool = createCronTool({
          runId,
          agentSessionKey: sessionKey,
          agentAccountId: owner.accountId,
          creatorToolAllowlist: tools,
          creatorToolAllowlistCaptureRef: {
            value: { version: 1, source: "final-executable-surface" },
          },
          resolveCreatorToolAuthority: runWithCronCreatorAuthorityResolver({
            runId,
            resolve: async (options) => {
              if (options?.toolScope !== "visible") {
                throw new Error("Unrelated MCP server requires sign-in");
              }
              return {
                tools,
                provenance: { version: 1, source: "final-executable-surface" },
              };
            },
            run: () =>
              expectDefined(bindActiveCronCreatorAuthorityResolver(runId), "visible tools"),
          }),
        });
        const renewal = tool.execute("renew", {
          action: "update",
          jobId: saved.id,
          toolsAllowMode: "exact",
          job: { payload: { toolsAllow } },
        });
        if (!retained) {
          await expect(renewal).resolves.toMatchObject({
            details: { id: saved.id, reauthorizationRequired: false },
          });
          if (timed) {
            await tool.execute("enable", {
              action: "update",
              jobId: saved.id,
              job: { enabled: true, ...(reschedule ? { schedule: at(due + everyMs) } : {}) },
            });
          }
          return;
        }
        await expect(renewal).rejects.toThrow(/original Gateway authorization/);
        expect((await read())[0]).toEqual(firstRun);
        const paused = await callCron(
          context,
          "cron.update",
          { id: saved.id, patch: { enabled: false } },
          { client, hasCurrentClientAuthority: () => true },
        );
        expect(paused.mock.calls[0]).toMatchObject([
          true,
          expect.objectContaining({ enabled: false }),
          undefined,
        ]);
        await tool.execute("replace", {
          action: "add",
          toolsAllowMode: "exact",
          job: timed ? { ...definition, schedule: at(due + everyMs) } : definition,
        });
      };
      await inRun(
        runId,
        undefined,
        async (_identity, admitted) => {
          bindGatewayContextResolver(admitted, () => context);
          try {
            await runWithCronCreatorAuthorityCapability(capability, () =>
              withPreparedEmbeddedGatewayTools(
                {
                  ...owner,
                  sessionId: target.sessionId,
                  agentHarnessId: "openclaw",
                  admittedRunContext: admitted,
                  cronCreatorAuthorityCapability: capability,
                  messageChannel: "telegram",
                  agentAccountId: owner.accountId,
                },
                recover,
              ),
            );
          } finally {
            clearGatewayContextResolver(admitted);
          }
        },
        authority,
        undefined,
        target,
      );
      const jobs = await read();
      const active = expectDefined(
        jobs.find((job) => job.enabled),
        "active channel job",
      );
      expect(jobs.filter((job) => job.enabled)).toHaveLength(1);
      expect(active.id === saved.id).toBe(!retained);
      expect(active.operatorSource).toBeUndefined();
      expect(active.scheduledToolPolicy).toEqual(stored.scheduledToolPolicy);
      expect(active.toolsAllowExecTarget).toMatchObject({ host: "gateway", ask: "always" });
      expect(active.toolsAllowProvenance?.callerOrigin).toEqual({
        kind: "external",
        channel: "telegram",
      });
      if (retained) {
        expect(jobs.find((job) => job.id === saved.id)).toMatchObject({
          enabled: false,
          operatorSource: stored.operatorSource,
        });
      }
      getChannelPluginMock.mockReturnValue({ config: { listAccountIds: () => ["work"] } });
      const next = expectDefined(active.state.nextRunAtMs, "renewed occurrence");
      expect(next).toBe(timed && !retained && !reschedule ? retryAt : due + everyMs);
      clock.setTime(next);
      await onTimer(state);
      await cron.waitForIdle();
      const renewed = expectDefined(
        (await read()).find((job) => job.id === active.id),
        "renewed automation",
      );
      expect(renewed.state.lastRunStatus, renewed.state.lastError).toBe("ok");
      expect(renewed).toMatchObject({
        id: active.id,
        enabled: !timed,
        owner,
        state: { consecutiveErrors: 0, lastRunAtMs: next },
      });
      expect(renewed.state.nextRunAtMs).toBe(timed ? undefined : due + 2 * everyMs);
      expect(model).toHaveBeenCalledTimes(1);
      expect(runEmbeddedAgentMock.mock.calls.at(-1)?.[0].toolsAllow).toEqual(toolsAllow);
      const guidance = expectDefined(notifyOwner.mock.calls[0]?.[0], "renewal guidance");
      expect(guidance.includes("choose a future time")).toBe(timed);
      expect(guidance.includes("one fresh attempt")).toBe(timed && !retained);
      expect(guidance.includes("Leave the original disabled")).toBe(timed && retained);
    } finally {
      getChannelPluginMock.mockReset();
      cron.stop();
      await cron.waitForIdle();
    }
  },
);

it.each([
  "valid",
  "device revoked",
  "role revoked",
  "parent reset",
  "parent reset then device revoked",
  "device revoked during the run",
  "no operator source",
] as const)("a Control UI child automation with %s", async (scenario) => {
  const config = await prepareAuthorityConfig({ tools: { allow: [AUTOMATIONS_TOOL_NAME] } });
  if (scenario === "role revoked") {
    config.gateway = {
      ...config.gateway,
      roles: {
        default: "writer",
        definitions: {
          writer: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
          blocked: { scopes: [], agents: [], sessions: { others: "none" } },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
  }
  const fixture = createCronFixture(undefined, config);
  const { context } = fixture;
  const resolveGatewayContext = () => context;
  context.resolveGatewayContext = resolveGatewayContext;
  const profile = ensureProfileForEmail("child-operator@example.test");
  if (scenario === "role revoked") {
    await setCanonicalUserProfileRole(profile.id, "writer");
  }
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  const recovery = await createOperatorRecoveryFixture({
    stateDir,
    context,
    config,
    profileId: profile.id,
    sessionKey: SESSION,
    sessionId: SESSION_ID,
    device: DEVICE,
  });
  recovery.entry.status = "done";
  recovery.entry.abortedLastRun = false;
  if (scenario === "no operator source") {
    recovery.entry.createdActor = requesterActor();
  }
  await accessor.replaceSessionEntry(recovery.target, recovery.entry);
  const original =
    scenario === "no operator source"
      ? undefined
      : expectDefined(
          await prepareGatewayOperatorRunAuthority({
            client: recovery.client,
            context,
            sourceAuthority: null,
          }),
          "Control UI operator authority",
        );
  const clock = createGatewaySchedulerClock(Date.now());
  const create = () =>
    withCreatorAutomations(
      {
        config,
        context,
        runId: "control-ui-creates-child",
        admitted: original ? admission("control-ui-creates-child", recovery.client) : undefined,
        operatorAuthority: original?.authority,
        senderIsOwner: true,
      },
      async (automations) => {
        await automations.execute("schedule-child", {
          action: "add",
          job: {
            name: "Check the deploy",
            schedule: { kind: "every", everyMs: 180_000 },
            sessionTarget: "current",
            payload: { kind: "agentTurn", message: "Check the deploy" },
            delivery: { mode: "none" },
          },
        });
      },
    );
  try {
    if (original) {
      await withPluginRuntimeGatewayRequestScope(
        { client: recovery.client, context, isWebchatConnect: () => false },
        create,
      );
    } else {
      await create();
    }
  } finally {
    original?.release();
    fixture.context.cron.stop();
    await creatorCron.waitForIdle();
  }
  const job = expectDefined((await fixture.read())[0], "stored child automation");
  expect(job.sessionTarget).toBe("current");
  expect(job.sourceConversation).toMatchObject({ sessionKey: SESSION, sessionId: SESSION_ID });
  if (scenario === "no operator source") {
    expect(job.operatorSource).toBeUndefined();
  } else {
    expect(job.operatorSource?.source).not.toHaveProperty("sessionId");
    expect(job.operatorSource?.source).toMatchObject({
      agentId: "main",
      sessionKey: SESSION,
      snapshot: { profileId: profile.id, device: { deviceId: DEVICE.deviceId } },
    });
  }

  if (scenario === "device revoked" || scenario === "parent reset then device revoked") {
    persistDevicePairingStoreState({ pendingById: {}, pairedByDeviceId: {} }, stateDir, "both");
  } else if (scenario === "role revoked") {
    await setCanonicalUserProfileRole(profile.id, "blocked");
  }
  if (scenario.startsWith("parent reset")) {
    await replaceSessionEntry(recovery.target, {
      ...recovery.entry,
      sessionId: "reset-session",
      lifecycleRevision: "reset",
    });
  }
  if (scenario === "no operator source") {
    config.gateway = {
      ...config.gateway,
      roles: {
        default: "member",
        definitions: {
          member: { scopes: ["operator.write"], agents: "*", sessions: { others: "write" } },
        },
      },
    };
  }

  let entered = 0;
  let operatorAdmitted = false;
  let ownerTargets: ScheduledToolTargets | undefined;
  let runSenderIsOwner: boolean | undefined;
  let memoryParent: ReturnType<typeof readScheduledMemoryParent>;
  runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
    entered++;
    runSenderIsOwner = params.senderIsOwner;
    const admitted = await expectDefined(params.preparedRunAdmission, "scheduled admission").admit(
      "gateway",
      params.runId,
    );
    const operator = readAdmittedRunOperatorAuthority(admitted);
    operatorAdmitted = operator !== undefined;
    if (scenario === "device revoked during the run") {
      persistDevicePairingStoreState({ pendingById: {}, pairedByDeviceId: {} }, stateDir, "both");
      invalidateGatewayDeviceRevocation(context, DEVICE.deviceId, "operator");
      const targets = expectDefined(readScheduledToolTargets(admitted), "admitted child targets");
      ownerTargets = targets;
      const assertOwnerCurrent = expectDefined(targets.assertOwnerCurrent, "admitted owner guard");
      expect(() => {
        targets.assertCurrent();
        assertOwnerCurrent();
      }).not.toThrow();
    }
    memoryParent = readScheduledMemoryParent(admitted.operationalRunInstance);
    return { payloads: [{ text: "Deploy checked" }], meta: { agentMeta: {} } };
  });
  const finished = vi.fn<(event: CronEvent) => void>();
  const { cron: execution, state } = createOperatorContinuationService({
    config,
    stateDir,
    clock: clock.clock,
    resolveGatewayContext,
    runIsolated: runCronIsolatedAgentTurn,
    onEvent: (event) => {
      if (event.action === "finished" && event.jobId === job.id) {
        finished(event);
      }
    },
  });
  context.cron = execution;
  setRuntimeConfigSnapshot(config);
  try {
    await execution.start();
    clock.setTime(expectDefined(execution.getJob(job.id)?.state.nextRunAtMs, "next occurrence"));
    await onTimer(state);
    await execution.waitForIdle();
    let after = expectDefined(execution.getJob(job.id), "settled job");
    if (scenario === "device revoked during the run") {
      expect(after.state.lastRunStatus, after.state.lastError).toBe("ok");
      expect(after.enabled).toBe(true);
      expect(entered).toBe(1);
      expect(operatorAdmitted).toBe(true);
      expect(finished).toHaveBeenLastCalledWith(expect.objectContaining({ status: "ok" }));
      const targets = expectDefined(ownerTargets, "finished child targets");
      expect(targets.assertCurrent).toThrow(/settled/);
      expect(expectDefined(targets.assertOwnerCurrent, "finished owner guard")).toThrow(/settled/);

      clock.setTime(expectDefined(after.state.nextRunAtMs, "next child occurrence"));
      await onTimer(state);
      await execution.waitForIdle();
      after = expectDefined(execution.getJob(job.id), "refused fresh child occurrence");
    }
    if (scenario === "valid" || scenario === "no operator source" || scenario === "parent reset") {
      expect(after.state.lastRunStatus, after.state.lastError).toBe("ok");
      expect(after.enabled).toBe(true);
      expect(entered).toBe(1);
      expect(operatorAdmitted).toBe(scenario !== "no operator source");
      if (scenario === "parent reset") {
        expect(memoryParent).toMatchObject({
          sessionKey: SESSION,
          sessionId: "reset-session",
          lifecycleRevision: "reset",
          senderIsOwner: true,
        });
      } else if (scenario === "valid") {
        expect(memoryParent).toMatchObject({ sessionKey: SESSION, senderIsOwner: true });
        expect(runSenderIsOwner).toBeUndefined();
      } else {
        expect(job.createdActor).toEqual({
          ...requesterActor(),
          delegatedBy: { type: "agent", id: "main" },
        });
        expect(memoryParent).toMatchObject({ sessionKey: SESSION, senderIsOwner: false });
        expect(runSenderIsOwner).toBe(false);
      }
      return;
    }
    expect(entered).toBe(scenario === "device revoked during the run" ? 1 : 0);
    expect(after.state.lastRunStatus).toBe("error");
    expect(after.state.lastError).toEqual(expect.any(String));
    expect(after.enabled).toBe(false);
    expect(after.state.nextRunAtMs).toBeUndefined();
    expect(finished).toHaveBeenLastCalledWith(expect.objectContaining({ status: "error" }));
  } finally {
    execution.stop();
    await execution.waitForIdle();
  }
});
