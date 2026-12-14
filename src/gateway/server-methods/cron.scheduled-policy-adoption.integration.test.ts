import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { persistAuthProfileBatch } from "../../agents/auth-profiles/upsert-with-lock.js";
import {
  bindCronManagementGrant,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import * as gatewayModule from "../../agents/tools/gateway.js";
import { getCommandOwnerAuthority } from "../../auto-reply/command-owner-authority.js";
import { resolveReplyCronChannelRequester } from "../../auto-reply/reply/get-reply-run.cron-requester.js";
import { buildSessionEventContext } from "../../auto-reply/reply/session-event-context.js";
import { prepareSessionEventTargetForHost } from "../../auto-reply/reply/session-event-target.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfig,
  setRuntimeConfigSnapshot,
} from "../../config/config.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { resolveScheduledRequester } from "../../cron/execution-context.js";
import type { CronScheduledToolCallerOrigin } from "../../cron/scheduled-tool-policy.js";
import type { CronService } from "../../cron/service.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { createCronScriptRuntime } from "../../cron/trigger-script.js";
import type { CronJobCreate, CronJobPatch } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import * as plugins from "../../plugins/runtime.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { mintCronCreatorAuthorityGrant } from "../cron-creator-authority-grant.js";
import type { CronAuthenticatedChannelRequester } from "../cron-creator-authority-grant.types.js";
import { captureCronJobTurnTarget } from "../cron-job-turn-target.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { recoveryFixture } from "../operator-run-recovery.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { callCron, createHistoryJob, createReadService } from "./cron-read.test-support.js";
import { cronAccountPolicy, requireRecord } from "./cron.validation.test-support.js";
import type { GatewayClient } from "./types.js";

const sessionKey = "agent:main:discord:group:policy-adoption";
const sessionId = "scheduled-policy-session";
const accountId = "work";
const cfg: OpenClawConfig = {
  cron: { triggers: { enabled: true } },
  agents: { entries: { main: { model: "openai/gpt-4.1" } } },
  commands: { ownerAllowFrom: ["discord:owner-1", "telegram:owner-1", "slack:owner-1"] },
};
const accountPolicy = cronAccountPolicy(sessionKey, accountId);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let stateDir: string | undefined;
let cron: CronService | undefined;

