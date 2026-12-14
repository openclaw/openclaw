import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
  withTestTimeout,
} from "../../../test/helpers/promise.js";
import { getAdmittedRunDelegatedAuthority } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { persistAuthProfileBatch } from "../../agents/auth-profiles/upsert-with-lock.js";
import { bindCronRequesterGrant } from "../../agents/cron-creator-authority-context.js";
import { captureScheduledOperatorSource } from "../../agents/operator-run-recovery-source.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { linkOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  mintAgentRuntimeIdentityToken,
  verifyAgentRuntimeIdentityToken,
} from "../agent-runtime-identity-token.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { restoreCronOperatorSource } from "../cron-operator-source.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "../device-revocation.js";
import {
  deactivateMcpLoopbackClientGrantCapture,
  revokeMcpLoopbackClientGrant,
} from "../mcp-grant-store.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../mcp-http.js";
import { MEMBER_ROLE_PRESETS } from "../openclaw-id/member-role-presets.test-support.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "../openclaw-id/tunnel-principal.js";
import { decideTurnGrant } from "../operator-admission.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { SharedGatewaySessionGenerationState } from "../server-shared-auth-generation.js";
import {
  resolveGatewayChatCronCreatorAuthorityAdmission,
  resolveGatewayTemplateSetupCronAuthorityAdmission,
} from "./cron-creator-authority-admission.js";
import {
  SESSION,
  SESSION_ID,
  CREATOR,
  cfg as baseCfg,
  stateDir,
  cron as cronService,
  admission,
  inRun,
  createCronFixture,
  type CreatorTransportTools,
  createCreatorTransportTools,
  installRequesterCronAuthorityTestHooks,
  type RequesterRun,
} from "./requester-cron-authority.test-support.js";

vi.mock("../../agents/node-exec-availability.js", () => ({
  loadNodeExecAvailability: async () => ({ cacheKey: "no-nodes", isAvailable: () => false }),
}));

let config: OpenClawConfig;
let fixture: ReturnType<typeof heldCron>;
const timedPayload = { kind: "agentTurn", message: "Check status", timeoutSeconds: 0 };

const ownedJob = {
  createdActor: CREATOR,
  owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
  scheduledToolPolicy: {
    mode: "account",
    ownerSessionKey: SESSION,
    ownerAccountId: "default",
  },
};

function boundTo(contextFixture: ReturnType<typeof createCronFixture>, run: RequesterRun<void>) {
  return (async (...args) => {
    const admitted = args[1];
    bindGatewayContextResolver(admitted, () => contextFixture.context);
    try {
      await run(...args);
    } finally {
      clearGatewayContextResolver(admitted);
    }
  }) satisfies RequesterRun<void>;
}

function heldCron(testConfig: OpenClawConfig) {
  const entered = createDeferred();
  const release = createDeferred();
  let hold = false;
  const cron = createCronFixture(async () => {
    if (hold) {
      entered.resolve();
      await release.promise;
    }
    return [];
  }, testConfig);
  return {
    ...cron,
    release,
    async rejectMutation(
      start: () => Promise<unknown>,
      pattern: RegExp,
      revoke: () => void | Promise<void>,
      signal?: AbortSignal,
    ) {
      const before = await cron.read();
      hold = true;
      const pending = start();
      const rejected = expect(pending).rejects.toThrow(pattern);
      void rejected.catch(() => undefined);
      try {
        const gate = awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "Mutation settled before Cron validation",
        );
        await (signal
          ? withinTest(gate, signal)
          : withTestTimeout(gate, 10_000, "Cron validation not reached"));
        expect(await cron.read()).toEqual(before);
        await revoke();
      } finally {
        release.resolve();
        await pending.catch(() => undefined);
      }
      await rejected;
      expect(await cron.read()).toEqual(before);
    },
  };
}

installRequesterCronAuthorityTestHooks();
afterEach(() => {
  setOpenClawIdTunnelPrincipalLookup(undefined);
  setOpenClawIdMemberAccountLookup(undefined);
});
beforeEach(async () => {
  config = {
    ...baseCfg,
    agents: {
      ...baseCfg.agents,
      defaults: { model: "openai/gpt-4.1", workspace: stateDir },
    },
    tools: { allow: [AUTOMATIONS_TOOL_NAME] },
  };
  setRuntimeConfigSnapshot(config);
  fixture = heldCron(config);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  vi.stubEnv("OPENAI_OAUTH_TOKEN", undefined);
  await persistAuthProfileBatch({
    stateDir,
    profiles: [
      {
        profileId: "openai:automation-test",
        credential: { type: "api_key", provider: "openai", key: "synthetic-automation-test-key" },
      },
    ],
  });
});

function addJob(tools: CreatorTransportTools, name: string, overrides: Record<string, unknown>) {
  return tools.invoke(AUTOMATIONS_TOOL_NAME, {
    action: "add",
    job: {
      name,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "current",
      payload: { kind: "agentTurn", message: "Check status" },
      delivery: { mode: "none" },
      ...overrides,
    },
  });
}

