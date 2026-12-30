import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { createDeferred, withinTest, withTestTimeout } from "../../../test/helpers/promise.js";
import {
  createAdmittedRunOperatorAuthority,
  getAdmittedRunDelegatedAuthority,
} from "../../agents/admitted-run-context.js";
import { persistAuthProfileBatch } from "../../agents/auth-profiles/upsert-with-lock.js";
import {
  bindCronRequesterGrant,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import {
  bindQueuedPersonalCronEditor,
  createReplyCronAuthorityFactory,
} from "../../auto-reply/reply/get-reply-run.cron-requester.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { saveCronStore } from "../../cron/store.js";
import type { CronJobCreate } from "../../cron/types.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { extractFirstTextBlock } from "../../shared/chat-message-content.js";
import { linkUserChannelIdentity } from "../../state/user-channel-identities.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { linkOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import { setDisplayName, setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  mintAgentRuntimeIdentityToken,
  verifyAgentRuntimeIdentityToken,
} from "../agent-runtime-identity-token.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { prepareChannelOperatorAuthority } from "../channel-operator-authority.js";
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
import {
  admitScheduledRequesterGrant,
  decideChannelOwnerPrincipal,
  decideTurnGrant,
} from "../operator-admission.js";
import {
  captureChannelOperatorRunAuthority,
  prepareGatewayOperatorRunAuthority,
} from "../operator-run-authority.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { cronJobInDeclarationConversation } from "./cron-caller-scope.js";
import {
  resolveGatewayChatCronCreatorAuthorityAdmission,
  resolveGatewayTemplateSetupCronAuthorityAdmission,
} from "./cron-creator-authority-admission.js";
import {
  SESSION,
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
  const entered = createTestCheckpoint();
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
        const gate = entered.waitBefore(pending, "Mutation settled before Cron validation");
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
  let sequence = 0;
  const turn = async (
    profileId: string,
    session: typeof byAlice,
    work: (tools: CreatorTransportTools) => Promise<void>,
    transport: "embedded" | "cli" = "embedded",
    incognito = false,
    permission: { scopes?: string[]; readOnly?: boolean } = {},
  ) => {
    const client = createOperatorClient({
      profileId,
      scopes: permission.scopes ?? ["operator.write"],
    });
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
    const runId = "personal-" + ++sequence;
    const options = {
      runId,
      resolvedSessionKey: session.sessionKey,
      client,
      grant: source.authority.grant,
      operatorAuthority: source.authority,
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
    const admitted = resolveGatewayChatCronCreatorAuthorityAdmission(options);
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
                ...(permission.readOnly
                  ? { sessionPermissionPolicy: { mode: "read-only" as const, root: stateDir } }
                  : {}),
              });
              try {
                await work(tools);
              } finally {
                if (tools.mcpCapture) {
                  revokeMcpLoopbackClientGrant(tools.mcpCapture.token);
                }
              }
            }),
            source.authority,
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
  expect(original.ownerProfileId).toBe(alice);
  expect(updated.scopeLimit).toEqual(["operator.write"]);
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
  const ask = (profileId: string, request: object, scopes?: string[]) =>
    turn(
      profileId,
      byAlice,
      async (tools) => {
        await tools.invoke(AUTOMATIONS_TOOL_NAME, { jobId: original.id, ...request });
      },
      "embedded",
      false,
      { scopes },
    );
  const stored = async () =>
    expectDefined(
      (await fixture.read()).find((job) => job.id === original.id),
      "Alice watch",
    );
  const before = await stored();
  for (const request of [
    { action: "update", job: { enabled: false } },
    { action: "update", job: { name: "Bob's label" } },
    { action: "update", job: { payload: { kind: "agentTurn", message: "Bob's instructions" } } },
    { action: "remove" },
  ]) {
    await expect(ask(bob, request), JSON.stringify(request)).rejects.toThrow(
      "Only this automation’s owner or an administrator can change it.",
    );
  }
  expect(await stored()).toEqual(before);
  const declared = {
    declarationKey: "alice-declared",
    enabled: false,
    payload: { ...timedPayload, toolsAllow: [] },
  };
  await turn(alice, byAlice, async (tools) => {
    await addJob(tools, "Alice declared", declared);
    await addJob(tools, "Alice page declaration", { ...declared, declarationKey: "alice-page" });
  });
  const aliceDeclared = expectDefined(
    (await fixture.read()).find((job) => job.name === "Alice declared"),
    "Alice declared",
  );
  const alicePageDeclared = expectDefined(
    (await fixture.read()).find((job) => job.name === "Alice page declaration"),
    "Alice page declaration",
  );
  const admin = ["operator.admin", "operator.write"];
  const bobsDeclaration = {
    ...declared,
    payload: { ...timedPayload, message: "Bob's instructions", toolsAllow: [] },
  };
  const savedResult = (result: unknown) =>
    JSON.parse(expectDefined(extractFirstTextBlock(result), "automation result"));
  for (const scopes of [undefined, admin]) {
    let bobSave: unknown;
    await turn(
      bob,
      byAlice,
      async (tools) => {
        bobSave = savedResult(await addJob(tools, "Bob's declaration", bobsDeclaration));
      },
      "embedded",
      false,
      { scopes },
    );
    expect(bobSave).toMatchObject({
      created: false,
      updated: false,
      changed: false,
      existing: { inThisConversation: true, ownedByCaller: false },
    });
    expect(bobSave).not.toHaveProperty("job");

    expect(
      (await fixture.read()).filter((job) => job.declarationKey === declared.declarationKey),
    ).toEqual([aliceDeclared]);
  }
  const legacyCopy = {
    ...aliceDeclared,
    id: "legacy-bob-copy",
    name: "Bob's declaration",
    createdActor: { type: "human", source: "profile", id: bob } as const,
    ownerProfileId: bob,
    operatorSource: undefined,
  };
  await saveCronStore(path.join(stateDir, "cron", "jobs.json"), {
    version: 1,
    jobs: [...(await fixture.read()), legacyCopy],
  });
  await turn(bob, byAlice, async (tools) => {
    await addJob(tools, "Bob's declaration", bobsDeclaration);
  });
  const afterLegacyRetry = (await fixture.read()).filter(
    (job) => job.declarationKey === declared.declarationKey,
  );
  expect(afterLegacyRetry.find((job) => job.id === aliceDeclared.id)).toEqual(aliceDeclared);
  expect(afterLegacyRetry.find((job) => job.id === legacyCopy.id)?.payload).toMatchObject({
    message: "Bob's instructions",
  });
  await cronService.remove(legacyCopy.id);
  await turn(bob, byBob, async (tools) => {
    await addJob(tools, "Bob's declaration", bobsDeclaration);
  });
  expect(
    (await fixture.read())
      .filter((job) => job.declarationKey === declared.declarationKey)
      .map((job) => [job.name, job.owner?.sessionKey]),
  ).toEqual([
    ["Alice declared", byAlice.sessionKey],
    ["Bob's declaration", byBob.sessionKey],
  ]);
  for (const job of [
    { enabled: true },
    { name: "Admin's label" },
    { name: original.name },
    { schedule: { kind: "every", everyMs: 120_000 } },
    { enabled: false },
  ]) {
    await ask(bob, { action: "update", job }, admin);
    const kept = await stored();
    expect(kept, JSON.stringify(job)).toMatchObject({
      ownerProfileId: alice,
      scopeLimit: ["operator.write"],
      name: before.name,
    });
    if ("name" in job) {
      expect(kept.displayName).toBe(job.name === original.name ? undefined : job.name);
    }
  }
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  const pageAdmin = createOperatorClient({ profileId: bob, scopes: ["operator.admin"] });
  pageAdmin.internal = { authenticatedOperator: true, authenticatedControlUi: true };
  await expect(
    dispatchGatewayRequestInProcess(
      "cron.add",
      {
        name: "Admin's page declaration",
        declarationKey: "alice-page",
        agentId: alicePageDeclared.agentId,
        sessionKey: alicePageDeclared.sessionKey,
        owner: alicePageDeclared.owner,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: alicePageDeclared.sessionTarget,
        payload: { ...timedPayload, message: "Admin's page instructions" },
        delivery: { mode: "none" },
      },
      { client: pageAdmin, context: fixture.context },
    ),
  ).rejects.toThrow("take ownership of it on the Automations page");
  expect((await fixture.read()).filter((job) => job.declarationKey === "alice-page")).toEqual([
    alicePageDeclared,
  ]);
  const ciAutoFixKey = `session-pr:v1:${"a".repeat(64)}:autoFix`;
  const alicePage = createOperatorClient({ profileId: alice, scopes: ["operator.admin"] });
  alicePage.internal = { authenticatedOperator: true, authenticatedControlUi: true };
  await dispatchGatewayRequestInProcess(
    "cron.add",
    {
      declarationKey: ciAutoFixKey,
      name: "Auto-fix CI",
      agentId: "main",
      sessionKey: byAlice.sessionKey,
      owner: { sessionKey: byAlice.sessionKey },
      schedule: { kind: "every", everyMs: 300_000 },
      sessionTarget: `session:${byAlice.sessionKey}`,
      payload: { ...timedPayload, message: "Fix CI" },
      delivery: { mode: "none" },
    },
    { client: alicePage, context: fixture.context },
  );
  const autoFix = (await fixture.read()).filter((job) => job.declarationKey === ciAutoFixKey);
  expect(autoFix).toMatchObject([{ owner: { sessionKey: byAlice.sessionKey } }]);
  expect(autoFix[0]?.owner).not.toHaveProperty("agentId");
  await turn(
    alice,
    byAlice,
    async (tools) => {
      const aliceSave = savedResult(
        await addJob(tools, "Auto-fix CI from chat", {
          declarationKey: ciAutoFixKey,
          payload: { ...timedPayload, message: "Fix CI from chat", toolsAllow: [] },
        }),
      );
      expect(aliceSave).toMatchObject({
        created: false,
        updated: false,
        changed: false,
        existing: {
          inThisConversation: true,
          ownedByCaller: true,
          job: { id: autoFix[0]!.id, enabled: true, hasTrigger: false, promptLength: 6 },
        },
      });
      expect(aliceSave).not.toHaveProperty("job");
    },
    "embedded",
    false,
    { scopes: admin },
  );
  expect((await fixture.read()).filter((job) => job.declarationKey === ciAutoFixKey)).toEqual(
    autoFix,
  );
  const addInConversation = (
    input: CronJobCreate,
    options: Parameters<typeof cronService.add>[1] = {},
  ) =>
    cronService.add(input, {
      matchesExisting: () => false,
      matchesConversation: (job) => cronJobInDeclarationConversation({ job, input }),
      ...options,
    });
  await expect(
    addInConversation(
      {
        name: "Colliding declaration",
        declarationKey: ciAutoFixKey,
        wakeMode: "now",
        agentId: "main",
        sessionKey: byAlice.sessionKey,
        owner: { agentId: "main", sessionKey: byAlice.sessionKey, accountId: "default" },
        enabled: true,
        schedule: { kind: "every", everyMs: 300_000 },
        sessionTarget: `session:${byAlice.sessionKey}`,
        payload: { kind: "agentTurn", message: "Colliding instructions" },
        delivery: { mode: "none" },
      },
      {
        validateJob: () => {
          throw new Error("validated a job this save does not write");
        },
      },
    ),
  ).rejects.toMatchObject({ name: "CronDeclarationExistsError", job: { id: autoFix[0]!.id } });
  await expect(
    addInConversation({
      name: "Auto-fix CI from another channel account",
      declarationKey: ciAutoFixKey,
      agentId: "main",
      sessionKey: byAlice.sessionKey,
      owner: { agentId: "main", sessionKey: byAlice.sessionKey, accountId: "work" },
      enabled: true,
      schedule: { kind: "every", everyMs: 300_000 },
      sessionTarget: `session:${byAlice.sessionKey}`,
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Fix CI from another account" },
      delivery: { mode: "none" },
    }),
  ).rejects.toMatchObject({ name: "CronDeclarationExistsError", job: { id: autoFix[0]!.id } });
  expect((await fixture.read()).filter((job) => job.declarationKey === ciAutoFixKey)).toEqual(
    autoFix,
  );
  const accountDeclaration = (accountId: string) =>
    addInConversation({
      name: `Daily report (${accountId})`,
      declarationKey: "daily-report",
      agentId: "main",
      sessionKey: byAlice.sessionKey,
      owner: { agentId: "main", sessionKey: byAlice.sessionKey, accountId },
      enabled: false,
      schedule: { kind: "every", everyMs: 86_400_000 },
      sessionTarget: `session:${byAlice.sessionKey}`,
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Send the daily report" },
      delivery: { mode: "none" },
    });
  const shortOwner = await addInConversation({
    name: "Weekly review",
    declarationKey: "weekly-review",
    agentId: "main",
    sessionKey: byAlice.sessionKey,
    owner: { agentId: "main", sessionKey: byAlice.sessionKey.replace(/^agent:main:/, "") },
    enabled: false,
    schedule: { kind: "every", everyMs: 604_800_000 },
    sessionTarget: `session:${byAlice.sessionKey}`,
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Review the week" },
    delivery: { mode: "none" },
  });
  const shortOwnerJob = "job" in shortOwner ? shortOwner.job : shortOwner;
  expect(shortOwnerJob.owner?.sessionKey).toBe(byAlice.sessionKey.replace(/^agent:main:/, ""));
  await expect(
    addInConversation({
      name: "Weekly review from chat",
      declarationKey: "weekly-review",
      agentId: "main",
      sessionKey: byAlice.sessionKey,
      owner: { agentId: "main", sessionKey: byAlice.sessionKey, accountId: "default" },
      enabled: false,
      schedule: { kind: "every", everyMs: 604_800_000 },
      sessionTarget: `session:${byAlice.sessionKey}`,
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Review the week from chat" },
      delivery: { mode: "none" },
    }),
  ).rejects.toMatchObject({ name: "CronDeclarationExistsError", job: { id: shortOwnerJob.id } });
  await expect(accountDeclaration("default")).resolves.toMatchObject({ created: true });
  await expect(accountDeclaration("work")).resolves.toMatchObject({ created: true });
  expect(
    (await fixture.read())
      .filter((job) => job.declarationKey === "daily-report")
      .map((job) => job.owner?.accountId),
  ).toEqual(["default", "work"]);
  await dispatchGatewayRequestInProcess(
    "cron.update",
    { id: original.id, patch: { schedule: { kind: "every", everyMs: 180_000 } } },
    { client: pageAdmin, context: fixture.context },
  );
  const rescheduled = await stored();
  expect(rescheduled).toMatchObject({ ownerProfileId: alice, scopeLimit: ["operator.write"] });
  for (const job of [
    { payload: { kind: "agentTurn", message: "Admin's words" } },
    { state: { triggerState: { seen: "Admin's value" } } },
  ]) {
    await expect(ask(bob, { action: "update", job }, admin), JSON.stringify(job)).rejects.toThrow(
      "take ownership of it on the Automations page",
    );
  }
  expect(await stored()).toMatchObject({
    ownerProfileId: alice,
    payload: before.payload,
    schedule: { everyMs: 180_000 },
    enabled: false,
  });
  expect((await stored()).displayName).toBeUndefined();
  const ownerPage = createOperatorClient({ profileId: alice, scopes: ["operator.write"] });
  ownerPage.internal = { authenticatedOperator: true, authenticatedControlUi: true };
  const ownerEdit = (id: string, patch: object) =>
    dispatchGatewayRequestInProcess(
      "cron.update",
      { id, patch },
      { client: ownerPage, context: fixture.context },
    );
  await ownerEdit(original.id, { schedule: { kind: "every", everyMs: 240_000 } });
  const ownerRescheduled = await stored();
  expect(ownerRescheduled.schedule).toMatchObject({ everyMs: 240_000 });
  expect(before.accessSource).toBeDefined();
  expect(ownerRescheduled.accessSource).toEqual(before.accessSource);
  const secondWatch = async () =>
    expectDefined(
      (await fixture.read()).find((job) => job.name === "Second watch"),
      "Second watch",
    );
  const secondJob = await secondWatch();
  expect(secondJob).toMatchObject({ ownerProfileId: alice, accessSource: { kind: "gateway" } });
  expect(secondJob.accessSource?.unsigned).toBeUndefined();
  await ownerEdit(secondJob.id, {
    payload: { kind: "agentTurn", message: "Alice's new instructions" },
  });
  const rewritten = await secondWatch();
  expect(rewritten.payload).toMatchObject({ message: "Alice's new instructions" });
  expect(rewritten.accessSource?.unsigned).toBe(true);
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
        expect(
          await tools.invoke(AUTOMATIONS_TOOL_NAME, {
            action: "run",
            runMode: "due",
            jobId: original.id,
          }),
        ).toMatchObject({ isError: false });
      },
      "cli",
    );
  } finally {
    await closeMcpLoopbackServer();
  }
  const cliJobs = await fixture.read();
  expect(cliJobs.find((j) => j.id === original.id)?.description).toBe("Updated through CLI");
  expect(cliJobs.find((j) => j.name === "CLI watch")?.ownerProfileId).toBe(alice);
  const taskDeclaration = { ...declared, declarationKey: "bob-task-declared" };
  await turn(bob, taskByBob, async (tools) => {
    await addJob(tools, "Bob's task declaration", taskDeclaration);
  });
  const bobTaskJobs = (await fixture.read()).filter(
    (job) => job.declarationKey === taskDeclaration.declarationKey,
  );
  expect(bobTaskJobs).toMatchObject([{ ownerProfileId: bob }]);
  setDisplayName(bob, "Bob Example");
  let personalSave: unknown;
  await turn(alice, taskByBob, async (tools) => {
    personalSave = savedResult(await addJob(tools, "Alice's task declaration", taskDeclaration));
  });
  expect(personalSave).toEqual({
    created: false,
    updated: false,
    changed: false,
    existing: { inThisConversation: true, ownedByCaller: false },
  });
  expect(
    (await fixture.read()).filter((job) => job.declarationKey === taskDeclaration.declarationKey),
  ).toEqual(bobTaskJobs);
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
  expect(privateEdit?.ownerProfileId).toBe(alice);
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
  for (const transport of ["embedded", "cli"] as const) {
    if (transport === "cli") {
      await ensureMcpLoopbackServer();
    }
    try {
      for (const permission of [
        { scopes: ["operator.cron"] },
        { scopes: ["operator.read"] },
        { readOnly: true },
      ]) {
        const enqueue = vi.spyOn(cronService, "enqueueRun");
        try {
          await turn(
            alice,
            privateChat,
            async (tools) => {
              for (const action of permission.readOnly ? ["run"] : ["run", "runs"]) {
                const result = tools.invoke(AUTOMATIONS_TOOL_NAME, {
                  action,
                  ...(action === "run" ? { runMode: "due" } : {}),
                  jobId: uiJob.id,
                });
                if (transport === "embedded" && permission.scopes?.includes("operator.read")) {
                  await expect.soft(result).resolves.toMatchObject({ details: { gated: true } });
                } else {
                  await expect.soft(result).rejects.toThrow();
                }
              }
              expect.soft(enqueue).not.toHaveBeenCalled();
            },
            transport,
            true,
            permission,
          );
        } finally {
          enqueue.mockRestore();
        }
      }
    } finally {
      if (transport === "cli") {
        await closeMcpLoopbackServer();
      }
    }
  }
  for (const transport of ["embedded", "cli"] as const) {
    if (transport === "cli") {
      await ensureMcpLoopbackServer();
    }
    try {
      await turn(
        alice,
        privateChat,
        async (tools) => {
          await tools.invoke(AUTOMATIONS_TOOL_NAME, {
            action: "update",
            jobId: uiJob.id,
            job: {
              payload: { kind: "agentTurn", message: "Edited dashboard watch", toolsAllow: [] },
            },
          });
          const invoke = async (args: Record<string, unknown>): Promise<unknown> => {
            const result = await tools.invoke(AUTOMATIONS_TOOL_NAME, args);
            return JSON.parse(expectDefined(extractFirstTextBlock(result), "automation result"));
          };
          expect(await invoke({ action: "run", jobId: uiJob.id })).toMatchObject({
            ok: true,
            ran: false,
            reason: "not-due",
            note: expect.stringContaining('runMode: "force"'),
          });
          expect(
            await invoke({
              action: "run",
              runMode: "force",
              jobId: uiJob.id,
            }),
          ).toMatchObject({
            ok: true,
            enqueued: true,
            run: { status: "ok" },
          });
          expect(await invoke({ action: "runs", jobId: uiJob.id })).toMatchObject({
            entries: expect.arrayContaining([
              expect.objectContaining({ jobId: uiJob.id, status: "ok" }),
            ]),
          });
        },
        transport,
        true,
      );
    } finally {
      if (transport === "cli") {
        await closeMcpLoopbackServer();
      }
    }
  }
  expect((await fixture.read()).find((j) => j.id === uiJob.id)).toMatchObject({
    enabled: true,
    ownerProfileId: alice,
    owner: { agentId: "main", sessionKey: `agent:main:cron:${uiJob.id}` },
    scopeLimit: ["operator.write"],
    scheduledToolPolicy: { mode: "account", ownerSessionKey: `agent:main:cron:${uiJob.id}` },
    payload: { message: "Edited dashboard watch" },
  });
  const command = await cronService.add(
    {
      name: "Command watch",
      enabled: false,
      schedule: { kind: "every", everyMs: 60000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "command", argv: ["fixture-command"] },
    },
    { createdActor: { type: "human", source: "profile", id: alice } },
  );
  expect(command.ownerProfileId).toBe(alice);
  await cronService.update(original.id, { ownerProfileId: bob });
  const rejectedEnqueue = vi.spyOn(cronService, "enqueueRun");
  try {
    for (const transport of ["embedded", "cli"] as const) {
      if (transport === "cli") {
        await ensureMcpLoopbackServer();
      }
      try {
        await turn(
          alice,
          privateChat,
          async (tools) => {
            for (const jobId of [original.id, command.id]) {
              for (const action of ["run", "runs"]) {
                await expect(
                  tools.invoke(AUTOMATIONS_TOOL_NAME, {
                    action,
                    jobId,
                    ...(action === "run" ? { runMode: "force" } : {}),
                  }),
                ).rejects.toThrow(/not found/i);
              }
            }
          },
          transport,
          true,
        );
        expect(rejectedEnqueue).not.toHaveBeenCalled();
      } finally {
        if (transport === "cli") {
          await closeMcpLoopbackServer();
        }
      }
    }
  } finally {
    rejectedEnqueue.mockRestore();
  }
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
  expect(active.ownerProfileId).toBe(bob);
  for (const [session, job] of [
    [byAlice, { schedule: { kind: "every", everyMs: 7200000 } }],
    [byBob, { payload: { kind: "agentTurn", message: "Creator edited after transfer" } }],
  ] as const) {
    await expect(
      turn(alice, session, async (tools) => {
        await tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "update", jobId: original.id, job });
      }),
    ).rejects.toThrow("Only this automation’s owner or an administrator can change it.");
  }
  expect((await fixture.read()).find((j) => j.id === original.id)).toEqual(active);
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
              expect(jobs[0]?.scopeLimit).toEqual([scope]);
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
                expect(converted.scopeLimit).toEqual([scope]);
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
          const invoke = (name: string, declarationKey = "template:main:status") =>
            addJob(tools, name, {
              wakeMode: "next-heartbeat",
              ...(origin === "template-setup" ? { enabled: false, declarationKey } : {}),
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
            await invoke("After device revocation", "template:main:after-revocation");
            expect((await fixture.read()).map((entry) => entry.name)).toContain(
              "After device revocation",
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

it("lets the owner edit from a chat what was last saved through the Gateway", async () => {
  const owner = ensureProfileForEmail("automation-owner@example.test").id;
  const client = createOperatorClient({ profileId: owner, scopes: ["operator.admin"] });
  client.internal = { authenticatedOperator: true };
  client.authPolicy = captureGatewayAuthPolicy(config, { role: "operator", authMethod: "token" });
  const signedIn = expectDefined(
    await prepareGatewayOperatorRunAuthority({
      client,
      context: fixture.context,
      sourceAuthority: null,
    }),
    "Gateway sign-in",
  );
  const job = await cronService.add({
    name: "Daily report",
    enabled: true,
    agentId: "main",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Original prompt", toolsAllow: [] },
    owner: { agentId: "main", sessionKey: "agent:main:telegram:group:1", accountId: "default" },
    delivery: { mode: "none" },
  });
  await cronService.update(
    job.id,
    { description: "Saved through the Gateway" },
    { saver: { profileId: owner } },
  );
  const runId = "chat-owner-edit";
  const chatAuthority = createAdmittedRunOperatorAuthority({
    ...signedIn.authority,
    recoverySnapshot: undefined,
  });
  const creatorAdmission = resolveGatewayChatCronCreatorAuthorityAdmission({
    runId,
    resolvedSessionKey: SESSION,
    client,
    grant: chatAuthority.grant,
    operatorAuthority: chatAuthority,
    hasExplicitOrigin: false,
    hasRestoredCronContinuation: false,
    isIncognito: false,
    isSystemGenerated: false,
    turnKind: "main",
    isDirectExternalUser: true,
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
        await tools.invoke(AUTOMATIONS_TOOL_NAME, {
          action: "update",
          jobId: job.id,
          job: { payload: { kind: "agentTurn", message: "Edited from the chat" } },
        });
      }),
      chatAuthority,
    );
  } finally {
    fixture.release.resolve();
    signedIn.release();
  }
  expect(await fixture.read()).toMatchObject([
    { id: job.id, enabled: true, payload: { message: "Edited from the chat" } },
  ]);
});

it.each([
  ["a person without admin", ["operator.read", "operator.write"]],
  ["the owner", ["operator.admin"]],
] as const)("keeps the access of %s in automations saved from Telegram", async (_name, scopes) => {
  const limited = !(scopes as readonly string[]).includes("operator.admin");
  const email = "telegram-person@example.test";
  config = { ...config, gateway: { auth: { identityScopes: { [email]: [...scopes] } } } };
  setRuntimeConfigSnapshot(config);
  fixture = heldCron(config);
  const profileId = ensureProfileForEmail(email).id;
  const sender = { channelId: "telegram", accountId: "default", senderId: "77" };
  linkUserChannelIdentity(profileId, sender);
  onTestFinished((await prepareUserProfileCatalog()).release);
  const link = await prepareChannelOperatorAuthority(config, sender);
  if (link.state !== "linked") {
    throw new Error("Expected a linked Telegram person");
  }
  const authority = captureChannelOperatorRunAuthority({
    ...link.operatorProfile,
    recoveryReference: link.recoveryReference,
    getRuntimeConfig: () => config,
  });
  const turn = async (
    runId: string,
    capability: ReturnType<NonNullable<ReturnType<typeof createReplyCronAuthorityFactory>>>,
    work: (tools: CreatorTransportTools) => Promise<unknown>,
  ) =>
    inRun(
      runId,
      undefined,
      boundTo(fixture, async (_identity, admitted) => {
        const creator = expectDefined(capability, "Telegram automation access");
        await runWithCronCreatorAuthorityCapability(creator, async () => {
          await work(
            await createCreatorTransportTools({
              transport: "embedded",
              config,
              admitted,
              creator,
              senderIsOwner: false,
              turnSourceChannel: "telegram",
            }),
          );
        });
      }),
      authority,
      { sessionKey: SESSION, operatorProfileId: profileId },
    );
  const direct = createReplyCronAuthorityFactory(
    {},
    {
      channel: "telegram",
      accountId: "default",
      senderId: "77",
      personalProfileId: profileId,
      creationSession: {
        createdActor: { type: "human", source: "profile", id: profileId },
      },
    },
  );
  await turn("telegram-create", direct?.("telegram-create"), (tools) =>
    addJob(tools, "Garden check", { enabled: false, sessionTarget: "isolated" }),
  );
  const saved = async () => expectDefined((await fixture.read())[0], "saved automation");
  const expectAccess = async () => {
    const job = await saved();
    expect(job.ownerProfileId).toBe(profileId);
    expect(job.scopeLimit).toEqual(limited ? scopes : undefined);
    const run = await admitScheduledRequesterGrant(config, "main", {
      kind: "profile",
      profileId,
      scopeLimit: job.scopeLimit,
    });
    expect(run?.grant.owner).toBe(!limited);
  };
  await expectAccess();
  const edit = (message: string) => async (tools: CreatorTransportTools) =>
    tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: (await saved()).id,
      job: { payload: { kind: "agentTurn", message } },
    });
  await turn("telegram-edit", direct?.("telegram-edit"), edit("Edited directly"));
  expect((await saved()).payload).toMatchObject({ message: "Edited directly" });
  await expectAccess();
  await turn(
    "telegram-queued",
    bindQueuedPersonalCronEditor(profileId)?.("telegram-queued", authority),
    edit("Edited from the queue"),
  );
  expect((await saved()).payload).toMatchObject({ message: "Edited from the queue" });
  await expectAccess();
});

