import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
  withTestTimeout,
} from "../../../test/helpers/promise.js";
import {
  getAdmittedRunDelegatedAuthority,
  type AdmittedRunContext,
} from "../../agents/admitted-run-context.js";
import { persistAuthProfileBatch } from "../../agents/auth-profiles/upsert-with-lock.js";
import { bindCronRequesterGrant } from "../../agents/cron-creator-authority-context.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  assignSessionOwner,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { linkOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  mintAgentRuntimeIdentityToken,
  verifyAgentRuntimeIdentityToken,
} from "../agent-runtime-identity-token.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import type { CronCreatorAuthorityCapability } from "../cron-creator-authority-grant.types.js";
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
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { prepareSessionSystemTurnAuthority } from "../session-sharing-authorization-async.js";
import {
  SESSION,
  CREATOR,
  cfg as baseCfg,
  stateDir,
  cron as cronService,
  admission,
  inRun,
  createCronFixture,
  fixtureCronSource,
  admitChatCron,
  type CreatorTransportTools,
  createCreatorTransportTools,
  installRequesterCronAuthorityTestHooks,
  type RequesterRun,
} from "./requester-cron-authority.test-support.js";
import type { GatewayClient } from "./types.js";

// Attached-node inventory is unrelated to these original-caller and Cron commit boundaries.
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

function boundToFixture(run: RequesterRun<void>) {
  const { context } = fixture;
  return (async (...args) => {
    const admitted = args[1];
    bindGatewayContextResolver(admitted, () => context);
    try {
      await run(...args);
    } finally {
      clearGatewayContextResolver(admitted);
    }
  }) satisfies RequesterRun<void>;
}

type CreatorToolOptions = Partial<
  Omit<Parameters<typeof createCreatorTransportTools>[0], "admitted" | "creator" | "config">
>;
async function openCreatorTools(
  admitted: AdmittedRunContext,
  creator: CronCreatorAuthorityCapability | undefined,
  options?: CreatorToolOptions,
) {
  const tools = await createCreatorTransportTools({
    transport: "embedded",
    senderIsOwner: false,
    ...options,
    config,
    admitted,
    creator,
  });
  return {
    ...tools,
    [Symbol.dispose]() {
      if (tools.mcpCapture) {
        revokeMcpLoopbackClientGrant(tools.mcpCapture.token);
      }
    },
  };
}

function withCreatorTools(
  work: (tools: CreatorTransportTools) => Promise<void>,
  options?: CreatorToolOptions,
) {
  return boundToFixture(async (_identity, admitted, creator) => {
    using tools = await openCreatorTools(admitted, creator, options);
    await work(tools);
  });
}

async function cliLoopback(transport: "embedded" | "cli") {
  if (transport !== "cli") {
    return undefined;
  }
  await ensureMcpLoopbackServer();
  return { [Symbol.asyncDispose]: closeMcpLoopbackServer };
}

async function authenticatedCronRun(client: GatewayClient, authMethod: "token" | "trusted-proxy") {
  client.authPolicy = captureGatewayAuthPolicy(config, { role: "operator", authMethod });
  const context = fixture.context;
  const source = expectDefined(
    await prepareGatewayOperatorRunAuthority({ client, context, sourceAuthority: null }),
    "authenticated operator",
  );
  return {
    authority: source.authority,
    [Symbol.dispose]: source.release,
    inRequestScope: (work: () => Promise<void>) =>
      withPluginRuntimeGatewayRequestScope(
        { client, context, isWebchatConnect: () => false },
        work,
      ),
  };
}