it("edits the requester’s personal automations from any conversation without borrowing its owner", async () => {
  fixture.context.resolveGatewayContext = () => fixture.context;
  const alice = ensureProfileForEmail("automation-alice@example.test").id;
  const bob = ensureProfileForEmail("automation-bob@example.test").id;
  const first = { sessionKey: "agent:main:dashboard:first", sessionId: "first" };
  const second = { sessionKey: "agent:main:subagent:second", sessionId: "second" };
  config.agents = { ...config.agents, entries: { ...config.agents?.entries, garden: {} } };
  setRuntimeConfigSnapshot(config);
  const shared = { sessionKey: "agent:garden:dashboard:shared", sessionId: "shared" };
  const sessionRow = (
    session: typeof first,
    creator: string,
    owner: string,
    runHistory = false,
  ) => {
    const entry = {
      ...(runHistory
        ? { cronRunContinuation: { lifecycleRevision: "1", phase: "ready" as const } }
        : {}),
      sessionId: session.sessionId,
      updatedAt: 1,
      lifecycleRevision: "1",
      spawnedBy: session === second ? first.sessionKey : undefined,
      createdActor: { type: "human", source: "profile", id: creator } as const,
      owner: { actor: { type: "human", id: owner } as const },
    };
    replaceSessionEntrySync({ sessionKey: session.sessionKey }, entry);
    return { ...session, entry };
  };
  const byAlice = sessionRow(first, alice, bob);
  const assignedAlice = sessionRow(second, bob, alice);
  const byBob = sessionRow(shared, bob, bob);
  const taskByBob = sessionRow(
    { sessionKey: "agent:garden:subagent:bob-task", sessionId: "bob-task" },
    bob,
    bob,
  );
  const generations = new SharedGatewaySessionGenerationState({ current: "old", required: null });
  fixture.context.sharedGatewaySessionGenerationState = generations;
  let sequence = 0;
  const turn = async (
    profileId: string,
    session: typeof byAlice,
    work: (tools: CreatorTransportTools) => Promise<void>,
    transport: "embedded" | "cli" = "embedded",
    incognito = false,
    canRefresh = true,
  ) => {
    const client = createOperatorClient({ profileId, scopes: ["operator.write"] });
    client.usesSharedGatewayAuth = true;
    client.sharedGatewaySessionGeneration = generations.current;
    client.internal = { authenticatedOperator: true, authenticatedControlUi: true };
    client.authPolicy = captureGatewayAuthPolicy(config, { role: "operator", authMethod: "token" });
    const source = expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client,
        context: fixture.context,
        sourceAuthority: null,
      }),
      "signed-in operator",
    );
    const authority = canRefresh
      ? source.authority
      : createTestOperatorAuthority({ ...source.authority, recoverySnapshot: undefined });
    const runId = "personal-" + ++sequence;
    const options = {
      runId,
      resolvedSessionKey: session.sessionKey,
      client,
      grant: authority.grant,
      operatorAuthority: authority,
      spawnedBy: session.entry.spawnedBy,
      hasExplicitOrigin: false,
      hasRestoredCronContinuation: session.entry.cronRunContinuation !== undefined,
      isIncognito: incognito,
      isSystemGenerated: false,
      turnKind: "main" as const,
      isDirectExternalUser: true,
    };
    if (options.hasRestoredCronContinuation) {
      expect(
        resolveGatewayChatCronCreatorAuthorityAdmission({ ...options, isSystemGenerated: true }),
      ).toBeUndefined();
      expect(
        resolveGatewayChatCronCreatorAuthorityAdmission({
          ...options,
          isDirectExternalUser: false,
        }),
      ).toBeUndefined();
    }
    const admitted = expectDefined(
      resolveGatewayChatCronCreatorAuthorityAdmission(options),
      "chat admission",
    );
    try {
      await withPluginRuntimeGatewayRequestScope(
        { client, context: fixture.context, isWebchatConnect: () => false },
        () =>
          inRun(
            runId,
            admitted,
            boundTo(fixture, async (_identity, run, creator) => {
              const tools = await createCreatorTransportTools({
                transport,
                config,
                admitted: run,
                creator,
                senderIsOwner: false,
                session,
              });
              try {
                await work(tools);
              } finally {
                if (tools.mcpCapture) {
                  revokeMcpLoopbackClientGrant(tools.mcpCapture.token);
                }
              }
            }),
            authority,
            { sessionKey: session.sessionKey, operatorProfileId: profileId },
            session,
          ),
      );
    } finally {
      source.release();
    }
  };
  const save = (tools: CreatorTransportTools, name: string) =>
    addJob(tools, name, { enabled: false, payload: { ...timedPayload, toolsAllow: [] } });
  await turn(alice, byAlice, async (tools) => {
    await save(tools, "Alice watch");
  });
  const original = expectDefined(
    (await fixture.read()).find((j) => j.name === "Alice watch"),
    "watch on disk",
  );
  expect(original.operatorSource?.source.snapshot.sharedGeneration).toBe("old");
  generations.publish({ current: "new", required: "new" });
  await turn(alice, byAlice, async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: original.id,
      job: { description: "Creator notes" },
    });
  });
  expect((await fixture.read()).find((job) => job.id === original.id)).toMatchObject({
    description: "Creator notes",
    operatorSource: original.operatorSource,
  });
  const administrator = createOperatorClient({ profileId: bob, scopes: ["operator.admin"] });
  administrator.internal = { authenticatedOperator: true, authenticatedControlUi: true };
  administrator.authPolicy = captureGatewayAuthPolicy(config, {
    role: "operator",
    authMethod: "token",
  });
  const adminSource = expectDefined(
    await prepareGatewayOperatorRunAuthority({
      client: administrator,
      context: fixture.context,
      sourceAuthority: null,
    }),
    "administrator sign-in",
  );
  administrator.internal = {
    ...administrator.internal,
    operatorRunAuthority: adminSource.authority,
  };
  const adminCapture = captureGatewayDeviceRevocation(
    fixture.context,
    { role: "operator" },
    () => true,
  );
  try {
    const legacyWatch = (ownerId?: string, enabled = false, trigger?: { script: string }) =>
      cronService.add(
        {
          name: "Unsealed legacy watch",
          enabled,
          trigger,
          agentId: "main",
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "Legacy work", toolsAllow: [] },
          delivery: { mode: "none" },
        },
        ownerId ? { createdActor: { type: "human", source: "profile", id: ownerId } } : {},
      );
    const adminUpdate = (
      id: string,
      patch: Record<string, unknown>,
      expectedConfigRevision?: string,
    ) =>
      dispatchGatewayRequestInProcess(
        "cron.update",
        { id, patch, expectedConfigRevision },
        {
          client: administrator,
          context: fixture.context,
          hasCurrentClientAuthority: adminCapture.isCurrent,
        },
      );
    const unsealed = await legacyWatch(alice);
    for (const patch of [
      { description: "Administrator metadata save" },
      { name: unsealed.name, payload: unsealed.payload },
    ]) {
      await adminUpdate(unsealed.id, patch);
      expect((await cronService.readJob(unsealed.id))?.operatorSource).toBeUndefined();
    }
    const legacy = expectDefined(await cronService.readJob(unsealed.id), "legacy watch");
    const saveLegacy = (job: typeof legacy, patch: Record<string, unknown>) =>
      adminUpdate(job.id, patch, resolveCronJobConfigRevision(job));
    for (const trigger of [undefined, { script: "return { fire: false };" }]) {
      const active = await legacyWatch(alice, true, trigger);
      await saveLegacy(active, {
        enabled: true,
        name: active.name,
        payload: { kind: "agentTurn", message: "Legacy work" },
        schedule: { kind: "every", everyMs: 120_000 },
      });
      const rescheduled = (await fixture.read()).find((job) => job.id === active.id);
      expect(rescheduled).toMatchObject({
        enabled: true,
        ownerProfileId: alice,
        schedule: { everyMs: 120_000 },
      });
      expect(rescheduled?.operatorSource).toBeUndefined();
      expect(rescheduled?.trigger).toEqual(trigger);
    }
    const before = await fixture.read();
    expect(legacy.ownerProfileId).toBe(alice);
    for (const patch of [
      { enabled: true },
      { enabled: true, name: legacy.name, payload: legacy.payload },
    ]) {
      await expect(saveLegacy(legacy, patch)).rejects.toMatchObject({
        message: expect.stringMatching(/ask the automation.s owner to enable it/i),
        details: { code: "automation-owner-enable-required" },
      });
      expect(await cronService.readJob(legacy.id)).toEqual(legacy);
      expect(await fixture.read()).toEqual(before);
    }
    await saveLegacy(legacy, {
      enabled: true,
      name: legacy.name,
      payload: { ...legacy.payload, message: "Updated work" },
    });
    expect(
      (await cronService.readJob(unsealed.id))?.operatorSource?.source.snapshot.profileId,
    ).toBe(bob);
    for (const ownerId of [bob, undefined]) {
      const job = await legacyWatch(ownerId);
      expect(job.ownerProfileId).toBe(ownerId);
      await saveLegacy(job, { enabled: true, name: job.name, payload: job.payload });
      expect((await fixture.read()).find((j) => j.id === job.id)).toMatchObject({
        enabled: true,
        operatorSource: { source: { snapshot: { profileId: bob } } },
      });
    }
    for (const patch of [
      { description: "Administrator metadata save" },
      { name: original.name, payload: original.payload },
    ]) {
      await adminUpdate(original.id, patch);
      expect((await cronService.readJob(original.id))?.operatorSource).toEqual(
        original.operatorSource,
      );
    }
  } finally {
    adminCapture.release();
    adminSource.release();
  }
  await turn(alice, assignedAlice, async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: original.id,
      job: { payload: { kind: "agentTurn", message: "Updated from second chat" } },
    });
    await save(tools, "Second watch");
    expect(
      await tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "list", includeDisabled: true }),
    ).toMatchObject({
      details: { jobs: expect.arrayContaining([expect.objectContaining({ id: original.id })]) },
    });
  });
  const saved = await fixture.read();
  expect(saved.find((j) => j.id === original.id)).toMatchObject({
    ownerProfileId: alice,
    owner: original.owner,
    scheduledToolPolicy: original.scheduledToolPolicy,
    sourceConversation: original.sourceConversation,
    enabled: false,
    payload: { message: "Updated from second chat", toolsAllow: [] },
  });
  expect(saved.find((j) => j.name === "Second watch")?.ownerProfileId).toBe(alice);
  const updated = expectDefined(
    saved.find((j) => j.id === original.id),
    "updated watch",
  );
  expect(original.operatorSource?.source.snapshot.profileId).toBe(alice);
  expect(updated.operatorSource?.source.snapshot.profileId).toBe(alice);
  expect(updated.operatorSource?.source.snapshot.sharedGeneration).toBe("new");
  await turn(bob, byBob, async (tools) => {
    await expect(
      tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "get", jobId: original.id }),
    ).rejects.toThrow(/not found/i);
    await expect(
      tools.invoke(AUTOMATIONS_TOOL_NAME, {
        action: "update",
        jobId: original.id,
        job: { name: "Not authorized" },
      }),
    ).rejects.toThrow(/not found/i);
  });
  expect(await fixture.read()).toEqual(saved);
  await turn(alice, byBob, async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: original.id,
      job: { description: "Edited in Bob’s chat" },
    });
  });
  expect((await fixture.read()).find((job) => job.id === original.id)).toMatchObject({
    description: "Edited in Bob’s chat",
    ownerProfileId: alice,
    owner: original.owner,
  });
  await ensureMcpLoopbackServer();
  try {
    await turn(
      alice,
      taskByBob,
      async (tools) => {
        await tools.invoke(AUTOMATIONS_TOOL_NAME, {
          action: "update",
          jobId: original.id,
          job: { description: "Updated through CLI" },
        });
        await save(tools, "CLI watch");
        await expect(
          tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "run", jobId: original.id }),
        ).rejects.toThrow();
      },
      "cli",
    );
  } finally {
    await closeMcpLoopbackServer();
  }
  const cliJobs = await fixture.read();
  expect(cliJobs.find((j) => j.id === original.id)?.description).toBe("Updated through CLI");
  expect(cliJobs.find((j) => j.name === "CLI watch")?.ownerProfileId).toBe(alice);
  const privateChat = { ...byBob, sessionKey: "agent:main:incognito:owner-editor" };
  await turn(
    alice,
    privateChat,
    async (tools) => {
      await tools.invoke(AUTOMATIONS_TOOL_NAME, {
        action: "update",
        jobId: original.id,
        job: { description: "Edited privately" },
      });
      await expect(save(tools, "Not an incognito create grant")).rejects.toThrow(/automation add/i);
    },
    "embedded",
    true,
  );
  const privateEdit = (await fixture.read()).find((j) => j.id === original.id);
  expect(privateEdit).toMatchObject({
    description: "Edited privately",
    owner: original.owner,
    sourceConversation: original.sourceConversation,
  });
  expect(privateEdit?.operatorSource?.source).toEqual(
    cliJobs.find((j) => j.id === original.id)?.operatorSource?.source,
  );
  const runHistory = sessionRow(
    { sessionKey: "agent:garden:cron:watch:run:history", sessionId: "history" },
    bob,
    bob,
    true,
  );
  await turn(alice, runHistory, async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: original.id,
      job: { description: "Edited by a human in watch history" },
    });
    await expect(save(tools, "Not a scheduled creation grant")).rejects.toThrow(/automation add/i);
  });
  expect((await fixture.read()).find((j) => j.id === original.id)).toMatchObject({
    description: "Edited by a human in watch history",
    owner: original.owner,
  });
  const uiJob = await cronService.add(
    {
      name: "Dashboard watch",
      enabled: true,
      agentId: "main",
      schedule: { kind: "every", everyMs: 60000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Original", toolsAllow: [] },
      delivery: { mode: "none" },
    },
    {
      createdActor: { type: "human", source: "profile", id: alice },
      scheduledToolPolicy: { version: 1, mode: "trusted" },
    },
  );
  await turn(
    alice,
    privateChat,
    async (tools) => {
      await tools.invoke(AUTOMATIONS_TOOL_NAME, {
        action: "update",
        jobId: uiJob.id,
        job: { payload: { kind: "agentTurn", message: "Edited dashboard watch", toolsAllow: [] } },
      });
      await expect(
        tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "run", jobId: uiJob.id }),
      ).rejects.toThrow();
    },
    "embedded",
    true,
  );
  expect((await fixture.read()).find((j) => j.id === uiJob.id)).toMatchObject({
    enabled: true,
    ownerProfileId: alice,
    owner: { agentId: "main", sessionKey: `agent:main:cron:${uiJob.id}` },
    operatorSource: { source: { kind: "gateway", snapshot: { profileId: alice } } },
    scheduledToolPolicy: { mode: "account", ownerSessionKey: `agent:main:cron:${uiJob.id}` },
    payload: { message: "Edited dashboard watch" },
  });
  const storePath = fixture.context.cronStorePath;
  for (const [jobId, canRefresh] of [
    [uiJob.id, false],
    [uiJob.id, true],
    [original.id, false],
    [original.id, true],
  ] as const) {
    const staleStore = await loadCronStore(storePath);
    const staleJob = expectDefined(
      staleStore.jobs.find((job) => job.id === jobId),
      "saved job",
    );
    const staleSource = expectDefined(staleJob.operatorSource, "saved sign-in");
    expect(staleSource.source.kind === "gateway").toBe(jobId === uiJob.id);
    staleJob.enabled = true;
    staleSource.executionRevision = "retained-stale-execution";
    await saveCronStore(storePath, staleStore);
    await turn(
      alice,
      byBob,
      async (tools) => {
        await tools.invoke(AUTOMATIONS_TOOL_NAME, {
          action: "update",
          jobId,
          job: { enabled: false },
        });
      },
      "embedded",
      false,
      canRefresh,
    );
    const paused = await fixture.read();
    expect(paused.find((job) => job.id === jobId)).toMatchObject({
      enabled: false,
      operatorSource: staleSource,
    });
    await turn(
      alice,
      byBob,
      async (tools) => {
        const update = (job: Record<string, unknown>) =>
          tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "update", jobId, job });
        await expect(update({ enabled: true })).rejects.toThrow(
          /did not change.*sign-in.*Automations/i,
        );
        await expect(update({ schedule: { kind: "every", everyMs: 7_200_000 } })).rejects.toThrow(
          /sign-in.*Automations/i,
        );
        expect(await fixture.read()).toEqual(paused);
      },
      "embedded",
      false,
      false,
    );
    await turn(alice, byBob, async (tools) => {
      await tools.invoke(AUTOMATIONS_TOOL_NAME, {
        action: "update",
        jobId,
        job: {
          enabled: true,
          payload: {
            kind: "agentTurn",
            message: `Reauthorized watch after ${canRefresh ? "signed-in" : "personal"} pause`,
            toolsAllow: [],
          },
        },
      });
    });
    const reauthorized = (await fixture.read()).find((job) => job.id === jobId);
    expect(reauthorized?.enabled).toBe(true);
    expect(reauthorized?.operatorSource?.executionRevision).not.toBe(staleSource.executionRevision);
  }
  await cronService.update(original.id, { enabled: false });
  await cronService.update(original.id, { ownerProfileId: bob });
  await turn(bob, byBob, async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: original.id,
      job: {
        enabled: true,
        payload: { kind: "agentTurn", model: "openai/gpt-4.1@openai:automation-test" },
      },
    });
  });
  const active = expectDefined(
    (await fixture.read()).find((j) => j.id === original.id),
    "reauthorized watch",
  );
  expect(active.enabled).toBe(true);
  expect(active.ownerTransferPending).toBeUndefined();
  expect(active.operatorSource?.source.snapshot.profileId).toBe(bob);
  await turn(alice, byAlice, async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: original.id,
      job: { schedule: { kind: "every", everyMs: 7200000 } },
    });
  });
  const rescheduled = expectDefined(
    (await fixture.read()).find((j) => j.id === original.id),
    "rescheduled watch",
  );
  expect(rescheduled).toMatchObject({
    enabled: true,
    schedule: { everyMs: 7200000 },
    ownerProfileId: bob,
  });
  expect(rescheduled.operatorSource?.source).toEqual(active.operatorSource?.source);
  await turn(alice, byBob, async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: original.id,
      job: { payload: { kind: "agentTurn", message: "Creator edited after transfer" } },
    });
  });
  expect((await fixture.read()).find((j) => j.id === original.id)).toMatchObject({
    enabled: false,
    ownerProfileId: bob,
    ownerTransferPending: true,
    payload: { message: "Creator edited after transfer" },
  });
});