async function openChatOwner(linkedProfileId?: string) {
  const sender = { channelId: "telegram", accountId: "default", senderId: "123" };
  if (linkedProfileId) {
    linkUserChannelIdentity(linkedProfileId, sender);
  }
  onTestFinished((await prepareUserProfileCatalog()).release);
  config = { ...config, commands: { ownerAllowFrom: ["telegram:123"] } };
  setRuntimeConfigSnapshot(config);
  fixture = heldCron(config);
  const authority = captureChannelOperatorRunAuthority({
    ...expectDefined(decideChannelOwnerPrincipal(config, sender), "chat owner"),
    getRuntimeConfig: () => config,
  });
  return (runId: string, work: (tools: CreatorTransportTools) => Promise<unknown>) =>
    inRun(
      runId,
      undefined,
      boundTo(fixture, async (_identity, admitted) => {
        const creator = expectDefined(
          createCronCreatorAuthorityCapability(
            runId,
            { kind: "external", channel: "telegram" },
            { source: "channel-owner" },
            undefined,
            { version: 1, channel: "telegram", accountId: "default", senderId: "123" },
          ),
          "chat owner's automation access",
        );
        await runWithCronCreatorAuthorityCapability(creator, async () => {
          await work(
            await createCreatorTransportTools({
              transport: "embedded",
              config,
              admitted,
              creator,
              senderIsOwner: true,
              turnSourceChannel: "telegram",
            }),
          );
        });
      }),
      authority,
    );
}

