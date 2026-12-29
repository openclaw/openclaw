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
  { timing: "recurring" },
  { timing: "recurring in-session" },
  { timing: "local in-session" },
  { timing: "one-time" },
  { timing: "rescheduled one-time" },
] as const)(
  "recovers a $timing Telegram job through its creator's tools",
  async ({ timing }) => {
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
      },
    );
    creatorCron.stop();
    await creatorCron.waitForIdle();
    const stored = expectDefined((await read())[0], "saved automation");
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
        const detail = { kind: "missing-creator-channel" };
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
        expect.stringContaining("creator's conversation"),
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
      expect(active.id).toBe(saved.id);
      expect(active.scheduledToolPolicy).toEqual(stored.scheduledToolPolicy);
      expect(active.toolsAllowExecTarget).toMatchObject({ host: "gateway", ask: "always" });
      expect(active.toolsAllowProvenance?.callerOrigin).toEqual({
        kind: "external",
        channel: "telegram",
      });
      getChannelPluginMock.mockReturnValue({ config: { listAccountIds: () => ["work"] } });
      const next = expectDefined(active.state.nextRunAtMs, "renewed occurrence");
      expect(next).toBe(timed && !reschedule ? retryAt : due + everyMs);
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
      expect(guidance.includes("one fresh attempt")).toBe(timed);
    } finally {
      getChannelPluginMock.mockReset();
      cron.stop();
      await cron.waitForIdle();
    }
  },
);