it.each([false, true])("reauthorizes a held parent (legacySource=%s)", async (legacySource) => {
  fixture.context.resolveGatewayContext = () => fixture.context;
  const alice = ensureProfileForEmail("bind-alice@example.test").id;
  const bob = ensureProfileForEmail("bind-bob@example.test").id;
  const principals = [alice, bob].map(
    (profileId, index): Extract<OpenClawIdTunnelPrincipal, { kind: "member" }> => ({
      kind: "member",
      peerKey: `iroh:${String(index + 1).repeat(64)}`,
      accountId: profileId,
      role: "admin",
      authority: { clawId: "bind-claw", rootPub: "bind-root", listedSeq: 1 },
    }),
  );
  for (const profileId of [alice, bob]) {
    setUserProfileRole(profileId, "admin");
    linkOpenClawIdUserProfile({ profileId, accountId: profileId, email: null }, {});
  }
  config.gateway = { openclawId: { enabled: true }, roles: { definitions: MEMBER_ROLE_PRESETS } };
  setRuntimeConfigSnapshot(config);
  setOpenClawIdMemberAccountLookup((id) => id === alice || id === bob);
  setOpenClawIdTunnelPrincipalLookup((key) =>
    principals.find((principal) => principal.peerKey === key),
  );
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  replaceSessionEntrySync(
    { sessionKey: SESSION },
    {
      sessionId: SESSION_ID,
      updatedAt: 1,
      lifecycleRevision: "bind-parent",
      createdActor: { type: "human", source: "profile", id: alice },
      owner: { actor: { type: "human", id: bob } },
    },
  );
  const clientFor = (profileId: string) => {
    const client = createOperatorClient({ profileId, scopes: ["operator.admin"] });
    client.internal = {
      authenticatedOperator: true,
      authenticatedControlUi: true,
      openclawIdPrincipal: principals.find((principal) => principal.accountId === profileId),
      operatorAccessAuthority: null,
    };
    client.authPolicy = captureGatewayAuthPolicy(config, {
      role: "operator",
      authMethod: "trusted-proxy",
    });
    return client;
  };
  const creator = clientFor(alice);
  const job = await cronService.add(
    {
      name: "Held parent bind",
      enabled: false,
      agentId: "main",
      sessionKey: SESSION,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Continue authorized work", toolsAllow: [] },
      delivery: { mode: "none" },
      owner: ownedJob.owner,
    },
    {
      createdActor: { type: "human", source: "profile", id: alice },
      scheduledToolPolicy: { version: 1, ...ownedJob.scheduledToolPolicy, mode: "account" },
    },
  );
  await cronService.update(job.id, { ownerProfileId: bob });
  const original = expectDefined(
    await prepareGatewayOperatorRunAuthority({
      client: creator,
      context: fixture.context,
      sourceAuthority: null,
    }),
    "original owner source",
  );
  const legacyBoundSource = expectDefined(
    captureScheduledOperatorSource({
      authority: original.authority,
      agentId: "main",
      sourceRunId: "bind-owner",
      independent: true,
    }),
    "previous bind source",
  );
  try {
    await withPluginRuntimeGatewayRequestScope(
      { client: creator, context: fixture.context, isWebchatConnect: () => false },
      () =>
        inRun(
          "bind-owner",
          admission("bind-owner", creator),
          boundTo(fixture, async (_identity, admitted, capability) => {
            const tools = await createCreatorTransportTools({
              transport: "embedded",
              config,
              admitted,
              creator: capability,
              senderIsOwner: true,
            });
            await tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "bind", jobId: job.id });
          }),
          original.authority,
        ),
    );
  } finally {
    original.release();
  }
  const bound = expectDefined(await cronService.readJob(job.id), "bound held job");
  expect(bound).toMatchObject({
    ownerProfileId: bob,
    enabled: false,
    ownerTransferPending: true,
    sourceConversation: { sessionKey: SESSION, sessionId: SESSION_ID },
  });
  expect(bound.operatorSource).toBeUndefined();
  await cronService.run(job.id, "force");
  expect((await cronService.readJob(job.id))?.state.lastError).toContain(
    "fresh execution authority",
  );
  if (legacySource) {
    const previousStore = await loadCronStore(fixture.context.cronStorePath);
    const previousBind = expectDefined(
      previousStore.jobs.find((row) => row.id === job.id),
      "previous bound row",
    );
    previousBind.operatorSource = {
      source: legacyBoundSource,
      executionRevision: resolveCronOperatorExecutionRevision(previousBind),
    };
    await saveCronStore(fixture.context.cronStorePath, previousStore);
  } else {
    const nonrecipientCapture = captureGatewayDeviceRevocation(
      fixture.context,
      { role: "operator" },
      () => true,
    );
    try {
      await dispatchGatewayRequestInProcess(
        "cron.update",
        { id: job.id, patch: { description: "Nonrecipient metadata save" } },
        {
          client: creator,
          context: fixture.context,
          hasCurrentClientAuthority: nonrecipientCapture.isCurrent,
        },
      );
    } finally {
      nonrecipientCapture.release();
    }
    expect(await cronService.readJob(job.id)).toMatchObject({ ownerTransferPending: true });
    expect((await cronService.readJob(job.id))?.operatorSource).toBeUndefined();
  }
  const recipient = clientFor(bob);
  const capture = captureGatewayDeviceRevocation(fixture.context, { role: "operator" }, () => true);
  try {
    const save = (current: typeof bound, patch: Record<string, unknown>) =>
      dispatchGatewayRequestInProcess(
        "cron.update",
        { id: job.id, expectedConfigRevision: resolveCronJobConfigRevision(current), patch },
        {
          client: recipient,
          context: fixture.context,
          hasCurrentClientAuthority: capture.isCurrent,
        },
      );
    const before = expectDefined(await cronService.readJob(job.id), "held before metadata edit");
    await save(before, { displayName: "Recipient label" });
    const held = expectDefined(await cronService.readJob(job.id), "held after metadata edit");
    expect(held).toMatchObject({ displayName: "Recipient label", ownerTransferPending: true });
    expect(held.operatorSource).toEqual(before.operatorSource);
    await save(held, { name: bound.name, payload: bound.payload });
  } finally {
    capture.release();
  }
  const paused = expectDefined(await cronService.readJob(job.id), "recipient authorized job");
  expect(paused.enabled).toBe(false);
  expect(paused.ownerTransferPending).toBeUndefined();
  expect(paused.operatorSource?.source.snapshot.profileId).toBe(bob);
  await dispatchGatewayRequestInProcess(
    "cron.update",
    { id: job.id, patch: { enabled: true } },
    { client: recipient, context: fixture.context, hasCurrentClientAuthority: () => true },
  );
  const saved = expectDefined(await cronService.readJob(job.id), "resumed recipient job");
  expect(saved.ownerTransferPending).toBeUndefined();
  expect(saved.operatorSource?.source.snapshot.profileId).toBe(bob);
  const restored = expectDefined(
    await restoreCronOperatorSource({
      job: saved,
      context: fixture.context,
      deliveryAttemptFence: null,
      sourceGuard() {},
    }),
    "recipient source",
  );
  const occurrence = await admitScheduledOccurrence({
    cfg: config,
    job: saved,
    agentId: "main",
    trigger: "cron",
  });
  try {
    expect(restored.authority.profileId).toBe(bob);
    const execution = await occurrence.mint({
      cfg: config,
      agentId: "main",
      runId: "bound-recipient",
      runSessionKey: "agent:main:cron:bound-recipient",
      operatorAuthority: restored.authority,
    });
    try {
      expect(execution.result).toMatchObject({ status: "ready" });
    } finally {
      execution.release();
    }
  } finally {
    occurrence.release();
    restored.release();
  }
});