beforeEach(() => {
  stateDir = tempDirs.make("openclaw-scheduled-policy-adoption-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  setRuntimeConfigSnapshot(cfg);
  replaceSessionEntrySync(
    { sessionKey },
    { sessionId, updatedAt: 1, lifecycleRevision: "policy-adoption" },
  );
});

afterEach(async () => {
  cron?.stop();
  cron = undefined;
  if (stateDir) {
    await cleanupSessionStateForTest({ stateDir });
  }
  stateDir = undefined;
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function withAgentManagement<T>(
  run: (
    identity: AgentRuntimeIdentity,
    management: NonNullable<ReturnType<typeof bindCronManagementGrant>>,
    capability: NonNullable<ReturnType<typeof createCronCreatorAuthorityCapability>>,
  ) => Promise<T>,
  options: {
    origin?: CronScheduledToolCallerOrigin;
    channel?: string;
    sessionKey?: string;
    channelRequester?: CronAuthenticatedChannelRequester;
  } = {},
): Promise<T> {
  const callerSessionKey = options.sessionKey ?? sessionKey;
  const channel = options.channel ?? "discord";
  const runId = "scheduled-policy-management";
  const operationalRunInstance = createOperationalRunInstanceRef(runId);
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  registerAgentRunContext(runId, { agentId: "main", sessionKey: callerSessionKey, sessionId });
  const identity: AgentRuntimeIdentity = {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: callerSessionKey,
    turnSourceChannel: channel,
    turnSourceAccountId: accountId,
    operationalRunInstance,
    delegatedAuthority: { kind: "local", ...authority },
  };
  try {
    const capability = expectDefined(
      createCronCreatorAuthorityCapability(
        runId,
        options.origin ?? { kind: "unknown" },
        { source: "channel-owner" },
        undefined,
        options.channelRequester,
      ),
      "current management capability",
    );
    return await runWithCronCreatorAuthorityCapability(capability, () =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: callerSessionKey,
          turnSourceChannel: channel,
          turnSourceAccountId: accountId,
          operationalRunInstance,
          approvalAuthority: authority,
        },
        () =>
          run(
            identity,
            expectDefined(bindCronManagementGrant(runId), "management binding"),
            capability,
          ),
      ),
    );
  } finally {
    releaseAgentRunDelegatedAuthority(authority);
    clearAgentRunContext(runId);
  }
}

function createFixture(serviceOverrides: Partial<Parameters<typeof createReadService>[0]> = {}) {
  const storePath = path.join(expectDefined(stateDir, "test state"), "cron", "jobs.json");
  const service = createReadService({
    storePath,
    cronConfig: cfg.cron,
    cronEnabled: false,
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    ...serviceOverrides,
  });
  cron = service;
  const context = createDirectChatContext({
    cron: service,
    cronStorePath: storePath,
    getRuntimeConfig: () => cfg,
    validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
  });
  const makeJob = (overrides: Partial<CronJobCreate>): CronJobCreate => ({
    ...createHistoryJob("main", sessionKey, "Scheduled account policy"),
    enabled: true,
    schedule: { kind: "every", everyMs: 3_600_000 },
    payload: { kind: "agentTurn", message: "Check status", toolsAllow: ["message"] },
    ...overrides,
  });
  return { storePath, service, context, makeJob };
}

it("keeps stale conversation seals on enabled metadata edits without authorizing execution", async () => {
  const headless = vi.fn(async () => ({
    status: "completed" as const,
    value: { fire: true },
    output: [],
    toolCallCount: 0,
  }));
  const payload = vi.fn(async () => ({ status: "ok" as const }));
  const runtime = createCronScriptRuntime({
    config: cfg,
    resolveGatewayContext: () => context,
    prepareRuntime: async () => ({
      context: { config: cfg, agentId: "main", sessionKey: "agent:main:cron:stale-metadata" },
      scheduledToolPolicy: undefined,
      createTools: async () => [],
    }),
    runHeadless: headless,
  });
  const fixture = createFixture({
    admitScheduledOccurrence: ({ job }) =>
      admitScheduledOccurrence({ cfg, job, agentId: "main", trigger: "cron" }),
    evaluateCronTrigger: runtime.evaluateTrigger,
    runIsolatedAgentJob: payload,
  });
  const context = fixture.context;
  context.resolveGatewayContext = () => context;
  const { storePath, service, makeJob } = fixture;
  const parent = "agent:main:dashboard:stale-metadata";
  const author = await recoveryFixture(
    expectDefined(stateDir, "test state"),
    ensureProfileForEmail("stale-metadata-author@example.test").id,
    { context, config: cfg, sessionKey: parent, sessionId: "stale-metadata-parent" },
  );
  author.client.internal = {
    ...author.client.internal,
    authenticatedControlUi: true,
    operatorAccessAuthority: null,
  };
  const job = await service.add(
    makeJob({
      owner: { agentId: "main", sessionKey: parent, accountId },
      sessionKey: parent,
      trigger: { script: "return { fire: true };" },
      payload: { kind: "agentTurn", message: "Original conversation work", toolsAllow: [] },
    }),
    {
      createdActor: { type: "human", source: "profile", id: author.snapshot.profileId },
      sourceConversation: {
        sessionKey: parent,
        sessionId: author.target.sessionId,
        lifecycleRevision: author.entry.lifecycleRevision,
      },
      scheduledToolPolicy: cronAccountPolicy(parent, accountId),
      operatorSource: {
        version: 1,
        agentId: "main",
        sessionKey: parent,
        sourceRunId: "conversation-created",
        snapshot: author.snapshot,
      },
    },
  );
  expect(job.operatorSource?.source.kind).toBeUndefined();
  expect(job.operatorSource?.executionRevision).toBe(resolveCronOperatorExecutionRevision(job));
  const stored = await loadCronStore(storePath);
  const legacy = expectDefined(
    stored.jobs.find(({ id }) => id === job.id),
    "stored job",
  );
  if (legacy.payload.kind !== "agentTurn") {
    throw new Error("Expected conversation work");
  }
  const message = "Legacy changed work";
  legacy.payload.message = message;
  legacy.trigger = { script: "return { fire: true, message: 'Changed trigger' };" };
  await saveCronStore(storePath, stored);
  const read = async () =>
    expectDefined(
      (await loadCronStore(storePath)).jobs.find(({ id }) => id === job.id),
      "saved job",
    );
  const dashboardUpdate = async (patch: CronJobPatch, expectedConfigRevision?: string) => {
    const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
    try {
      await dispatchGatewayRequestInProcess(
        "cron.update",
        { id: job.id, patch, expectedConfigRevision },
        { client: author.client, context, hasCurrentClientAuthority: capture.isCurrent },
      );
    } finally {
      capture.release();
    }
  };
  await withAgentManagement(async (identity, management) => {
    const client = createSyntheticPluginRuntimeClient({
      operatorRunAuthority: createTestOperatorAuthority({
        profileId: "gateway-owner",
        scopes: ["operator.admin"],
        channelOwner: { channelId: "discord", accountId, senderId: "owner-1" },
      }),
    });
    const rpc = <T>(method: "cron.update" | "cron.run", params: Record<string, unknown>) => {
      client.internal = {
        ...client.internal,
        agentRuntimeIdentity: { ...identity, cronManagementGrant: management.mint(method) },
      };
      return dispatchGatewayRequestInProcess<T>(method, params, { client, context });
    };
    const update = (patch: CronJobPatch) => rpc("cron.update", { id: job.id, patch });
    for (const [edit, patch] of [
      [update, { description: "Operator notes" }],
      [update, { displayName: "Readable label" }],
      [dashboardUpdate, { description: "Dashboard notes" }],
      [dashboardUpdate, { displayName: "Dashboard label" }],
    ] as const) {
      const before = await read();
      await edit(patch);
      const after = await read();
      expect(after).toEqual({ ...before, ...patch, updatedAtMs: after.updatedAtMs });
      expect(after.operatorSource?.executionRevision).not.toBe(
        resolveCronOperatorExecutionRevision(after),
      );
    }
    const beforeControls = await read();
    const unchangedControls: CronJobPatch[] = [
      { enabled: true },
      { enabled: true, description: "Compound resume" },
      { schedule: beforeControls.schedule },
      { name: beforeControls.name, displayName: "Compound name" },
      { payload: { kind: "agentTurn" }, description: "No instructions" },
      { payload: { kind: "agentTurn", message } },
    ];
    for (const patch of unchangedControls) {
      await expect(dashboardUpdate(patch)).rejects.toThrow(/sign-in.*Automations/i);
      expect(await read()).toEqual(beforeControls);
    }
    const unreviewed = [
      ...unchangedControls,
      { payload: beforeControls.payload, description: "Compound executable" },
    ];
    for (const patch of [
      ...unreviewed,
      { schedule: { kind: "every", everyMs: 7_200_000 } },
      { name: "Different model-facing task" },
      { payload: { kind: "agentTurn", message: "Different executable" } },
    ] satisfies CronJobPatch[]) {
      await expect(update(patch)).rejects.toThrow(/sign-in.*Automations/i);
      expect(await read()).toEqual(beforeControls);
    }
    for (const patch of unreviewed) {
      await expect(service.update(job.id, patch)).rejects.toThrow(/sign-in.*Automations/i);
      expect(await read()).toEqual(beforeControls);
    }
    await expect(
      rpc("cron.run", { id: job.id, mode: "force", waitTimeoutMs: 10_000 }),
    ).resolves.toMatchObject({ run: { status: "error" } });
    expect(headless).not.toHaveBeenCalled();
    expect(payload).not.toHaveBeenCalled();
    expect((await read()).operatorSource).toEqual(beforeControls.operatorSource);
    await dashboardUpdate(
      { payload: { kind: "agentTurn", message: "Reviewed fresh work" } },
      resolveCronJobConfigRevision(await read()),
    );
    const renewed = await read();
    expect(renewed.operatorSource?.executionRevision).toBe(
      resolveCronOperatorExecutionRevision(renewed),
    );
    expect(renewed.operatorSource?.source.snapshot.profileId).toBe(author.snapshot.profileId);
    await expect(
      rpc("cron.run", { id: job.id, mode: "force", waitTimeoutMs: 10_000 }),
    ).resolves.toMatchObject({ run: { status: "ok" } });
    expect(headless).toHaveBeenCalledOnce();
    expect(payload).toHaveBeenCalledOnce();
  });
});

it("lets a channel owner resume and reschedule only a currently authorized job", async () => {
  const warning = "Some waiting webhook notices may not be delivered.";
  const { storePath, service, context, makeJob } = createFixture({
    deferredNoticeWarning: async () => warning,
  });
  const author = await recoveryFixture(
    expectDefined(stateDir, "test state"),
    ensureProfileForEmail("automation-author@example.test").id,
    { context, config: cfg },
  );
  author.client.internal = {
    ...author.client.internal,
    authenticatedControlUi: true,
    operatorAccessAuthority: null,
  };
  const { snapshot } = author;
  const job = await service.add(makeJob({ enabled: false, owner: undefined }), {
    operatorSource: { version: 1, kind: "gateway", agentId: "main", sourceRunId: "run", snapshot },
  });
  const paused = await loadCronStore(storePath);
  await withAgentManagement(async (identity, management) => {
    const client = createSyntheticPluginRuntimeClient({
      operatorRunAuthority: createTestOperatorAuthority({
        profileId: "gateway-owner",
        scopes: ["operator.admin"],
        channelOwner: { channelId: "discord", accountId, senderId: "owner-1" },
      }),
    });
    const update = async (patch: CronJobPatch) => {
      client.internal = {
        ...client.internal,
        agentRuntimeIdentity: { ...identity, cronManagementGrant: management.mint("cron.update") },
      };
      const response = await callCron(context, "cron.update", { id: job.id, patch }, { client });
      return expectDefined(response.mock.calls[0], "update response");
    };
    const edit = await update({ payload: { kind: "agentTurn", message: "Changed" } });
    expect.soft(edit[2]?.message).toMatch(/sign-in.*Automations/);
    expect.soft(edit[2]?.details).toMatchObject({ code: "automation-edit-sign-in" });
    const schedule = { kind: "every", everyMs: 7_200_000 } as const;
    expect((await update({ schedule }))[0]).toBe(true);
    expect((await update({ enabled: true }))[0]).toBe(true);
    const saved = expectDefined(await service.readJob(job.id), "resumed job");
    expect(saved).toMatchObject({ enabled: true, schedule, payload: job.payload });
    expect(saved.operatorSource?.source).toEqual(job.operatorSource?.source);

    const source = expectDefined(paused.jobs[0]?.operatorSource, "saved sign-in");
    source.executionRevision = "retained-stale-execution";
    await saveCronStore(storePath, paused);
    const pausedJob = expectDefined(paused.jobs[0], "paused job");
    const sourceConversation = {
      sessionKey,
      sessionId: "reset-parent",
      lifecycleRevision: "reset",
    };
    const captureRuntimeAuthority = vi.fn(() => ({
      version: 1 as const,
      runtimeId: "fixture",
      namespace: "pause",
      payload: {},
    }));
    await service.update(
      job.id,
      { enabled: false },
      {
        sourceConversation,
        operatorSource: { ...source.source, sourceRunId: "pause-capture" },
        operatorSourceCaptured: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
          ...pausedJob,
          sourceConversation,
        }),
        captureRuntimeAuthority,
      },
    );
    const afterPause = expectDefined(await service.readJob(job.id), "unchanged paused job");
    expect(afterPause.operatorSource).toEqual(source);
    expect(resolveCronOperatorExecutionRevision(afterPause)).toBe(
      resolveCronOperatorExecutionRevision(pausedJob),
    );
    expect(captureRuntimeAuthority).not.toHaveBeenCalled();
    const expectedPaused = (await loadCronStore(storePath)).jobs;
    for (const patch of [{ enabled: true }, { schedule }] as const) {
      const control = await callCron(
        context,
        "cron.update",
        { id: job.id, patch },
        { client: author.client, hasCurrentClientAuthority: () => true },
      );
      expect(control.mock.calls[0]?.[0]).toBe(false);
      expect((await loadCronStore(storePath)).jobs).toEqual(expectedPaused);
    }
    const resume = await update({ enabled: true });
    expect.soft(resume[0]).toBe(false);
    expect.soft(resume[2]?.details).toMatchObject({ code: "automation-edit-sign-in" });
    expect.soft((await update({ schedule }))[0]).toBe(false);
    await expect(
      service.update(
        job.id,
        { schedule },
        {
          operatorSource: source.source,
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
            ...job,
            schedule,
          }),
        },
      ),
    ).rejects.toThrow(/sign-in.*Automations/i);
    expect((await loadCronStore(storePath)).jobs).toEqual(expectedPaused);
    const resave = await callCron(
      context,
      "cron.update",
      {
        id: job.id,
        expectedConfigRevision: resolveCronJobConfigRevision(afterPause),
        patch: {
          name: job.name,
          schedule: job.schedule,
          payload: job.payload,
          sessionTarget: job.sessionTarget,
          wakeMode: job.wakeMode,
          delivery: job.delivery,
        },
      },
      { client: author.client, hasCurrentClientAuthority: () => true },
    );
    const [resaveOk, result, resaveError] = expectDefined(resave.mock.calls[0], "resave response");
    expect(resaveOk, resaveError?.message).toBe(true);
    expect(result).toMatchObject({ enabled: false, warning });
    const reauthorized = expectDefined(await service.readJob(job.id), "reauthorized paused job");
    expect(reauthorized).not.toHaveProperty("warning");
    expect(reauthorized.enabled).toBe(false);
    expect(reauthorized.operatorSource?.executionRevision).toBe(
      resolveCronOperatorExecutionRevision(reauthorized),
    );
    expect((await update({ enabled: true }))[0]).toBe(true);
    expect((await service.readJob(job.id))?.enabled).toBe(true);
  });
});