it("saves and edits a linked chat owner's automations as that person", async () => {
  const profileId = ensureProfileForEmail("linked-chat-owner@example.test").id;
  const turn = await openChatOwner(profileId);
  await turn("linked-owner-create", (tools) =>
    addJob(tools, "Garden check", { enabled: false, sessionTarget: "isolated" }),
  );
  const created = expectDefined((await fixture.read())[0], "saved automation");
  expect(created.ownerProfileId).toBe(profileId);
  expect(created.scopeLimit).toBeUndefined();
  await turn("linked-owner-edit", (tools) =>
    tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: created.id,
      job: { payload: { kind: "agentTurn", message: "Edited from Telegram" } },
    }),
  );
  const edited = expectDefined((await fixture.read())[0], "edited automation");
  expect(edited).toMatchObject({
    ownerProfileId: profileId,
    payload: { message: "Edited from Telegram" },
  });
  expect(edited.scopeLimit).toBeUndefined();
  await turn("linked-owner-command", (tools) =>
    tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: created.id,
      job: { payload: { kind: "command", argv: ["true"] } },
    }),
  );
  const command = expectDefined((await fixture.read())[0], "command automation");
  expect(command).toMatchObject({ ownerProfileId: profileId, payload: { kind: "command" } });
  expect(command.toolsAllowProvenance?.channelRequester).toBeUndefined();
});