it.each([
  { scope: "operator.cron", ocid: false, target: "current" },
  { scope: "operator.write", ocid: false, target: "current" },
  { scope: "operator.write", ocid: true, target: "isolated" },
  { scope: "operator.write", ocid: true, target: "main" },
])(
  "admits $scope automation creation without owner authority (OCID=$ocid target=$target)",
  async ({ scope, ocid, target }) => {
    const profile = ensureProfileForEmail("scoped-cron@example.test");
    const client = createOperatorClient({ profileId: profile.id, scopes: [scope] });
    const principal: OpenClawIdTunnelPrincipal = {
      kind: "member",
      peerKey: `iroh:${"ec".repeat(32)}`,
      accountId: "script-creator",
      role: "display-only",
      authority: { clawId: "creator-claw", rootPub: "creator-root", listedSeq: 1 },
    };
    if (ocid) {
      setUserProfileRole(profile.id, "operator");
      linkOpenClawIdUserProfile(
        { profileId: profile.id, accountId: principal.accountId, email: null },
        {},
      );
      setOpenClawIdMemberAccountLookup((accountId) => accountId === principal.accountId);
      config.gateway = {
        ...config.gateway,
        openclawId: { enabled: true },
        roles: {
          ...config.gateway?.roles,
          definitions: {
            ...config.gateway?.roles?.definitions,
            operator: structuredClone(MEMBER_ROLE_PRESETS.operator),
          },
        },
      };
      setRuntimeConfigSnapshot(config);
      setOpenClawIdTunnelPrincipalLookup(() => principal);
    }
    client.internal = {
      authenticatedOperator: true,
      ...(ocid ? { openclawIdPrincipal: principal } : {}),
    };
    client.authPolicy = captureGatewayAuthPolicy(config, {
      role: "operator",
      authMethod: ocid ? "trusted-proxy" : "token",
    });
    const original = expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client,
        context: fixture.context,
        sourceAuthority: null,
      }),
      "authenticated source",
    );
    const creatorAdmission = expectDefined(
      admission("restricted-creator", client),
      "cron admission",
    );
    expect(creatorAdmission.managementEntitlement).toBeUndefined();
    expect(creatorAdmission.callerOrigin).toEqual({ kind: "unknown" });
    try {
      await withPluginRuntimeGatewayRequestScope(
        { client, context: fixture.context, isWebchatConnect: () => false },
        () =>
          inRun(
            "restricted-creator",
            creatorAdmission,
            boundTo(fixture, async (_identity, admitted, creator) => {
              const tools = await createCreatorTransportTools({
                transport: "embedded",
                config,
                admitted,
                creator,
                senderIsOwner: false,
              });
              const result = await addJob(tools, "Restricted caller job", {
                ...(ocid ? { sessionTarget: target } : {}),
                payload: ocid
                  ? { kind: "script", script: "return {}", timeoutSeconds: 30 }
                  : { ...timedPayload },
              });
              expect(result).toHaveProperty("details.id");
              const jobs = await fixture.read();
              expect(jobs).toMatchObject([
                {
                  ...ownedJob,
                  payload: {
                    toolsAllow: ocid ? [AUTOMATIONS_TOOL_NAME] : ["*"],
                    timeoutSeconds: ocid ? 30 : 0,
                  },
                },
              ]);
              if (ocid) {
                expect(jobs[0]?.payload).toHaveProperty("toolsAllowIsDefault", true);
              } else {
                expect(jobs[0]?.payload).not.toHaveProperty("toolsAllowIsDefault");
              }
              expect(jobs[0]?.operatorSource?.source.snapshot.scopes).toEqual([scope]);
              if (!ocid) {
                await addJob(tools, "Converted reminder", {
                  sessionTarget: "main",
                  payload: { kind: "systemEvent", text: "Reminder" },
                });
                const reminder = expectDefined(
                  (await fixture.read()).find((job) => job.name === "Converted reminder"),
                  "saved reminder",
                );
                await tools.invoke(AUTOMATIONS_TOOL_NAME, {
                  action: "update",
                  jobId: reminder.id,
                  job: { sessionTarget: "isolated", payload: { ...timedPayload } },
                });
                const converted = expectDefined(
                  (await fixture.read()).find((job) => job.id === reminder.id),
                  "converted reminder",
                );
                expect(converted.sourceConversation?.sessionKey).toBe(SESSION);
                expect(converted.operatorSource?.source.snapshot.scopes).toEqual([scope]);
              }
              if (ocid) {
                expect(jobs[0]?.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(
                  principal,
                );
              }
            }),
            original.authority,
          ),
      );
    } finally {
      original.release();
      if (ocid) {
        setOpenClawIdTunnelPrincipalLookup(undefined);
      }
    }
  },
);
it.each(["operator.cron", "operator.write"])(
  "persists only owned jobs through signed %s requester grants, also after device revocation",
  async (scope) => {
    const caller = captureGatewayDeviceRevocation(
      fixture.context,
      { deviceId: "scoped-creator-device", role: "operator" },
      () => true,
    );
    const client = createOperatorClient({ profileName: "scoped-cron", scopes: [scope] });
    const runId = "signed-scoped-creator";
    const creatorAdmission = expectDefined(admission(runId, client), "scoped creator admission");
    const job = {
      name: "Signed requester job",
      schedule: { kind: "every" as const, everyMs: 60_000 },
      sessionTarget: "current" as const,
      sessionKey: SESSION,
      wakeMode: "next-heartbeat" as const,
      payload: { ...timedPayload, kind: "agentTurn" as const, toolsAllow: [] },
      delivery: { mode: "none" as const },
    };
    try {
      await inRun(
        runId,
        creatorAdmission,
        boundTo(fixture, async (identity, admitted, creator) => {
          expect(creator).toMatchObject({
            callerOrigin: { kind: "unknown" },
            callerScopedCreation: true,
          });
          expect(creator?.managementEntitlement).toBeUndefined();
          const mint = expectDefined(bindCronRequesterGrant(runId), "requester grant issuer");
          const request = async (method: string, params: Record<string, unknown>) => {
            const token = await mintAgentRuntimeIdentityToken({
              agentId: identity.agentId,
              sessionKey: identity.sessionKey,
              operationalRunInstance: identity.operationalRunInstance,
              cronCreatorAuthorityGrant: mint(),
            });
            const signedIdentity = expectDefined(
              await verifyAgentRuntimeIdentityToken(token),
              "verified requester identity",
            );
            expect(signedIdentity.cronToolsAllowCapture).toBeUndefined();
            expect(signedIdentity.cronManagementGrant).toBeUndefined();
            expect(signedIdentity.turnSourceLocal).toBeUndefined();
            const signedClient = createSyntheticPluginRuntimeClient({ scopes: [scope] });
            signedClient.internal!.agentRuntimeIdentity = signedIdentity;
            return dispatchGatewayRequestInProcess(method, params, {
              client: signedClient,
              context: fixture.context,
            });
          };
          await request("cron.add", job);
          const jobs = await fixture.read();
          expect(jobs).toMatchObject([{ name: job.name, ...ownedJob }]);
          expect(jobs[0]?.toolsAllowProvenance).toBeUndefined();
          expect(jobs[0]?.runtimeAuthority).toBeUndefined();
          for (const owner of [
            { ...ownedJob.owner, sessionKey: "agent:main:foreign-conversation" },
            { ...ownedJob.owner, accountId: "foreign-account" },
          ]) {
            const foreign = await cronService.add(
              { ...job, name: "Foreign job", enabled: true, agentId: "main", owner },
              {
                scheduledToolPolicy: {
                  version: 1,
                  mode: "account",
                  ownerSessionKey: owner.sessionKey,
                  ownerAccountId: owner.accountId,
                },
              },
            );
            const before = await fixture.read();
            await expect(
              request("cron.update", {
                id: foreign.id,
                patch: { name: "Must not change" },
              }),
            ).rejects.toThrow(`Automation not found: ${foreign.id}.`);
            expect(await fixture.read()).toEqual(before);
          }
          invalidateGatewayDeviceRevocation(fixture.context, "scoped-creator-device", "operator");
          await request("cron.add", { ...job, name: "After device revocation" });
          expect((await fixture.read()).map((entry) => entry.name)).toContain(
            "After device revocation",
          );
          expect(getAdmittedRunDelegatedAuthority(admitted)).toBeDefined();
          expect(creator).toMatchObject({ active: true, signal: { aborted: false } });
        }),
      );
    } finally {
      fixture.release.resolve();
      caller.release();
    }
  },
);