it.each(
  (["empty", "different"] as const).flatMap((surface) =>
    (
      [
        "resume",
        "reschedule",
        "metadata",
        "resend-trigger",
        "change-trigger",
        "replace-tools",
        "other-requester-tools",
      ] as const
    ).map((control) => ({ surface, control })),
  ),
)(
  "applies $control to a sealed runtime envelope with a $surface current surface",
  async ({ surface, control }) => {
    const { service, context, makeJob } = createFixture();
    const author = await recoveryFixture(
      expectDefined(stateDir, "test state"),
      ensureProfileForEmail("runtime-author@example.test").id,
      { context, config: cfg },
    );
    const runtimeAuthority = {
      version: 1 as const,
      runtimeId: "codex",
      namespace: "codex.apps",
      payload: { apps: [{ id: "calendar" }] },
    };
    const replacement =
      surface === "empty"
        ? undefined
        : {
            ...runtimeAuthority,
            payload: {
              apps: [{ id: control === "replace-tools" ? "calendar-refreshed" : "mail" }],
            },
          };
    const patch: CronJobPatch =
      control === "resume"
        ? { enabled: true }
        : control === "reschedule"
          ? { schedule: { kind: "every", everyMs: 7_200_000 } }
          : control === "resend-trigger"
            ? {
                schedule: { kind: "every", everyMs: 7_200_000 },
                trigger: { script: "return {fire:false};" },
              }
            : control === "change-trigger"
              ? { trigger: { script: "return {fire:true};" } }
              : control === "replace-tools" || control === "other-requester-tools"
                ? { payload: { kind: "agentTurn", toolsAllow: ["calendar_search"] } }
                : { description: "Timing control metadata" };
    const changesAuthority = control === "change-trigger" || control === "replace-tools";
    const job = await service.add(
      makeJob({
        enabled: false,
        owner: { agentId: "main", sessionKey, accountId },
        ...(control === "resend-trigger" || control === "change-trigger"
          ? { trigger: { script: "return {fire:false};" } }
          : {}),
        payload: {
          kind: "agentTurn",
          message: "Use the saved app",
          toolsAllow: ["calendar_search"],
        },
      }),
      {
        scheduledToolPolicy: accountPolicy,
        captureRuntimeAuthority: () => runtimeAuthority,
        operatorSource: {
          version: 1,
          kind: "gateway",
          agentId: "main",
          sourceRunId: "author",
          snapshot: author.snapshot,
        },
      },
    );
    await withAgentManagement(
      async (identity, management, capability) => {
        const client = createSyntheticPluginRuntimeClient({
          operatorRunAuthority: createTestOperatorAuthority({
            profileId: changesAuthority ? author.snapshot.profileId : "gateway-owner",
            ...(changesAuthority ? { recoverySnapshot: author.snapshot } : {}),
            scopes: ["operator.admin"],
            channelOwner: { channelId: "discord", accountId, senderId: "owner-1" },
          }),
        });
        client.internal = {
          ...client.internal,
          agentRuntimeIdentity: {
            ...identity,
            cronManagementGrant: management.mint("cron.update"),
            cronToolsAllowCapture: "final-executable-surface",
            cronCreatorAuthorityGrant: mintCronCreatorAuthorityGrant(
              capability,
              undefined,
              replacement,
            ),
          },
        };
        const response = await callCron(context, "cron.update", { id: job.id, patch }, { client });
        const [ok, , error] = expectDefined(response.mock.calls[0], "control response");
        if (control === "other-requester-tools") {
          expect(ok).toBe(false);
          expect(error?.details).toMatchObject({ code: "automation-edit-sign-in" });
        } else {
          expect(ok, error?.message).toBe(true);
        }
      },
      { origin: { kind: "local" } },
    );
    const saved = expectDefined(await service.readJob(job.id), "saved control");
    if (control === "other-requester-tools") {
      expect(saved).toEqual(job);
      return;
    }
    expect(saved).toMatchObject(patch);
    expect(saved.runtimeAuthority).toEqual(changesAuthority ? replacement : runtimeAuthority);
    if (!changesAuthority) {
      expect(saved.operatorSource?.source).toEqual(job.operatorSource?.source);
    }
    expect(saved.operatorSource?.executionRevision).toBe(
      resolveCronOperatorExecutionRevision(saved),
    );
    if (control !== "resume") {
      return;
    }
    await service.update(job.id, { enabled: false });
    const captureRuntimeAuthority = vi.fn(() => replacement);
    await service.update(job.id, { enabled: true }, { captureRuntimeAuthority });
    expect(captureRuntimeAuthority).not.toHaveBeenCalled();
    expect(await service.readJob(job.id)).toMatchObject({
      enabled: true,
      runtimeAuthority,
      operatorSource: job.operatorSource,
    });
  },
);