it("records who saved a chat owner's command", async () => {
  ensureGatewayOwnerProfile("Shared owner");
  const turn = await openChatOwner();
  const saved = async (name: string) =>
    expectDefined(
      (await fixture.read()).find((job) => job.name === name),
      name,
    );
  const sender = { version: 1, channel: "telegram", accountId: "default", senderId: "123" };
  await turn("chat-owner-create", async (tools) => {
    await addJob(tools, "Garden check", { enabled: false, sessionTarget: "isolated" });
    await addJob(tools, "Stretch", {
      enabled: false,
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "Stretch" },
    });
  });
  const { id } = await saved("Garden check");
  await turn("chat-owner-command", (tools) =>
    tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: id,
      job: { payload: { kind: "command", argv: ["true"] } },
    }),
  );
  expect(await saved("Garden check")).toMatchObject({
    ownerProfileId: GATEWAY_OWNER_PROFILE_ID,
    toolsAllowProvenance: { channelRequester: sender },
  });
  expect((await saved("Stretch")).toolsAllowProvenance?.channelRequester).toBeUndefined();
  await turn("chat-owner-reschedule", (tools) =>
    tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: id,
      job: { schedule: { kind: "every", everyMs: 7_200_000 } },
    }),
  );
  expect(await saved("Garden check")).toMatchObject({
    payload: { kind: "command" },
    schedule: { everyMs: 7_200_000 },
    toolsAllowProvenance: { channelRequester: sender },
  });
});