it.each([
  ["cli", "local", "device"],
  ["embedded", "local", "device"],
  ["embedded", "remote", "device"],
  ["embedded", "remote-chat", "device"],
  ["embedded", "template-setup", "device"],
  ["embedded", "local", "skill selection"],
] as const)(
  "keeps a real %s %s creator mutation admitted on %s change, fencing only session data",
  { timeout: 30_000 },
  async (transport, origin, reason) => {
    const { release } = fixture;
    const caller = captureGatewayDeviceRevocation(
      fixture.context,
      { deviceId: "creator-device", role: "operator" },
      () => true,
    );
    const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
    client.internal = origin === "local" ? { isLocalClient: true } : { controlUiAdmin: true };
    const runId = `original-${transport}-creator`;
    const creatorAdmission = expectDefined(
      origin === "template-setup"
        ? resolveGatewayTemplateSetupCronAuthorityAdmission({
            runId,
            resolvedSessionKey: SESSION,
            client,
            grant: decideTurnGrant(client.connect.scopes ?? []),
            inputProvenance: { kind: "internal_system", sourceTool: "template_add_setup" },
            hasExplicitOrigin: false,
            hasRestoredCronContinuation: false,
            isIncognitoEntry: false,
            isSystemGenerated: true,
            turnKind: "main",
          })
        : origin === "remote-chat"
          ? resolveGatewayChatCronCreatorAuthorityAdmission({
              runId,
              resolvedSessionKey: SESSION,
              client,
              grant: decideTurnGrant(client.connect.scopes ?? []),
              hasExplicitOrigin: false,
              hasRestoredCronContinuation: false,
              isIncognito: false,
              isSystemGenerated: false,
              turnKind: "main",
              isDirectExternalUser: true,
            })
          : admission(runId, client),
      "fresh operator admission",
    );
    let transportTools: CreatorTransportTools | undefined;
    try {
      if (transport === "cli") {
        await ensureMcpLoopbackServer();
      }
      await inRun(
        runId,
        creatorAdmission,
        boundTo(fixture, async (_identity, admitted, capability) => {
          const creator = expectDefined(capability, "creator capability");
          const delegated = expectDefined(
            getAdmittedRunDelegatedAuthority(admitted),
            "admitted run",
          );
          const tools = await createCreatorTransportTools({
            transport,
            config,
            admitted,
            creator,
            senderIsOwner: hasGatewayAdminScope(client),
          });
          transportTools = tools;
          const invoke = (name: string) =>
            addJob(tools, name, {
              wakeMode: "next-heartbeat",
              ...(origin === "template-setup"
                ? { enabled: false, declarationKey: "template:main:status" }
                : {}),
              payload: { ...timedPayload },
            });

          await invoke("Live creator");
          const before = await fixture.read();
          expect(before).toMatchObject([
            {
              name: "Live creator",
              ...ownedJob,
              sessionKey: SESSION,
              sessionTarget: "current",
              payload: {
                kind: "agentTurn",
                timeoutSeconds: 0,
                toolsAllow: ["*"],
              },
              toolsAllowProvenance: {
                source: "final-executable-surface",
                callerOrigin: { kind: origin === "local" ? "local" : "unknown" },
              },
            },
          ]);
          if (origin === "template-setup") {
            expect(before[0]).toMatchObject({
              enabled: false,
              declarationKey: "template:main:status",
            });
          }
          expect(before[0]?.payload).not.toHaveProperty("toolsAllowIsDefault");
          expect(before[0]?.runtimeAuthority).toBeUndefined();
          if (reason === "device") {
            invalidateGatewayDeviceRevocation(fixture.context, "creator-device", "operator");
            await invoke("After device revocation");
            expect((await fixture.read()).map((entry) => entry.name)).toContain(
              origin === "template-setup" ? "Live creator" : "After device revocation",
            );
          } else {
            await fixture.rejectMutation(
              () => invoke("Revoked creator"),
              /Creator session changed before scheduling/,
              () => {
                const session = expectDefined(
                  loadSessionEntry({ sessionKey: SESSION }),
                  "creator session",
                );
                const updated = {
                  ...session,
                  skillLibrarySelections: [
                    {
                      skillId: "00000000-0000-4000-8000-000000000001",
                      revision: "b".repeat(64),
                      name: "Selected skill",
                      ownerProfileId: CREATOR.id,
                    },
                  ],
                };
                replaceSessionEntrySync({ sessionKey: SESSION }, updated);
                expect(loadSessionEntry({ sessionKey: SESSION })).toEqual(updated);
              },
            );
          }
          expect(getAdmittedRunDelegatedAuthority(admitted)).toBe(delegated);
          expect(creator).toMatchObject({ active: true, signal: { aborted: false } });
          if (tools.mcpCapture) {
            expect(deactivateMcpLoopbackClientGrantCapture(tools.mcpCapture)).toBe(true);
          }
        }),
      );
    } finally {
      release.resolve();
      if (transportTools?.mcpCapture) {
        revokeMcpLoopbackClientGrant(transportTools.mcpCapture.token);
      }
      try {
        if (transport === "cli") {
          await closeMcpLoopbackServer();
        }
      } finally {
        caller.release();
      }
    }
  },
);