it.each([
  "owner",
  "known tool",
  "other session",
  "other account",
  "borrowed capture",
  "no capture",
  "native owner",
] as const)("captures owner authority and preserves manager cap edits: %s", async (caller) => {
  const { storePath, service, context, makeJob } = createFixture();
  const native = caller === "native owner";
  const toolsAllow = native ? ["read", "dispatch_action"] : ["calendar_search"];
  const owner = {
    agentId: "main",
    sessionKey:
      caller === "other session" || caller === "borrowed capture" ? "agent:main:other" : sessionKey,
    accountId: caller === "other account" ? "personal" : accountId,
  };
  const runtimeAuthority = {
    version: 1 as const,
    runtimeId: "codex",
    namespace: "codex.apps",
    payload: { apps: [{ id: "calendar" }] },
  };
  const created = await service.add(
    makeJob({
      payload: {
        kind: "agentTurn",
        message: "Check calendar",
        toolsAllow: native ? ["read", "tool_call"] : ["read", "calendar_search"],
      },
      owner,
    }),
    {
      scheduledToolPolicy: {
        ...accountPolicy,
        ownerSessionKey: owner.sessionKey,
        ownerAccountId: owner.accountId,
      },
      ...(native ? {} : { captureRuntimeAuthority: () => runtimeAuthority }),
    },
  );
  const before = (await loadCronStore(storePath)).jobs;
  await withAgentManagement(
    async (identity, _management, capability) => {
      const mint = () => mintCronCreatorAuthorityGrant(capability, undefined, runtimeAuthority);
      vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
        async <T>(method: string, _options: unknown, params: unknown) => {
          const request = requireRecord(params, "Cron tool request");
          const client = createSyntheticPluginRuntimeClient();
          const agentRuntimeIdentity = { ...identity, ...getGatewayToolCallerIdentity() };
          if (caller === "borrowed capture" && method === "cron.update") {
            agentRuntimeIdentity.cronToolsAllowCapture = "final-executable-surface";
            agentRuntimeIdentity.cronCreatorAuthorityGrant = mint();
          }
          client.internal = { ...client.internal, agentRuntimeIdentity };
          const respond = await callCron(context, method, request, { client });
          const [ok, result, error] = expectDefined(respond.mock.calls[0], "response");
          if (!ok) {
            throw new Error(error?.message);
          }
          return result as T;
        },
      );
      const tool = createCronTool({
        runId: identity.operationalRunInstance.runId,
        agentSessionKey: sessionKey,
        agentAccountId: accountId,
        creatorToolAllowlist: native
          ? toolsAllow
          : caller === "known tool"
            ? ["calendar_search"]
            : ["read"],
        resolveCreatorToolAuthority:
          caller === "no capture" || native
            ? undefined
            : async () => ({
                tools: caller === "owner" || caller === "known tool" ? ["calendar_search"] : [],
                provenance: { version: 1, source: "final-executable-surface" },
                grant: mint(),
                holdsRuntimeAuthority: true,
              }),
      });
      const update = tool.execute("app-update", {
        action: "update",
        jobId: created.id,
        job: { payload: { toolsAllow } },
      });
      if (caller === "no capture") {
        await expect(update).rejects.toThrow(/calendar_search.*[Rr]ecreate/);
      } else {
        await expect(update).resolves.toMatchObject({ details: { id: created.id } });
      }
    },
    { origin: { kind: "local" } },
  );
  const stored = (await loadCronStore(storePath)).jobs;
  if (caller === "no capture") {
    expect(stored).toEqual(before);
  } else if (native) {
    expect(stored[0]).toMatchObject({
      owner,
      payload: { toolsAllow },
      scheduledToolPolicy: accountPolicy,
    });
  } else {
    const owned = caller === "owner" || caller === "known tool";
    expect(stored[0]).toMatchObject({ owner, payload: { toolsAllow: ["calendar_search"] } });
    expect([stored[0]?.runtimeAuthority, stored[0]?.runtimeAuthorityRecoveryRequired]).toEqual(
      owned ? [runtimeAuthority, undefined] : [undefined, true],
    );
  }
});