it.each(["no person", "another person"])(
  "keeps the access of the owner's automation when the run has %s",
  async (kind) => {
    const other =
      kind === "another person"
        ? await prepareGatewayOperatorRunAuthority({
            client: createOperatorClient({
              profileId: ensureProfileForEmail("automation-owner@example.test").id,
              scopes: ["operator.admin"],
            }),
            context: fixture.context,
            sourceAuthority: null,
          })
        : undefined;
    onTestFinished(() => other?.release());
    const profileId = ensureProfileForEmail("telegram-person@example.test").id;
    const store = (name: string, saver: { profileId: string; scopeLimit?: string[] }) =>
      fixture.context.cron.add(
        {
          name,
          enabled: false,
          agentId: "main",
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "Original" },
          delivery: { mode: "none" },
          owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
        },
        { saver },
      );
    const stored = await store("Stored check", { profileId });
    const limited = await store("Limited check", { profileId, scopeLimit: ["operator.write"] });
    const foreign = await store("Foreign check", {
      profileId: ensureProfileForEmail("automation-owner@example.test").id,
    });
    const creator = expectDefined(
      createReplyCronAuthorityFactory(
        {},
        {
          channel: "telegram",
          accountId: "default",
          senderId: "77",
          personalProfileId: profileId,
          creationSession: { createdActor: { type: "human", source: "profile", id: profileId } },
        },
      )?.("telegram-save"),
      "Telegram automation access",
    );
    await inRun(
      "telegram-save",
      undefined,
      boundTo(fixture, async (_identity, admitted) => {
        await runWithCronCreatorAuthorityCapability(creator, async () => {
          const tools = await createCreatorTransportTools({
            transport: "embedded",
            config,
            admitted,
            creator,
            senderIsOwner: false,
            turnSourceChannel: "telegram",
          });
          await addJob(tools, "Garden check", { enabled: false, sessionTarget: "isolated" });
          const update = (job: Record<string, unknown>, jobId = stored.id) =>
            tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "update", jobId, job });
          const changed = { payload: { kind: "agentTurn", message: "Changed" } };
          await update(changed);
          await update(changed, limited.id);
          await expect(update(changed, foreign.id)).rejects.toThrow(
            "owner or an administrator can change it",
          );
          await update({ schedule: { kind: "every", everyMs: 7_200_000 } });
          await update({ name: "Renamed check" });
          await update({ enabled: true });
        });
      }),
      other?.authority,
    );
    const jobs = Object.fromEntries((await fixture.read()).map((job) => [job.name, job]));
    expect(jobs["Renamed check"]).toMatchObject({
      id: stored.id,
      enabled: true,
      ownerProfileId: profileId,
      schedule: { everyMs: 7_200_000 },
      payload: { message: "Changed" },
    });
    expect(jobs["Renamed check"]).not.toHaveProperty("scopeLimit");
    expect(jobs["Limited check"]).toMatchObject({
      payload: { message: "Changed" },
      scopeLimit: ["operator.write"],
    });
    expect(jobs["Foreign check"]).toMatchObject({ payload: { message: "Original" } });
    expect(jobs["Garden check"]).toMatchObject({
      ownerProfileId: profileId,
      scopeLimit: ["operator.cron"],
    });
  },
);