it.each(["admin", "caller", "non-admin"] as const)(
  "enforces native-app final-write authority: %s",
  async (scenario) => {
    const scope = scenario === "caller" ? "caller" : undefined;
    const caller = captureGatewayDeviceRevocation(
      fixture.context,
      { deviceId: "native-admin-device", role: "operator" },
      () => true,
    );
    config.tools = {
      ...config.tools,
      gatewayPolicy: {
        allow: [AUTOMATIONS_TOOL_NAME],
        actions: { [AUTOMATIONS_TOOL_NAME]: ["list", "get", "update"] },
        automations: { scope },
      },
    };
    setRuntimeConfigSnapshot(config);
    const client = createOperatorClient({
      profileId: CREATOR.id,
      scopes: [scenario === "non-admin" ? "operator.write" : "operator.admin"],
    });
    client.connect.client = {
      id: "openclaw-macos",
      mode: "ui",
      version: "test",
      platform: "macOS",
    };
    client.internal = { authenticatedOperator: true };
    const runId = "native-admin-management";
    const creatorAdmission = resolveGatewayChatCronCreatorAuthorityAdmission({
      runId,
      resolvedSessionKey: SESSION,
      client,
      grant: decideTurnGrant(client.connect.scopes ?? []),
      hasExplicitOrigin: false,
      hasRestoredCronContinuation: false,
      isIncognito: false,
      isSystemGenerated: false,
      turnKind: "main",
      isDirectExternalUser: true,
    });
    const foreign = await cronService.add({
      name: "Foreign automation",
      enabled: false,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      wakeMode: "next-heartbeat",
      payload: { kind: "agentTurn", message: "Original prompt", toolsAllow: [] },
      owner: { agentId: "main", sessionKey: "agent:main:foreign", accountId: "other" },
      delivery: { mode: "none" },
    });
    try {
      await inRun(
        runId,
        creatorAdmission,
        boundTo(fixture, async (_identity, admitted, creator) => {
          const tools = await createCreatorTransportTools({
            transport: "embedded",
            config,
            admitted,
            creator,
            senderIsOwner: false,
          });
          const inventory = await tools.invoke(AUTOMATIONS_TOOL_NAME, {
            action: "list",
            includeDisabled: true,
          });
          expect(inventory).toHaveProperty(
            "details.scope",
            scenario === "non-admin" ? "caller" : (scope ?? "gateway"),
          );
          const update = () =>
            tools.invoke(AUTOMATIONS_TOOL_NAME, {
              action: "update",
              jobId: foreign.id,
              job: { payload: { kind: "agentTurn", message: "Repaired prompt" } },
            });
          if (scope === "caller" || scenario === "non-admin") {
            const before = await fixture.read();
            await expect(update()).rejects.toThrow("not found");
            expect(await fixture.read()).toEqual(before);
            await expect(
              tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "get", jobId: foreign.id }),
            ).rejects.toThrow("not found");
            return;
          }
          await update();
          expect(await fixture.read()).toMatchObject([
            { id: foreign.id, payload: { message: "Repaired prompt" } },
          ]);
        }),
      );
    } finally {
      fixture.release.resolve();
      caller.release();
    }
  },
);