it.each(["telegram", "discord", "slack"] as const)(
  "records a %s owner's origin when creating a job within the visible tool cap",
  async (channel) => {
    await persistAuthProfileBatch({
      stateDir: expectDefined(stateDir, "test state"),
      profiles: [
        {
          profileId: "openai:automation-test",
          credential: { type: "api_key", provider: "openai", key: "synthetic-automation-test-key" },
        },
      ],
    });
    const parentSessionKey = "agent:main:main:thread:creator-origin";
    replaceSessionEntrySync(
      { sessionKey: parentSessionKey },
      { sessionId, updatedAt: 1, lifecycleRevision: "creator-origin" },
    );
    const { storePath, context } = createFixture();
    context.getRuntimeConfig = getRuntimeConfig;
    const host = createHostIngressFixture(channel, cfg);
    const message = ingressMessage(channel, parentSessionKey, "owner-1", { accountId });
    const channelIngress = await host.ingress.resolveStable(
      ingressInput(message, { identity: { authentication: "verified" } }),
    );
    const ingressContext = host.buildContext({ ...message, channelIngress });
    const channelRequester = expectDefined(
      resolveReplyCronChannelRequester(ingressContext, {
        channel,
        senderId: "owner-1",
        accountId,
      }),
      "host-bound requester",
    );
    await withAgentManagement(
      async (identity) => {
        vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
          async <T>(method: string, _options: unknown, params: unknown) => {
            const client = createSyntheticPluginRuntimeClient();
            client.internal = {
              ...client.internal,
              agentRuntimeIdentity: { ...identity, ...getGatewayToolCallerIdentity() },
            };
            const respond = await callCron(context, method, requireRecord(params, "Cron request"), {
              client,
            });
            const [ok, result, error] = expectDefined(respond.mock.calls[0], "response");
            if (!ok) {
              throw new Error(error?.message);
            }
            return result as T;
          },
        );
        const tool = createCronTool({
          runId: identity.operationalRunInstance.runId,
          agentSessionKey: parentSessionKey,
          agentAccountId: accountId,
          creatorToolAllowlist: ["read"],
        });
        await tool.execute("create", {
          action: "add",
          job: {
            name: "Creator origin",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionKey: parentSessionKey,
            sessionTarget: `session:${parentSessionKey}`,
            payload: { kind: "agentTurn", message: "Read checkpoint", toolsAllow: ["read"] },
          },
        });
      },
      {
        origin: { kind: "external", channel },
        channel,
        sessionKey: parentSessionKey,
        channelRequester,
      },
    );
    host.retire();
    const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "created job");
    expect(stored).toMatchObject({
      owner: { agentId: "main", sessionKey: parentSessionKey, accountId },
      scheduledToolPolicy: cronAccountPolicy(parentSessionKey, accountId),
      payload: { toolsAllow: ["read"] },
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        callerOrigin: { kind: "external", channel },
        channelRequester: { version: 1, channel, accountId, senderId: "owner-1" },
      },
    });
    const requester = resolveScheduledRequester(stored);
    expect(requester).toEqual({ kind: "channel", requester: channelRequester });
    const captureRepair = async (job = stored) => {
      const target = await captureCronJobTurnTarget({
        job,
        agentId: "main",
        sessionKey: parentSessionKey,
        context,
      });
      const prepared = await prepareSessionEventTargetForHost(target);
      const event = buildSessionEventContext({
        cfg: getRuntimeConfig(),
        agentId: "main",
        sessionKey: parentSessionKey,
        text: "Repair the scheduled automation.",
        options: { source: "cron_failure_repair" },
        occurrenceId: "channel-owner-repair",
        target,
        assertCurrent: prepared.assertCurrent,
      });
      return { owner: getCommandOwnerAuthority(event), release: prepared.release };
    };
    const repair = await captureRepair();
    try {
      expect(repair.owner?.isCurrent()).toBe(true);
      const revoked = { ...cfg, commands: { ownerAllowFrom: [`${channel}:other-owner`] } };
      setRuntimeConfigSnapshot(revoked);
      expect(repair.owner?.isCurrent()).toBe(true);
      const denied = await captureRepair();
      try {
        expect(denied.owner).toBeUndefined();
      } finally {
        denied.release();
      }
    } finally {
      repair.release();
      setRuntimeConfigSnapshot(cfg);
    }

    const config: OpenClawConfig = {
      ...cfg,
      agents: { ...cfg.agents, defaults: { workspace: stateDir, skipBootstrap: true } },
      channels: { [channel]: { accounts: { [accountId]: { botToken: "synthetic-token" } } } },
    };
    const registry = createTestRegistry([
      {
        pluginId: channel,
        source: "test",
        plugin: createChannelTestPluginBase({
          id: channel,
          config: {
            listAccountIds: (current) => Object.keys(current.channels?.[channel]?.accounts ?? {}),
            resolveAccount: (current, id) =>
              current.channels?.[channel]?.accounts?.[id ?? "default"] ?? {},
          },
        }),
      },
    ]);
    const previousRegistry = plugins.captureActivePluginRegistrySnapshot();
    try {
      plugins.setActivePluginRegistry(registry);
      setRuntimeConfigSnapshot(config);
      const runtime = createCronScriptRuntime({ config, loadPluginRegistry: () => registry });
      const occurrence = await admitScheduledOccurrence({
        cfg: config,
        job: stored,
        agentId: "main",
        trigger: "cron",
      });
      const evaluate = () =>
        runtime.evaluateTrigger({
          occurrence,
          job: stored,
          script: "return { fire: false };",
          state: null,
          abortSignal: new AbortController().signal,
          deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent: () => {} },
        });
      try {
        const result = await evaluate();
        expect(result, JSON.stringify(result)).toMatchObject({ kind: "evaluated", fire: false });
        expect(stored.payload.toolsAllow).toEqual(["read"]);
        expect(stored.scheduledToolPolicy).toEqual(cronAccountPolicy(parentSessionKey, accountId));
        setRuntimeConfigSnapshot({ ...config, channels: { [channel]: { accounts: {} } } }, config);
        const missing = await evaluate();
        expect(missing, JSON.stringify(missing)).toMatchObject({
          kind: "error",
          error: expect.stringContaining(`Scheduled account "${accountId}" is unavailable`),
        });
      } finally {
        occurrence.release();
      }
    } finally {
      plugins.restoreActivePluginRegistrySnapshot(previousRegistry);
      setRuntimeConfigSnapshot(cfg);
    }
  },
);