function issuingDevice(deviceId: string) {
  const { context, release } = fixture;
  const caller = captureGatewayDeviceRevocation(
    context,
    { deviceId, role: "operator" },
    () => true,
  );
  return {
    revoke: () => invalidateGatewayDeviceRevocation(context, deviceId, "operator"),
    [Symbol.dispose]() {
      release.resolve();
      caller.release();
    },
  };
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
    readJob: async (id: string) => (await cron.read()).find((job) => job.id === id),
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
  ) => {
    await using _ = await cliLoopback(transport);
    const client = createOperatorClient({ profileId, scopes: ["operator.write"] });
    client.internal = { authenticatedOperator: true, authenticatedControlUi: true };
    using source = await authenticatedCronRun(client, "token");
    const runId = "personal-" + ++sequence;
    const admitted = expectDefined(
      admitChatCron(runId, client, {
        sessionKey: session.sessionKey,
        operatorAuthority: source.authority,
        spawnedBy: session.entry.spawnedBy,
        hasRestoredCronContinuation: Boolean(session.entry.cronRunContinuation),
        isIncognitoEntry: incognito,
      }),
      "chat admission",
    );
    await source.inRequestScope(() =>
      inRun(
        runId,
        admitted,
        withCreatorTools(work, { transport, session }),
        source.authority,
        { sessionKey: session.sessionKey, operatorProfileId: profileId },
        session,
      ),
    );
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
  const update = (tools: CreatorTransportTools, job: Record<string, unknown>) =>
    tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "update", jobId: original.id, job });
  await turn(alice, assignedAlice, async (tools) => {
    await update(tools, { payload: { kind: "agentTurn", message: "Updated from second chat" } });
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
  await turn(bob, byBob, async (tools) => {
    await expect(
      tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "get", jobId: original.id }),
    ).rejects.toThrow(/not found/i);
    await expect(update(tools, { name: "Not authorized" })).rejects.toThrow(/not found/i);
  });
  expect(await fixture.read()).toEqual(saved);
  // Same exact chat and account, different verified speaker. Neither the session
  // owner nor the original conversation supplies Alice’s automation rights.
  await turn(alice, byBob, async (tools) => {
    await update(tools, { description: "Edited in Bob’s chat" });
  });
  expect(await fixture.readJob(original.id)).toMatchObject({
    description: "Edited in Bob’s chat",
    ownerProfileId: alice,
    owner: original.owner,
  });
  await turn(
    alice,
    taskByBob,
    async (tools) => {
      await update(tools, { description: "Updated through CLI" });
      await save(tools, "CLI watch");
      await expect(
        tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "run", jobId: original.id }),
      ).rejects.toThrow();
    },
    "cli",
  );
  const cliJobs = await fixture.read();
  expect(cliJobs.find((j) => j.id === original.id)?.description).toBe("Updated through CLI");
  expect(cliJobs.find((j) => j.name === "CLI watch")?.ownerProfileId).toBe(alice);
  const privateChat = { ...byBob, sessionKey: "agent:main:incognito:owner-editor" };
  const privateTurn = (work: Parameters<typeof turn>[2]) =>
    turn(alice, privateChat, work, "embedded", true);
  await privateTurn(async (tools) => {
    await update(tools, { description: "Edited privately" });
    await expect(save(tools, "Not an incognito create grant")).rejects.toThrow(/automation add/i);
  });
  const privateEdit = await fixture.readJob(original.id);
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
    await update(tools, { description: "Edited by a human in watch history" });
    await expect(save(tools, "Not a scheduled creation grant")).rejects.toThrow(/automation add/i);
  });
  expect(await fixture.readJob(original.id)).toMatchObject({
    description: "Edited by a human in watch history",
    owner: original.owner,
  });
  // A pre-existing UI job has an independent human owner and may lack a conversation owner.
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
  await privateTurn(async (tools) => {
    await tools.invoke(AUTOMATIONS_TOOL_NAME, {
      action: "update",
      jobId: uiJob.id,
      job: { payload: { kind: "agentTurn", message: "Edited dashboard watch", toolsAllow: [] } },
    });
    await expect(
      tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "run", jobId: uiJob.id }),
    ).rejects.toThrow();
  });
  expect(await fixture.readJob(uiJob.id)).toMatchObject({
    enabled: true,
    ownerProfileId: alice,
    owner: { agentId: "main", sessionKey: `agent:main:cron:${uiJob.id}` },
    operatorSource: { source: { kind: "gateway", snapshot: { profileId: alice } } },
    scheduledToolPolicy: { mode: "account", ownerSessionKey: `agent:main:cron:${uiJob.id}` },
    payload: { message: "Edited dashboard watch" },
  });
  // A transfer does not erase the creator or lend the new owner's credentials.
  await cronService.update(original.id, { ownerProfileId: bob });
  await turn(bob, byBob, async (tools) => {
    await update(tools, {
      enabled: true,
      payload: { kind: "agentTurn", model: "openai/gpt-4.1@openai:automation-test" },
    });
  });
  const active = expectDefined(await fixture.readJob(original.id), "reauthorized watch");
  expect(active.enabled).toBe(true);
  expect(active.ownerTransferPending).toBeUndefined();
  expect(active.operatorSource?.source.snapshot.profileId).toBe(bob);
  await turn(alice, byAlice, async (tools) => {
    await update(tools, { schedule: { kind: "every", everyMs: 7200000 } });
  });
  const rescheduled = expectDefined(await fixture.readJob(original.id), "rescheduled watch");
  expect(rescheduled).toMatchObject({
    enabled: true,
    schedule: { everyMs: 7200000 },
    ownerProfileId: bob,
  });
  expect(rescheduled.operatorSource?.source).toEqual(active.operatorSource?.source);
  await turn(alice, byBob, async (tools) => {
    await update(tools, {
      payload: { kind: "agentTurn", message: "Creator edited after transfer" },
    });
  });
  expect(await fixture.readJob(original.id)).toMatchObject({
    enabled: false,
    ownerProfileId: bob,
    ownerTransferPending: true,
    payload: { message: "Creator edited after transfer" },
  });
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
    using source = await authenticatedCronRun(client, ocid ? "trusted-proxy" : "token");
    const runId = "restricted-creator";
    const creatorAdmission = expectDefined(
      admission(runId, client, undefined, source.authority),
      "cron admission",
    );
    expect(creatorAdmission.managementEntitlement).toBeUndefined();
    expect(creatorAdmission.callerOrigin).toEqual({ kind: "unknown" });
    await source.inRequestScope(() =>
      inRun(
        runId,
        creatorAdmission,
        withCreatorTools(async (tools) => {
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
          if (ocid) {
            expect(jobs[0]?.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(principal);
          }
        }),
        source.authority,
      ),
    );
  },
);
it.each(["parentless maintenance", "later case wake"] as const)(
  "selects the recorded case source only for its own intake: %s",
  async (kind) => {
    const profile = ensureProfileForEmail("maintenance-case-owner@example.test");
    config.gateway = {
      ...config.gateway,
      roles: {
        default: "admin",
        definitions: {
          admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
        },
      },
    };
    setUserProfileRole(profile.id, "admin");
    config.tools = { allow: [AUTOMATIONS_TOOL_NAME, "gateway"] };
    setRuntimeConfigSnapshot(config);
    const key = { agentId: "main", sessionKey: SESSION };
    expect(
      assignSessionOwner(key, {
        owner: { type: "agent", id: "main" },
        assignedBy: { type: "system", id: "fixture" },
        sourceProfileId: profile.id,
      }),
    ).not.toBeNull();
    const entry = expectDefined(loadSessionEntry(key), "open case");
    const target = { ...key, context: fixture.context, sessionId: entry.sessionId };
    const run = async (
      runId: string,
      work: (tools: CreatorTransportTools) => Promise<void>,
      maintenance = false,
    ) => {
      const source = await prepareSessionSystemTurnAuthority({
        ...target,
        pluginInput: maintenance
          ? undefined
          : {
              ...target,
              senderId: "contractor",
              lifecycleRevision: entry.lifecycleRevision,
              prepare: async () => {},
            },
      });
      try {
        expect(source?.authority.grant.owner).toBe(maintenance ? undefined : true);
        await inRun(
          runId,
          undefined,
          withCreatorTools(work, {
            trigger: "event",
            inputProvenance: { kind: "internal_system" },
          }),
          source?.authority,
        );
      } finally {
        source?.release();
      }
    };
    if (kind === "parentless maintenance") {
      await run("configured-positive-control", async () => {});
      return run(
        "maintenance",
        async (tools) => {
          await expect(addJob(tools, "Not created", {})).resolves.toMatchObject({
            details: { gated: true },
          });
          await expect(
            tools.invoke("gateway", { action: "config.schema.lookup", path: "agents" }),
          ).resolves.toMatchObject({ details: { gated: true } });
          expect(await fixture.read()).toEqual([]);
        },
        true,
      );
    }
    const foreign = await cronService.add({
      name: "Sibling case",
      schedule: { kind: "every", everyMs: 60000 },
      sessionTarget: "current",
      wakeMode: "next-heartbeat",
      payload: { kind: "agentTurn", message: "Check" },
      delivery: { mode: "none" },
      owner: { ...ownedJob.owner, sessionKey: "agent:main:sibling-case" },
      agentId: "main",
      enabled: true,
    });
    await run("case-creation", async (tools) => {
      await addJob(tools, "Case job", {});
    });
    const own = expectDefined(
      (await fixture.read()).find((job) => job.name === "Case job"),
      "case job",
    );
    await run("case-reopen", async (tools) => {
      const call = (action: string, id?: string) =>
        tools.invoke(AUTOMATIONS_TOOL_NAME, {
          action,
          ...(id ? { jobId: id } : {}),
          ...(action === "update" ? { job: { name: "Updated case job" } } : {}),
        });
      const listed = JSON.stringify(await call("list"));
      expect(listed).toContain(own.id);
      expect(listed).not.toContain(foreign.id);
      for (const action of ["update", "remove"]) {
        await expect(call(action, foreign.id)).rejects.toThrow(/unknown cron job|not found/i);
        await call(action, own.id);
        if (action === "update") {
          expect((await fixture.readJob(own.id))?.name).toBe("Updated case job");
        }
      }
      expect((await fixture.read()).map((job) => job.id)).toEqual([foreign.id]);
    });
  },
);
it.each(["operator.cron", "operator.write"])(
  "persists only owned jobs through signed %s requester grants, also after device revocation",
  async (scope) => {
    using device = issuingDevice("scoped-creator-device");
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
    await inRun(
      runId,
      creatorAdmission,
      boundToFixture(async (identity, admitted, creator) => {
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
        // Admission checked the device once; revoking it mid-run does not refuse this run.
        device.revoke();
        await request("cron.add", { ...job, name: "After device revocation" });
        expect((await fixture.read()).map((entry) => entry.name)).toContain(
          "After device revocation",
        );
        expect(getAdmittedRunDelegatedAuthority(admitted)).toBeDefined();
        expect(creator).toMatchObject({ active: true, signal: { aborted: false } });
      }),
    );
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
    using device = issuingDevice("creator-device");
    await using _ = await cliLoopback(transport);
    const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
    client.internal = origin === "local" ? { isLocalClient: true } : { controlUiAdmin: true };
    const runId = `original-${transport}-creator`;
    const operatorAuthority = fixtureCronSource(client);
    const creatorAdmission = expectDefined(
      origin === "template-setup" || origin === "remote-chat"
        ? admitChatCron(runId, client, { operatorAuthority }, origin === "template-setup")
        : admission(runId, client, undefined, operatorAuthority),
      "fresh operator admission",
    );
    await inRun(
      runId,
      creatorAdmission,
      boundToFixture(async (_identity, admitted, capability) => {
        const creator = expectDefined(capability, "creator capability");
        const delegated = expectDefined(getAdmittedRunDelegatedAuthority(admitted), "admitted run");
        using tools = await openCreatorTools(admitted, creator, {
          transport,
          senderIsOwner: hasGatewayAdminScope(client),
        });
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
          // A started run keeps its admitted creator after the issuing device is revoked.
          device.revoke();
          await invoke("After device revocation");
          // A template declaration converges onto its existing job instead of adding one.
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
      operatorAuthority,
    );
  },
);

it.each(["admin", "caller", "non-admin"] as const)(
  "enforces native-app final-write authority: %s",
  async (scenario) => {
    const scope = scenario === "caller" ? "caller" : undefined;
    using _ = issuingDevice("native-admin-device");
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
    const creatorAdmission = admitChatCron(runId, client);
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
    await inRun(
      runId,
      creatorAdmission,
      withCreatorTools(async (tools) => {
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
  },
);