it("refuses automations from an unlinked Telegram sender", async () => {
  config = {
    ...config,
    gateway: { auth: { identityScopes: { "someone@example.test": ["operator.write"] } } },
  };
  setRuntimeConfigSnapshot(config);
  const job = await cronService.add({
    name: "Garden check",
    enabled: false,
    agentId: "main",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Original", toolsAllow: [] },
    owner: { agentId: "main", sessionKey: SESSION, accountId: "default" },
    delivery: { mode: "none" },
  });
  const sender = { channelId: "telegram", accountId: "default", senderId: "88" };
  expect(await prepareChannelOperatorAuthority(config, sender)).toEqual({ state: "unlinked" });
  expect(
    createReplyCronAuthorityFactory(
      {},
      { channel: "telegram", accountId: "default", senderId: "88" },
    ),
  ).toBeUndefined();
  const before = await fixture.read();
  await inRun(
    "telegram-unlinked",
    undefined,
    boundTo(fixture, async (_identity, admitted) => {
      const tools = await createCreatorTransportTools({
        transport: "embedded",
        config,
        admitted,
        senderIsOwner: false,
        turnSourceChannel: "telegram",
      });
      const refused = { details: { gated: true } };
      expect(await addJob(tools, "Not allowed", { sessionTarget: "isolated" })).toMatchObject(
        refused,
      );
      expect(
        await tools.invoke(AUTOMATIONS_TOOL_NAME, {
          action: "update",
          jobId: job.id,
          job: { payload: { kind: "agentTurn", message: "Not allowed" } },
        }),
      ).toMatchObject(refused);
    }),
  );
  expect(await fixture.read()).toEqual(before);
});