it("reauthorizes a Telegram owner's unchanged tool cap without widening its account policy", async () => {
  const parentSessionKey = "agent:main:main:thread:policy-recovery";
  replaceSessionEntrySync(
    { sessionKey: parentSessionKey },
    { sessionId, updatedAt: 1, lifecycleRevision: "policy-recovery" },
  );
  const { storePath, service, context, makeJob } = createFixture();
  const owner = { agentId: "main", sessionKey: parentSessionKey, accountId };
  const policy = cronAccountPolicy(parentSessionKey, accountId);
  const toolsAllow = ["read"];
  const created = await service.add(
    makeJob({
      owner,
      sessionKey: parentSessionKey,
      sessionTarget: `session:${parentSessionKey}`,
      payload: { kind: "agentTurn", message: "Read the saved checkpoint", toolsAllow },
    }),
    { scheduledToolPolicy: policy },
  );
  expect((await loadCronStore(storePath)).jobs[0]?.toolsAllowProvenance).toBeUndefined();

  await withAgentManagement(
    async (identity) => {
      vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
        async <T>(method: string, _options: unknown, params: unknown) => {
          const client = createSyntheticPluginRuntimeClient();
          client.internal = {
            ...client.internal,
            agentRuntimeIdentity: { ...identity, ...getGatewayToolCallerIdentity() },
          };
          const respond = await callCron(context, method, requireRecord(params, "Cron request"), {
            client,
          });
          const [ok, result, error] = expectDefined(respond.mock.calls[0], "response");
          if (!ok) {
            throw new Error(error?.message);
          }
          return result as T;
        },
      );
      const tool = createCronTool({
        runId: identity.operationalRunInstance.runId,
        agentSessionKey: parentSessionKey,
        agentAccountId: accountId,
        creatorToolAllowlist: toolsAllow,
      });
      await expect(
        tool.execute("reauthorize", {
          action: "update",
          jobId: created.id,
          job: { payload: { toolsAllow } },
        }),
      ).resolves.toMatchObject({ details: { id: created.id } });
    },
    {
      origin: { kind: "external", channel: "telegram" },
      channel: "telegram",
      sessionKey: parentSessionKey,
    },
  );

  expect((await loadCronStore(storePath)).jobs[0]).toMatchObject({
    owner,
    scheduledToolPolicy: policy,
    payload: { toolsAllow },
    toolsAllowProvenance: {
      version: 1,
      source: "authenticated-requester",
      callerOrigin: { kind: "external", channel: "telegram" },
    },
  });
});
it.each([
  { caller: "agent management", definition: "known account", expected: accountPolicy },
  { caller: "operator", definition: "known account", expected: accountPolicy },
  { caller: "agent management", definition: "erased policy", expected: undefined },
  { caller: "operator", definition: "erased policy", expected: { version: 1, mode: "trusted" } },
] as const)(
  "applies the authorized policy when $caller restores $definition",
  async ({ caller, definition, expected }) => {
    const { storePath, service, context, makeJob } = createFixture();
    const owner = { agentId: "main", sessionKey, accountId };
    const created = await service.add(makeJob({ sessionKey, owner }), {
      scheduledToolPolicy: accountPolicy,
    });
    const readJob = async () =>
      expectDefined(
        (await loadCronStore(storePath)).jobs.find((job) => job.id === created.id),
        "stored job",
      );
    const update = async (client: GatewayClient, patch: CronJobPatch) => {
      const respond = await callCron(context, "cron.update", { id: created.id, patch }, { client });
      expect(respond.mock.calls).toEqual([
        [true, expect.objectContaining({ id: created.id }), undefined],
      ]);
    };
    const exercise = async (callUpdate: (patch: CronJobPatch) => Promise<void>) => {
      await callUpdate({
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Check status" },
      });
      const store = await loadCronStore(storePath);
      const dormant = expectDefined(
        store.jobs.find((job) => job.id === created.id),
        "dormant job",
      );
      expect(dormant).toMatchObject({
        sessionTarget: "main",
        payload: { kind: "systemEvent", toolsAllow: ["message"] },
        scheduledToolPolicy: accountPolicy,
      });
      if (definition === "erased policy") {
        delete dormant.scheduledToolPolicy;
        await saveCronStore(storePath, store);
        expect((await readJob()).scheduledToolPolicy).toBeUndefined();
      }
      await callUpdate({
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "Check status" },
      });
      const restored = await readJob();
      expect(restored).toMatchObject({
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", toolsAllow: ["message"] },
        owner,
      });
      expect(restored.scheduledToolPolicy).toEqual(expected);
    };
    if (caller === "agent management") {
      await withAgentManagement((identity, management) =>
        exercise((patch) => {
          const client = createSyntheticPluginRuntimeClient();
          client.internal = {
            ...client.internal,
            agentRuntimeIdentity: {
              ...identity,
              cronManagementGrant: management.mint("cron.update"),
            },
          };
          return update(client, patch);
        }),
      );
    } else {
      await exercise((patch) =>
        update(createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] }), patch),
      );
    }
  },
);
