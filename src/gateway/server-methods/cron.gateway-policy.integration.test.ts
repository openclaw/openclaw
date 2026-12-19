import { expectDefined } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { createTestAdmittedRunContext } from "../../agents/admitted-run-context.test-support.js";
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
import {
  createChannelReminderAuthorityFactory,
  resolvePersonalReminderOrigin,
} from "../../auto-reply/reply/personal-reminder-origin.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { resolveCronLegacyPinnedProfileId } from "../../cron/inference-binding.js";
import { createAccountCronScheduledToolPolicy } from "../../cron/scheduled-tool-policy.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { resolveFailureAlert } from "../../cron/service/failure-alerts.js";
import { loadCronStore } from "../../cron/store.js";
import type { CronJobCreate, CronJobPatch } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { createPluginRuntimeCapabilityLease } from "../../plugins/capability-lease.js";
import { createPluginServiceCronGetter } from "../../plugins/service-cron.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { pruneStaleControlPlaneBuckets } from "../control-plane-rate-limit.js";
import {
  mintCronCreatorAuthorityGrant,
  revokeCronCreatorAuthorityRunScope,
} from "../cron-creator-authority-grant.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { decideTurnGrant } from "../operator-admission.js";
import { recoveryFixture } from "../operator-run-recovery.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { handleGatewayRequest } from "../server-methods.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { cronHandlers } from "./cron.js";
import type { GatewayClient, RespondFn } from "./types.js";

const gatewayCall = vi.hoisted(() => vi.fn());
vi.mock("../../agents/tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/gateway.js")>()),
  callGatewayTool: gatewayCall,
}));

const managed = {
  tools: {
    gatewayPolicy: {
      allow: ["automations"],
      actions: { automations: ["list", "get", "add", "update", "run", "remove"] },
      automations: { scope: "caller", allowCommandJobs: false },
    },
  },
} satisfies OpenClawConfig;
const commandRestricted: OpenClawConfig = {
  tools: {
    gatewayPolicy: {
      ...managed.tools.gatewayPolicy,
      automations: { allowCommandJobs: false },
    },
  },
};
const jobInput: CronJobCreate = {
  name: "scheduled task",
  enabled: false,
  agentId: "main",
  schedule: { kind: "every", everyMs: 3_600_000 },
  sessionTarget: "isolated",
  wakeMode: "next-heartbeat",
  payload: { kind: "agentTurn", message: "Read the workspace", toolsAllow: [] },
  delivery: { mode: "none" },
};
const commandJob: CronJobCreate = {
  ...jobInput,
  payload: { kind: "command", argv: ["fixture-command"] },
};
const addOwnedJob = (cron: CronService) =>
  cron.add(
    {
      ...jobInput,
      owner: { sessionKey: "agent:main:main", agentId: "main", accountId: "default" },
    },
    {
      scheduledToolPolicy: createAccountCronScheduledToolPolicy({
        ownerSessionKey: "agent:main:main",
        ownerAccountId: "default",
      }),
    },
  );
function expectDenied(response: Parameters<RespondFn>, message: string) {
  expect(response[0]).toBe(false);
  expect(response[2]?.message).toContain(message);
}

afterEach(() => {
  pruneStaleControlPlaneBuckets(Number.MAX_SAFE_INTEGER);
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function withModelTurn(
  source: "operator" | "channel-owner",
  run: (identity: AgentRuntimeIdentity) => Promise<void>,
) {
  const runId = "automation-policy-model";
  const { operationalRunInstance } = createTestAdmittedRunContext(runId);
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  const capability = expectDefined(
    createCronCreatorAuthorityCapability(runId, { kind: "local" }, { source }),
    "model authority",
  );
  const identity: AgentRuntimeIdentity = {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: "agent:main:main",
    operationalRunInstance,
    delegatedAuthority: { kind: "local", ...authority },
  };
  try {
    await runWithCronCreatorAuthorityCapability(capability, () =>
      withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, () =>
        run(identity),
      ),
    );
  } finally {
    revokeCronCreatorAuthorityRunScope(capability);
    releaseAgentRunDelegatedAuthority(authority);
  }
}

function createTestChannelAuthority(profileId: string) {
  return createAdmittedRunOperatorAuthority({
    profileId,
    canonicalIdentity: { profileId },
    scopes: ["operator.write"],
    grant: decideTurnGrant(["operator.write"]),
    channelRecoverySource: {
      reference: {
        version: 1,
        id:
          profileId === "bob"
            ? "b67e1510-b18e-4bf9-b585-a4544665f823"
            : "c083c5f9-1134-4412-bdd1-ea7f2c12c167",
      },
    },
  });
}

function createPolicyFixture(storePath: string) {
  const commandRunner = vi.fn(async () => ({ status: "ok" as const }));
  const scheduler = createTestGatewayScheduler();
  const cron = new CronService({
    scheduler,
    storePath,
    cronEnabled: false,
    defaultAgentId: "main",
    log: createNoopLogger(),
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    runCommandJob: commandRunner,
  });
  const context = createDirectChatContext({
    cron,
    cronStorePath: storePath,
    getRuntimeConfig: () => getRuntimeConfigSnapshot() ?? {},
    validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
  });
  const invoke = async (
    method: string,
    params: Record<string, unknown>,
    identity?: AgentRuntimeIdentity,
    scopes = identity ? ["operator.write"] : ["operator.admin"],
    directClient?: GatewayClient,
  ) => {
    const client = directClient ?? createSyntheticPluginRuntimeClient({ scopes });
    if (identity) {
      client.internal = { ...client.internal, agentRuntimeIdentity: identity };
    }
    const respond = vi.fn<RespondFn>();
    const handler = expectDefined(cronHandlers[method], method);
    await handleGatewayRequest({
      req: { type: "req", id: "policy", method, params },
      context,
      client,
      respond,
      isWebchatConnect: () => false,
      extraHandlers: {
        [method]: handler,
      },
    });
    return expectDefined(respond.mock.calls[0], "cron response");
  };

  return {
    context,
    scheduler,
    cron,
    readJobs: () => loadCronStore(storePath),
    commandRunner,
    invoke,
    tool: (
      identity: AgentRuntimeIdentity,
      creatorToolAllowlist?: string[],
      operator?: ReturnType<typeof createAdmittedRunOperatorAuthority>,
    ) => {
      gatewayCall.mockImplementation(async (method: string, _options: unknown, params: unknown) => {
        const caller = getGatewayToolCallerIdentity();
        const client = operator
          ? createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] })
          : undefined;
        if (client && operator) {
          client.internal = { ...client.internal, operatorRunAuthority: operator };
        }
        const response = await invoke(
          method,
          params as Record<string, unknown>,
          {
            ...identity,
            ...caller,
          },
          undefined,
          client,
        );
        const [ok, value, error] = response;
        if (!ok) {
          throw new Error(error?.message ?? "cron request denied");
        }
        return value;
      });
      return createCronTool({
        config: getRuntimeConfigSnapshot() ?? {},
        runId: identity.operationalRunInstance.runId,
        agentSessionKey: identity.sessionKey,
        creatorToolAllowlist,
      });
    },
  };
}

async function withCron(run: (fixture: ReturnType<typeof createPolicyFixture>) => Promise<void>) {
  await withOpenClawTestState({ label: "cron-gateway-policy" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const fixture = createPolicyFixture(state.statePath("cron", "jobs.json"));
    const projection = await createSessionRowProjection({
      cfg: {},
      getConfig: fixture.context.getRuntimeConfig,
      context: fixture.context,
    });
    bindSessionRowProjection(fixture.context, () => projection);
    try {
      await fixture.cron.start();
      await run(fixture);
    } finally {
      projection.dispose();
      fixture.cron.stop();
      await fixture.scheduler.stop();
    }
  });
}

describe("Gateway automation policy", () => {
  it("requires write scope for authenticated owners to mutate their jobs", async () => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        const cfg = rolePolicyConfig();
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        const owner = roleClient("write", "automation-write-scope");
        const profileId = expectDefined(owner.authenticatedUserProfile, "owner").profileId;
        const fixture = createPolicyFixture(state.path("cron", "jobs.json"));
        const enqueue = vi.spyOn(fixture.cron, "enqueueRun");
        try {
          const job = await fixture.cron.add(jobInput, {
            createdActor: { type: "human", source: "profile", id: profileId },
          });
          const before = await fixture.readJobs();
          const beforeScratch = await fixture.cron.readScratch(job.id);
          for (const scope of ["operator.read", "operator.cron"]) {
            owner.connect.scopes = [scope];
            for (const method of ["cron.run", "cron.update", "cron.remove", "cron.scratch.set"]) {
              const response = await fixture.invoke(
                method,
                {
                  id: job.id,
                  ...(method === "cron.update" ? { patch: { description: "denied" } } : {}),
                  ...(method === "cron.scratch.set" ? { content: "denied" } : {}),
                },
                undefined,
                undefined,
                owner,
              );
              expect(response[0]).toBe(false);
              expect(await fixture.readJobs()).toEqual(before);
            }
          }
          expect(enqueue).not.toHaveBeenCalled();
          expect(await fixture.cron.readScratch(job.id)).toEqual(beforeScratch);
          owner.connect.scopes = ["operator.write"];
          const allowed = await fixture.invoke(
            "cron.update",
            { id: job.id, patch: { description: "allowed" } },
            undefined,
            undefined,
            owner,
          );
          expect(allowed[0], allowed[2]?.message).toBe(true);
          expect((await fixture.cron.readJob(job.id))?.description).toBe("allowed");
          const scratch = await fixture.invoke(
            "cron.scratch.set",
            { id: job.id, content: "allowed" },
            undefined,
            undefined,
            owner,
          );
          expect(scratch[0], scratch[2]?.message).toBe(true);
          expect((await fixture.cron.readScratch(job.id)).scratch?.content).toBe("allowed");
        } finally {
          fixture.cron.stop();
          await fixture.scheduler.stop();
        }
      },
    );
  });
  it.each(["operator", "channel-owner"] as const)(
    "keeps %s model calls scoped and preserves ordinary updates",
    async (source) => {
      await withCron(async ({ cron, tool, invoke, readJobs }) => {
        const owned = await addOwnedJob(cron);
        const foreign = await cron.add({
          ...jobInput,
          agentId: "other",
          name: "another Agent's task",
        });
        setRuntimeConfigSnapshot(managed);
        await withModelTurn(source, async (identity) => {
          const automation = tool(identity);
          await expect(
            automation.execute("foreign", {
              action: "update",
              jobId: foreign.id,
              job: { description: "must not change" },
            }),
          ).rejects.toThrow();
          await automation.execute("owned", {
            action: "update",
            jobId: owned.id,
            job: { description: "allowed update" },
          });
          expect((await readJobs()).jobs.find((job) => job.id === owned.id)?.description).toBe(
            "allowed update",
          );
          for (const method of ["cron.run", "cron.remove"]) {
            const denied = await invoke(method, { id: foreign.id }, identity);
            expectDenied(denied, "Automation not found");
            const allowed = await invoke(method, { id: owned.id }, identity);
            expect(allowed[0]).toBe(true);
            if (method === "cron.run") {
              expect(allowed[1]).toMatchObject({ ok: true, enqueued: true });
            }
          }
        });
        const { jobs } = await readJobs();
        expect(jobs.find((job) => job.id === foreign.id)?.description).toBeUndefined();
        expect(jobs.find((job) => job.id === owned.id)).toBeUndefined();
      });
    },
  );

  it("never stores an authored inference binding from any entry point", async () => {
    const authored = {
      version: 1,
      provider: "openai",
      profileId: "openai:existing",
      authorizationId: "a".repeat(64),
      authRequirement: "api-key",
      source: "user",
    };
    await withCron(async ({ cron, tool, invoke, readJobs }) => {
      expect(
        (await invoke("cron.add", { ...jobInput, name: "rpc add", inferenceBinding: authored }))[0],
      ).toBe(false);
      const pluginCron = expectDefined(
        createPluginServiceCronGetter({
          getCron: () => cron,
          lease: createPluginRuntimeCapabilityLease("fixture plugin"),
          isStopping: () => false,
          pluginId: "fixture-plugin",
        })(),
        "plugin service cron",
      );
      const pluginInput = {
        ...jobInput,
        name: "plugin add",
        description: "plugin add",
        schedule: { kind: "cron", expr: "0 * * * *" },
        inferenceBinding: authored,
      };
      await pluginCron.add(pluginInput);
      const plugin = expectDefined(
        (await readJobs()).jobs.find((job) => job.name === "plugin add"),
        "plugin job",
      );
      const ids = [plugin.id];
      const reminder = await cron.add({
        ...jobInput,
        name: "reminder",
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Remember" },
      });
      ids.push(reminder.id);
      for (const [id, patch] of [
        [plugin.id, { description: "rpc edit" }],
        [reminder.id, { payload: { kind: "agentTurn", model: "openai/gpt-4.1" } }],
      ] as const) {
        expect(
          (await invoke("cron.update", { id, patch: { ...patch, inferenceBinding: authored } }))[0],
        ).toBe(false);
      }
      const pluginPatch = { description: "plugin edit", inferenceBinding: authored };
      await pluginCron.update(plugin.id, pluginPatch);
      setRuntimeConfigSnapshot(managed);
      await withModelTurn("operator", async (identity) => {
        const automation = tool(identity);
        await expect(
          automation.execute("tool-add", {
            action: "add",
            job: { ...jobInput, name: "tool add", inferenceBinding: authored },
          }),
        ).rejects.toThrow();
        await expect(
          automation.execute("tool-update", {
            action: "update",
            jobId: plugin.id,
            job: { description: "tool edit", inferenceBinding: authored },
          }),
        ).rejects.toThrow();
      });
      const { jobs } = await readJobs();
      expect(jobs.map((job) => job.id)).toEqual(expect.arrayContaining(ids));
      for (const job of jobs) {
        expect(job, job.name).not.toHaveProperty("inferenceBinding");
        expect(resolveCronLegacyPinnedProfileId(job, "openai")).toBeUndefined();
      }
    });
  });

  it.each(["operator.cron", "operator.write"])(
    "allows %s to manage only the current conversation's jobs without a management policy",
    async (scope) => {
      await withCron(async ({ cron, invoke, readJobs }) => {
        for (const sessionKey of ["agent:main:main", "agent:main:other"]) {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey },
            { sessionId: sessionKey, updatedAt: 1, visibility: "shared" },
          );
        }
        const owned = await addOwnedJob(cron);
        const foreign = await cron.add({
          ...jobInput,
          owner: { sessionKey: "agent:main:other", agentId: "main", accountId: "default" },
        });
        await withModelTurn("channel-owner", async (identity) => {
          const list = await invoke("cron.list", { includeDisabled: true }, identity, [scope]);
          expect(list[0]).toBe(true);
          expect(list[1]).toMatchObject({ jobs: [expect.objectContaining({ id: owned.id })] });
          for (const method of ["cron.get", "cron.update", "cron.run", "cron.remove"]) {
            const params = method === "cron.update" ? { patch: { description: "allowed" } } : {};
            const runDenied = method === "cron.run" && scope === "operator.cron";
            expectDenied(
              await invoke(method, { id: foreign.id, ...params }, identity, [scope]),
              runDenied
                ? "missing scope: operator.admin"
                : method === "cron.get"
                  ? "cron job not found"
                  : "Automation not found",
            );
            const response = await invoke(method, { id: owned.id, ...params }, identity, [scope]);
            if (runDenied) {
              expectDenied(response, "missing scope: operator.admin");
            } else {
              expect(response[0], response[2]?.message).toBe(true);
            }
          }
        });
        expect((await readJobs()).jobs.map((job) => job.id)).toEqual([foreign.id]);
      });
    },
  );

  it.each([
    "cron-only direct caller",
    "ordinary caller",
    "session-only runtime",
    "read-only runtime",
  ] as const)("keeps mutation authority restricted for %s", async (scenario) => {
    await withCron(async ({ cron, invoke, readJobs }) => {
      const job = await addOwnedJob(cron);
      const before = await readJobs();
      setRuntimeConfigSnapshot({});
      for (const method of ["cron.update", "cron.remove", "cron.run"]) {
        await withModelTurn("channel-owner", async (identity) => {
          const response = await invoke(
            method,
            {
              id: job.id,
              ...(method === "cron.update" ? { patch: { description: "denied" } } : {}),
            },
            scenario === "ordinary caller" || scenario === "cron-only direct caller"
              ? undefined
              : identity,
            [
              scenario === "read-only runtime"
                ? "operator.read"
                : scenario === "session-only runtime"
                  ? "operator.sessions.write"
                  : scenario === "cron-only direct caller"
                    ? "operator.cron"
                    : "operator.write",
            ],
          );
          expect(response[0]).toBe(false);
          expect(response[2]?.message).toBe("missing scope: operator.admin");
        });
        expect(await readJobs()).toEqual(before);
      }
    });
  });

  it.each([
    ["conversion", false, { payload: { kind: "command", argv: ["fixture-command"] } }],
    ["on-exit conversion", false, { schedule: { kind: "on-exit", command: "fixture-command" } }],
    ["metadata", true, { description: "changed" }],
    ["enable", true, { enabled: true }],
    [
      "conversion away from command",
      true,
      { payload: { kind: "agentTurn", message: "changed", toolsAllow: [] } },
    ],
  ] satisfies Array<[string, boolean, CronJobPatch]>)(
    "blocks command %s without changing persisted jobs",
    async (_name, command, patch) => {
      await withCron(async ({ cron, invoke, readJobs }) => {
        const job = await cron.add(command ? commandJob : jobInput);
        const before = await readJobs();
        setRuntimeConfigSnapshot(commandRestricted);
        await withModelTurn("operator", async (identity) => {
          const grant = expectDefined(
            bindCronManagementGrant(identity.operationalRunInstance.runId),
            "management grant",
          ).mint("cron.update");
          const response = await invoke(
            "cron.update",
            { id: job.id, patch },
            { ...identity, cronManagementGrant: grant },
          );
          expectDenied(response, "command automations");
        });
        expect(await readJobs()).toEqual(before);
      });
    },
  );

  it("blocks kindless model updates after resolving the stored command payload", async () => {
    await withCron(async ({ cron, tool, readJobs }) => {
      const job = await cron.add(commandJob);
      const before = await readJobs();
      setRuntimeConfigSnapshot(commandRestricted);
      await withModelTurn("operator", async (identity) => {
        await expect(
          tool(identity).execute("kindless", {
            action: "update",
            jobId: job.id,
            job: { payload: { timeoutSeconds: 3 } },
          }),
        ).rejects.toThrow("automation command payloads cannot be created or edited");
      });
      expect(await readJobs()).toEqual(before);
    });
  });

  it("blocks model command creation and runs while direct human administration succeeds", async () => {
    await withCron(async ({ cron, tool, invoke, readJobs, commandRunner }) => {
      const job = await cron.add(commandJob);
      setRuntimeConfigSnapshot(commandRestricted);
      await withModelTurn("operator", async (identity) => {
        const create = await invoke("cron.add", commandJob, identity, ["operator.admin"]);
        expectDenied(create, "command automations");
        await expect(
          tool(identity).execute("run", { action: "run", jobId: job.id }),
        ).rejects.toThrow("command automations");
      });
      expect((await readJobs()).jobs).toHaveLength(1);
      expect(commandRunner).not.toHaveBeenCalled();
      const create = await invoke("cron.add", { ...commandJob, name: "human-created command" });
      expect(create[0]).toBe(true);
      expect((await readJobs()).jobs).toHaveLength(2);
      const update = await invoke("cron.update", {
        id: job.id,
        patch: { description: "human edit" },
      });
      expect(update[0]).toBe(true);
      const run = await invoke("cron.run", { id: job.id, mode: "force", waitTimeoutMs: 10_000 });
      expect(run[0]).toBe(true);
      expect(commandRunner).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ["explicit restricted deployment", managed, {}, false, false],
    ["explicit unrestricted deployment", {}, managed, true, true],
    ["startup fallback", undefined, managed, false, false],
    ["startup command restriction", undefined, commandRestricted, false, true],
  ] as const)(
    "constructs tools using the %s",
    async (_name, config, startup, commandAllowed, managementAllowed) => {
      setRuntimeConfigSnapshot(startup);
      await withModelTurn("operator", async (identity) => {
        const automation = createCronTool({ config, runId: identity.operationalRunInstance.runId });
        expect(
          Value.Check(automation.parameters, {
            action: "update",
            jobId: "command-job",
            job: { payload: { kind: "command", argv: ["fixture-command"] } },
          }),
        ).toBe(commandAllowed);
        expect(
          bindCronManagementGrant(identity.operationalRunInstance.runId, config) !== undefined,
        ).toBe(managementAllowed);
      });
    },
  );
});

it("refuses enabled host command creation for a sandbox-required role without saving a job", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const cfg = rolePolicyConfig();
      const commandScopes: GatewayOperatorRoleDefinition["scopes"] = [
        "operator.read",
        "operator.write",
        "operator.admin",
      ];
      for (const role of ["write", "view"] as const) {
        expectDefined(cfg.gateway?.roles?.definitions?.[role], "command role").scopes =
          commandScopes;
      }
      expectDefined(cfg.gateway?.roles?.definitions?.write, "writer role").sandbox = "required";
      setRuntimeConfigSnapshot(cfg);
      const fixture = createPolicyFixture(state.path("cron", "jobs.json"));
      const { cron, context, readJobs } = fixture;
      try {
        for (const role of ["write", "view"] as const) {
          const profileId = expectDefined(
            roleClient(role, `command-create-${role}`).authenticatedUserProfile,
            "command creator",
          ).profileId;
          const { client } = await recoveryFixture(state.stateDir, profileId, {
            config: cfg,
            context,
            tokenlessDevice: true,
            scopes: commandScopes,
          });
          client.internal = { ...client.internal, operatorAccessAuthority: null };
          using device = {
            ...captureGatewayDeviceRevocation(context, { role: "operator" }, () => true),
            [Symbol.dispose]() {
              this.release();
            },
          };
          for (const enabled of [true, undefined, false]) {
            const before = await readJobs();
            const input: Record<string, unknown> = {
              ...commandJob,
              enabled,
              ...(enabled === false ? { declarationKey: `paused-command-${role}` } : {}),
            };
            if (enabled === undefined) {
              delete input.enabled;
            }
            const creation = dispatchGatewayRequestInProcess("cron.add", input, {
              client,
              context,
              hasCurrentClientAuthority: device.isCurrent,
            });
            if (role === "write" && enabled !== false) {
              await expect(creation).rejects.toMatchObject({
                code: "INVALID_REQUEST",
                message: expect.stringContaining("your role requires a sandbox"),
                details: { mutationAccepted: false },
              });
              expect(await readJobs()).toEqual(before);
            } else {
              await expect(creation).resolves.toMatchObject(
                enabled === false ? { created: true, job: { enabled: false } } : { enabled: true },
              );
              if (enabled === false) {
                delete input.enabled;
                await expect(
                  dispatchGatewayRequestInProcess("cron.add", input, {
                    client,
                    context,
                    hasCurrentClientAuthority: device.isCurrent,
                  }),
                ).resolves.toMatchObject({ created: false, job: { enabled: false } });
              }
              expect((await readJobs()).jobs).toHaveLength(before.jobs.length + 1);
            }
          }
        }
        expect(fixture.commandRunner).not.toHaveBeenCalled();
      } finally {
        cron.stop();
        await fixture.scheduler.stop();
      }
    },
  );
});

it("finishes an admitted cron retarget after role access changes and refuses the next retarget", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const cfg = rolePolicyConfig();
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const client = roleClient("write", "retarget-writer");
      const profileId = expectDefined(client.authenticatedUserProfile, "writer").profileId;
      const { cron, invoke, readJobs, scheduler } = createPolicyFixture(
        state.path("cron", "jobs.json"),
      );
      try {
        const job = await cron.add(jobInput, {
          createdActor: { type: "human", source: "profile", id: profileId },
        });
        const update = cron.updateWithPrecondition.bind(cron);
        vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
          setRuntimeConfigSnapshot(rolePolicyConfig(["other"]));
          return update(...args);
        });
        const first = await invoke(
          "cron.update",
          { id: job.id, patch: { sessionKey: "agent:main:admitted-target" } },
          undefined,
          undefined,
          client,
        );
        expect(first[0], first[2]?.message).toBe(true);
        expect((await readJobs()).jobs.find((entry) => entry.id === job.id)?.sessionKey).toBe(
          "agent:main:admitted-target",
        );
        const next = await invoke(
          "cron.update",
          { id: job.id, patch: { sessionKey: "agent:main:next-target" } },
          undefined,
          undefined,
          client,
        );
        expect(next[0]).toBe(false);
        expect((await readJobs()).jobs.find((entry) => entry.id === job.id)?.sessionKey).toBe(
          "agent:main:admitted-target",
        );
      } finally {
        cron.stop();
        await scheduler.stop();
      }
    },
  );
});

it.each([true, false])("transfers an automation without changing enabled=%s", async (enabled) => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const cfg = rolePolicyConfig();
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const alice = roleClient("view", "automation-alice");
      const bob = roleClient("view", "automation-bob");
      const aliceId = expectDefined(alice.authenticatedUserProfile, "Alice").profileId;
      const bobId = expectDefined(bob.authenticatedUserProfile, "Bob").profileId;
      const fixture = createPolicyFixture(state.path("cron", "jobs.json"));
      const { cron, invoke } = fixture;
      try {
        const job = await cron.add(
          { ...jobInput, enabled },
          {
            createdActor: { type: "human", source: "profile", id: aliceId },
          },
        );
        expect(job.ownerProfileId).toBe(aliceId);
        const update = (client: GatewayClient, patch: Record<string, unknown>) =>
          invoke("cron.update", { id: job.id, patch }, undefined, undefined, client);
        const edited = await update(alice, { description: "owned edit" });
        expect(edited[0], edited[2]?.message).toBe(true);
        expect(
          (await invoke("cron.update", { id: job.id, patch: { description: "admin edit" } }))[0],
        ).toBe(true);
        expectDenied(await update(bob, { description: "foreign edit" }), "Automation not found");
        expectDenied(await update(bob, { ownerProfileId: bobId }), "Automation not found");
        expectDenied(
          await update(alice, { ownerProfileId: "missing-profile" }),
          "existing human owner",
        );
        const prior = await cron.readJob(job.id);
        expect((await update(alice, { ownerProfileId: bobId }))[0]).toBe(true);
        if (enabled) {
          const offered = await cron.readJob(job.id);
          expect(offered).toMatchObject({
            ownerProfileId: aliceId,
            pendingOwnerProfileId: bobId,
            enabled: true,
          });
          expect(offered?.state.nextRunAtMs).toBe(prior?.state.nextRunAtMs);
          expect(offered?.operatorSource).toEqual(prior?.operatorSource);
          const revision = resolveCronJobConfigRevision(offered!);
          expectDenied(await update(bob, { name: "Not the owner yet" }), "Automation not found");
          expectDenied(await update(bob, { ownerProfileId: bobId }), "Automation not found");
          expectDenied(
            await invoke(
              "cron.update",
              {
                id: job.id,
                expectedConfigRevision: revision,
                patch: {
                  ownerProfileId: bobId,
                  payload: { kind: "agentTurn", message: "Unreviewed" },
                },
              },
              undefined,
              undefined,
              bob,
            ),
            "Automation not found",
          );
          const email = "automation-bob@example.test";
          const recipient: GatewayClient = {
            ...bob,
            connId: "transfer-recipient",
            authenticatedUserId: email,
            authPolicy: captureGatewayAuthPolicy(cfg, {
              role: "operator",
              authMethod: "trusted-proxy",
              verifiedIdentity: email,
            }),
            internal: {
              ...bob.internal,
              authenticatedOperator: true,
              authenticatedControlUi: true,
              operatorAccessAuthority: null,
            },
          };
          using device = {
            release: captureGatewayDeviceRevocation(
              fixture.context,
              { role: "operator" },
              () => true,
            ),
            [Symbol.dispose]() {
              this.release.release();
            },
          };
          const accept = () =>
            dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, expectedConfigRevision: revision, patch: { ownerProfileId: bobId } },
              {
                client: recipient,
                context: fixture.context,
                hasCurrentClientAuthority: device.release.isCurrent,
              },
            );
          expect((await update(alice, { ownerProfileId: aliceId }))[0]).toBe(true);
          await expect(accept()).rejects.toThrow(/not found/i);
          expect((await update(alice, { ownerProfileId: bobId }))[0]).toBe(true);
          await expect(accept()).resolves.toMatchObject({ ownerProfileId: bobId, enabled: true });
          const saved = (await fixture.readJobs()).jobs.find((j) => j.id === job.id);
          expect(saved?.state.nextRunAtMs).toBe(prior?.state.nextRunAtMs);
          expect(saved?.operatorSource?.source.snapshot.profileId).toBe(bobId);
          expect(saved?.useTransferredOwnerAccount).toBe(true);
          expect(saved?.ownerTransferPending).toBeUndefined();
          expect(saved?.pendingOwnerProfileId).toBeUndefined();
        } else {
          expect((await fixture.readJobs()).jobs.find((j) => j.id === job.id)).toMatchObject({
            ownerProfileId: bobId,
            enabled: false,
            ownerTransferPending: true,
          });
        }
        expect(cron.getJob(job.id)).toMatchObject({
          ownerProfileId: bobId,
          enabled,
          createdActor: { id: aliceId },
        });
        expectDenied(await update(alice, { description: "former owner" }), "Automation not found");
        expect((await update(bob, { description: "new owner" }))[0]).toBe(true);
        expectDenied(
          await invoke("cron.remove", { id: job.id }, undefined, undefined, alice),
          "Automation not found",
        );
        expect((await invoke("cron.remove", { id: job.id }, undefined, undefined, bob))[0]).toBe(
          true,
        );
      } finally {
        cron.stop();
        await fixture.scheduler.stop();
      }
    },
  );
});

// Exercise the real cron handlers with two humans sharing the same group session.
it("limits personal reminder reads and removal to the originating human in one topic", async () => {
  vi.stubEnv("OPENAI_API_KEY", "synthetic-reminder-fixture-key");
  await withCron(async ({ cron, invoke }) => {
    const sessionKey = "agent:main:main";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId: sessionKey, updatedAt: 1, visibility: "shared" },
    );
    const add = (profileId: string, threadId = "topic-1") =>
      cron.add(
        {
          ...jobInput,
          schedule: { kind: "at", at: "2030-01-01T00:00:00.000Z" },
          owner: { sessionKey, agentId: "main", accountId: "default" },
          delivery: {
            mode: "announce",
            channel: "telegram",
            to: "group-1",
            accountId: "default",
            threadId,
          },
        },
        {
          createdActor: { type: "human", source: "profile", id: profileId },
          scheduledToolPolicy: createAccountCronScheduledToolPolicy({
            ownerSessionKey: sessionKey,
            ownerAccountId: "default",
          }),
        },
      );
    const alice = await add("alice");
    const bob = await add("bob");
    const aliceOtherTopic = await add("alice", "topic-2");
    await withModelTurn("channel-owner", async (identity) => {
      const scope = expectDefined(
        createCronCreatorAuthorityCapability(
          identity.operationalRunInstance.runId,
          { kind: "local" },
          undefined,
          () => true,
          undefined,
          true,
          {
            personalReminder: {
              profileId: "alice",
              agentId: "main",
              sessionKey,
              sessionId: sessionKey,
              accountId: "default",
              to: "group-1",
              threadId: "topic-1",
            },
          },
        ),
        "alice scope",
      );
      const bobScope = expectDefined(
        createCronCreatorAuthorityCapability(
          identity.operationalRunInstance.runId,
          { kind: "local" },
          undefined,
          () => true,
          undefined,
          true,
          {
            personalReminder: {
              profileId: "bob",
              agentId: "main",
              sessionKey,
              sessionId: sessionKey,
              accountId: "default",
              to: "group-1",
              threadId: "topic-1",
            },
          },
        ),
        "bob scope",
      );
      const call = (
        method: string,
        params: Record<string, unknown>,
        profile: string,
        runtime: Partial<AgentRuntimeIdentity> = {},
      ) => {
        const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
        client.internal = {
          ...client.internal,
          operatorRunAuthority: createTestChannelAuthority(profile),
        };
        return invoke(
          method,
          params,
          {
            ...identity,
            turnSourceChannel: "telegram",
            turnSourceAccountId: "default",
            turnSourceTo: "group-1",
            turnSourceThreadId: "topic-1",
            ...runtime,
            cronCreatorAuthorityGrant: mintCronCreatorAuthorityGrant(
              profile === "bob" ? bobScope : scope,
              undefined,
              undefined,
              undefined,
              "requester",
              undefined,
              profile,
            ),
          },
          undefined,
          client,
        );
      };
      try {
        const list = await call("cron.list", { includeDisabled: true }, "alice");
        expect(list[0]).toBe(true);
        expect(list[1]).toMatchObject({ jobs: [expect.objectContaining({ id: alice.id })] });
        const delegated = await call("cron.get", { id: alice.id }, "alice", {
          agentId: "worker",
          sessionKey: "agent:worker:subagent:child",
          turnSourceTo: "different-runtime-route",
          turnSourceAccountId: "other",
        });
        expect(delegated[0]).toBe(true);
        expectDenied(await call("cron.get", { id: bob.id }, "alice"), "cron job not found");
        expectDenied(
          await call("cron.get", { id: aliceOtherTopic.id }, "alice"),
          "cron job not found",
        );
        expectDenied(
          await call("cron.remove", { id: aliceOtherTopic.id }, "alice"),
          "Automation not found",
        );
        expectDenied(await call("cron.remove", { id: bob.id }, "alice"), "Automation not found");
        for (const method of ["cron.bind"]) {
          const denied = await call(method, { id: alice.id }, "alice");
          expect(denied[0]).toBe(false);
          expect(denied[2]?.message).toMatch(
            /Caller automations allow only|missing scope: operator.admin/,
          );
        }
        const reminder = {
          ...jobInput,
          schedule: { kind: "at", at: "2030-01-01T00:00:00.000Z" },
          deleteAfterRun: true,
          sessionTarget: "current",
          sessionKey,
          payload: { kind: "agentTurn", message: "Reminder", toolsAllow: [] },
          delivery: {
            mode: "announce",
            channel: "telegram",
            to: "group-1",
            accountId: "default",
            threadId: "topic-1",
          },
        };
        const created = await call("cron.add", reminder, "alice");
        expect(created[0], created[2]?.message).toBe(true);
        const createdId = (created[1] as { id: string }).id;
        const storedReminder = expectDefined(cron.getJob(createdId), "stored caller reminder");
        expect(storedReminder).toMatchObject({
          ownerProfileId: "alice",
          createdActor: { type: "human", source: "profile", id: "alice" },
          failureAlert: false,
        });
        const externalDefaults = {
          deps: {
            defaultAgentId: "main",
            cronConfig: {
              failureAlert: { enabled: true, after: 1, channel: "telegram", to: "other-group" },
            },
          },
        };
        expect(
          resolveFailureAlert(externalDefaults, { ...storedReminder, failureAlert: undefined }),
        ).toMatchObject({ channel: "telegram", to: "other-group" });
        expect(resolveFailureAlert(externalDefaults, storedReminder)).toBeNull();
        expect((await cron.readJob(createdId))?.failureAlert).toBe(false);
        for (const failureAlert of [
          null,
          {},
          { after: 1, channel: "telegram", to: "other-group" },
        ]) {
          expectDenied(
            await call("cron.update", { id: createdId, patch: { failureAlert } }, "alice"),
            "Caller automations require",
          );
          expect(cron.getJob(createdId)?.failureAlert).toBe(false);
        }
        const safeEnqueue = vi
          .spyOn(cron, "enqueueRun")
          .mockImplementationOnce(async (_id, _mode, opts) => {
            opts?.commitGuard?.();
            return { ok: true, enqueued: true, runId: "safe-reminder-run" };
          });
        expect((await call("cron.run", { id: createdId }, "alice"))[0]).toBe(true);
        expect(safeEnqueue).toHaveBeenCalledOnce();
        safeEnqueue.mockRestore();
        const racedEnqueue = vi
          .spyOn(cron, "enqueueRun")
          .mockImplementationOnce(async (_id, _mode, opts) => {
            const reread = vi.spyOn(cron, "getJob").mockReturnValue({
              ...storedReminder,
              failureAlert: undefined,
            });
            try {
              opts?.commitGuard?.();
              throw new Error("Expected the commit guard to reject inherited alerts");
            } finally {
              reread.mockRestore();
            }
          });
        expectDenied(await call("cron.run", { id: createdId }, "alice"), "failure alerts");
        expect(racedEnqueue).toHaveBeenCalledOnce();
        racedEnqueue.mockRestore();
        const legacySource = {
          version: 1 as const,
          kind: "channel" as const,
          agentId: "main",
          sessionKey,
          sourceRunId: "legacy-reminder-source",
          snapshot: {
            reference: { version: 1 as const, id: "c083c5f9-1134-4412-bdd1-ea7f2c12c167" },
            profileId: "alice",
            scopes: ["operator.write"],
          },
        };
        const legacy = await cron.add(
          {
            ...jobInput,
            enabled: true,
            schedule: { kind: "at", at: "2030-01-01T00:00:00.000Z" },
            sessionTarget: "current",
            sessionKey,
            owner: { sessionKey, agentId: "main", accountId: "default" },
            delivery: {
              mode: "announce",
              channel: "telegram",
              to: "group-1",
              accountId: "default",
              threadId: "topic-1",
            },
          },
          {
            createdActor: { type: "human", source: "profile", id: "alice" },
            operatorSource: legacySource,
            sourceConversation: { sessionKey, sessionId: sessionKey },
            scheduledToolPolicy: createAccountCronScheduledToolPolicy({
              ownerSessionKey: sessionKey,
              ownerAccountId: "default",
            }),
          },
        );
        expect(legacy.enabled).toBe(true);
        expect(legacy.failureAlert).toBeUndefined();
        expect(legacy.operatorSource?.source).toEqual(legacySource);
        const enqueue = vi.spyOn(cron, "enqueueRun");
        expectDenied(await call("cron.run", { id: legacy.id }, "alice"), "failure alerts");
        expect(enqueue).not.toHaveBeenCalled();
        enqueue.mockRestore();
        const beforePause = structuredClone(expectDefined(cron.getJob(legacy.id), "legacy job"));
        expectDenied(
          await call("cron.update", { id: legacy.id, patch: { enabled: false } }, "bob"),
          "Automation not found",
        );
        for (const unsafe of [
          { enabled: false, failureAlert: null },
          {
            enabled: false,
            delivery: { mode: "announce", channel: "telegram", to: "other-group" },
          },
          { enabled: false, payload: { kind: "agentTurn", message: "changed" } },
        ]) {
          expect((await call("cron.update", { id: legacy.id, patch: unsafe }, "alice"))[0]).toBe(
            false,
          );
          expect(cron.getJob(legacy.id)?.enabled).toBe(true);
        }
        expect(
          (
            await call(
              "cron.update",
              {
                id: legacy.id,
                expectedConfigRevision: "stale-revision",
                patch: { enabled: false },
              },
              "alice",
            )
          )[0],
        ).toBe(false);
        expect(cron.getJob(legacy.id)?.enabled).toBe(true);
        const paused = await call(
          "cron.update",
          { id: legacy.id, patch: { enabled: false } },
          "alice",
        );
        expect(paused[0], paused[2]?.message).toBe(true);
        const afterPause = expectDefined(await cron.readJob(legacy.id), "paused legacy job");
        expect(afterPause.enabled).toBe(false);
        for (const field of [
          "owner",
          "ownerProfileId",
          "createdActor",
          "delivery",
          "failureAlert",
          "operatorSource",
          "sourceConversation",
          "scheduledToolPolicy",
          "runtimeAuthority",
          "toolsAllowProvenance",
          "agentId",
          "sessionKey",
          "sessionTarget",
          "schedule",
          "payload",
          "trigger",
        ] as const) {
          expect(afterPause[field], field).toEqual(beforePause[field]);
        }
        expectDenied(
          await call("cron.update", { id: legacy.id, patch: { enabled: true } }, "alice"),
          "Caller automations require",
        );
        expect(cron.getJob(legacy.id)?.enabled).toBe(false);
        await cron.remove(legacy.id);
        const recurring = await call(
          "cron.add",
          {
            ...reminder,
            deleteAfterRun: false,
            schedule: { kind: "every", everyMs: 60000 },
          },
          "alice",
        );
        expect(recurring[0], recurring[2]?.message).toBe(true);
        const recurringId = (recurring[1] as { id: string }).id;
        expect((await call("cron.get", { id: recurringId }, "alice"))[0]).toBe(true);
        expectDenied(await call("cron.get", { id: recurringId }, "bob"), "cron job not found");
        const disabled = await call(
          "cron.update",
          { id: recurringId, patch: { enabled: false } },
          "alice",
        );
        expect(disabled[0], disabled[2]?.message).toBe(true);
        expect((await call("cron.runs", { id: recurringId, limit: 1 }, "alice"))[0]).toBe(true);
        expect((await call("cron.remove", { id: recurringId }, "alice"))[0]).toBe(true);
        expectDenied(await call("cron.get", { id: createdId }, "bob"), "cron job not found");
        expectDenied(await call("cron.remove", { id: createdId }, "bob"), "Automation not found");
        expect((await call("cron.remove", { id: createdId }, "alice"))[0]).toBe(true);
        for (const bad of [
          { ...reminder, delivery: { ...reminder.delivery, to: "another-group" } },
          { ...reminder, delivery: { ...reminder.delivery, threadId: "another-topic" } },
          { ...reminder, sessionKey: "agent:main:other" },
          {
            ...reminder,
            payload: { kind: "agentTurn", message: "x", toolsAllowIsDefault: true, toolsAllow: [] },
          },
          { ...reminder, payload: { kind: "agentTurn", message: "x", toolsAllow: ["*"] } },
          { ...reminder, trigger: { script: "return true" } },
          { ...reminder, failureAlert: { after: 1, to: "other" } },
        ]) {
          expectDenied(await call("cron.add", bad, "alice"), "Caller automations require");
        }
        expect((await call("cron.remove", { id: alice.id }, "alice"))[0]).toBe(true);
        expect((await call("cron.get", { id: bob.id }, "bob"))[0]).toBe(true);
      } finally {
        revokeCronCreatorAuthorityRunScope(scope);
        revokeCronCreatorAuthorityRunScope(bobScope);
      }
    });
  });
});

it.each([
  {
    label: "one-shot reminder",
    schedule: { kind: "at", at: "2030-01-01T00:00:00.000Z" },
    tools: [],
  },
  {
    label: "tool-using recurring job",
    schedule: { kind: "every", everyMs: 60_000 },
    tools: ["read"],
  },
])("manages an accepted $label from a fresh nonowner topic turn", async ({ schedule, tools }) => {
  vi.stubEnv("OPENAI_API_KEY", "synthetic-reminder-fixture-key");
  await withCron(async ({ cron, tool, invoke }) => {
    const sessionKey = "agent:main:telegram:group:-1001234567890:topic:99";
    const sessionId = "reminder-topic-session";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId, updatedAt: 1, visibility: "shared" },
    );
    const otherSessionKey = "agent:main:telegram:group:-1001234567890:topic:100";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: otherSessionKey },
      { sessionId: "other-topic-session", updatedAt: 1, visibility: "shared" },
    );
    let sequence = 0;
    const turn = async (
      profileId: string,
      args: Record<string, unknown>,
      route: { threadId?: string; accountId?: string; sessionKey?: string } = {},
      personalProfileId?: string,
    ) => {
      const turnSessionKey = route.sessionKey ?? sessionKey;
      const turnSessionId = route.sessionKey ? "other-topic-session" : sessionId;
      const runId = "reminder-turn-" + ++sequence;
      const { operationalRunInstance } = createTestAdmittedRunContext(runId);
      const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
      const operator = createTestChannelAuthority(profileId);
      const replyRoute = {
        channel: "telegram",
        to: "telegram:-1001234567890",
        accountId: route.accountId ?? "default",
        threadId: route.threadId ?? "99",
      };
      const personalReminder = resolvePersonalReminderOrigin({
        eligible: true,
        messageProvider: "telegram",
        operator,
        requesterProfileId: profileId,
        sessionKey: turnSessionKey,
        sessionId: turnSessionId,
        replyRoute,
      });
      const factory = expectDefined(
        createChannelReminderAuthorityFactory({
          inherited: false,
          fresh: true,
          messageProvider: "telegram",
          senderId: profileId,
          accountId: replyRoute.accountId,
          cronOwner: {},
          isCurrentChannelOwner: () => false,
          isCurrentPersonalRequester: () => true,
          personalReminder,
          personalProfileId,
          operator,
        }),
        "reminder authority factory",
      );
      const scope = expectDefined(factory(runId), "fresh reminder scope");
      const identity: AgentRuntimeIdentity = {
        kind: "agentRuntime",
        agentId: "main",
        sessionKey: turnSessionKey,
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        turnSourceChannel: "telegram",
        turnSourceAccountId: replyRoute.accountId,
        turnSourceTo: replyRoute.to,
        turnSourceThreadId: replyRoute.threadId,
      };
      try {
        return await runWithCronCreatorAuthorityCapability(scope, () =>
          withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, () =>
            tool(identity, ["read"], operator).execute(runId, args),
          ),
        );
      } finally {
        revokeCronCreatorAuthorityRunScope(scope);
        releaseAgentRunDelegatedAuthority(authority);
      }
    };
    const created = await turn("alice", {
      action: "add",
      job: {
        name: "Personal reminder",
        schedule,
        sessionTarget: "current",
        payload: { kind: "agentTurn", message: "Reminder", toolsAllow: tools },
        delivery: { mode: "announce" },
      },
    });
    const id = (created.details as { id: string }).id;
    expect(cron.getJob(id)).toMatchObject({
      ownerProfileId: "alice",
      enabled: true,
      payload: { toolsAllow: tools },
    });
    expect((await turn("alice", { action: "list", includeDisabled: true })).details).toMatchObject({
      jobs: [expect.objectContaining({ id })],
      total: 1,
    });
    expect((await turn("alice", { action: "get", jobId: id })).details).toMatchObject({ id });
    await turn("alice", { action: "update", jobId: id, job: { enabled: false } });
    expect(cron.getJob(id)).toMatchObject({ enabled: false, payload: { toolsAllow: tools } });
    await expect(
      turn("alice", {
        action: "update",
        jobId: id,
        job: { payload: { toolsAllow: ["write"] } },
      }),
    ).rejects.toThrow(/cannot be carried from this creator turn/);
    expect(cron.getJob(id)).toMatchObject({ payload: { kind: "agentTurn", toolsAllow: tools } });
    for (const [profileId, route] of [
      ["bob", {}],
      ["alice", { threadId: "100" }],
      ["alice", { accountId: "other" }],
    ] as const) {
      expect(
        (await turn(profileId, { action: "list", includeDisabled: true }, route)).details,
      ).toMatchObject({ jobs: [], total: 0 });
      for (const action of ["get", "remove"]) {
        await expect(turn(profileId, { action, jobId: id }, route)).rejects.toThrow(/not found/);
      }
    }
    // A verified personal editor keeps its released management surface across
    // topics, without acquiring a new route or a manual-run capability there.
    const otherTopic = { threadId: "100", sessionKey: otherSessionKey };
    const beforePersonalEdit = expectDefined(cron.getJob(id), "personal job before edit");
    expect(
      (await turn("alice", { action: "list", includeDisabled: true }, otherTopic, "alice")).details,
    ).toMatchObject({ jobs: [expect.objectContaining({ id })], total: 1 });
    expect(
      (await turn("alice", { action: "get", jobId: id }, otherTopic, "alice")).details,
    ).toMatchObject({ id });
    await turn(
      "alice",
      { action: "update", jobId: id, job: { enabled: true } },
      otherTopic,
      "alice",
    );
    expect(cron.getJob(id)).toMatchObject({
      enabled: true,
      owner: beforePersonalEdit.owner,
      delivery: beforePersonalEdit.delivery,
      sourceConversation: beforePersonalEdit.sourceConversation,
      operatorSource: beforePersonalEdit.operatorSource,
    });
    await expect(
      turn(
        "alice",
        {
          action: "update",
          jobId: id,
          job: { delivery: { mode: "announce", channel: "telegram", to: "telegram:elsewhere" } },
        },
        otherTopic,
        "alice",
      ),
    ).rejects.toThrow();
    expect(cron.getJob(id)?.delivery).toEqual(beforePersonalEdit.delivery);
    await expect(
      turn(
        "alice",
        {
          action: "update",
          jobId: id,
          job: { payload: { toolsAllow: ["write"] } },
        },
        otherTopic,
        "alice",
      ),
    ).rejects.toThrow();
    expect(cron.getJob(id)?.payload).toEqual(beforePersonalEdit.payload);
    for (const action of ["run", "remove"]) {
      await expect(turn("alice", { action, jobId: id }, otherTopic, "alice")).rejects.toThrow();
    }
    expect(
      (await turn("bob", { action: "list", includeDisabled: true }, otherTopic, "alice")).details,
    ).toMatchObject({ jobs: [], total: 0 });
    expect((await turn("alice", { action: "remove", jobId: id })).details).toMatchObject({
      removed: true,
    });
    expectDenied(await invoke("cron.get", { id }), "cron job not found");
  });
});

it("preserves a channel requester's source and conversation during an admin timing edit", async () => {
  await withCron(async ({ cron, invoke }) => {
    const sessionKey = "agent:main:telegram:group:source:topic:9";
    const sessionId = "channel-source-session";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      { sessionId, updatedAt: 1, visibility: "shared" },
    );
    const source = {
      version: 1 as const,
      kind: "channel" as const,
      agentId: "main",
      sessionKey,
      sourceRunId: "channel-create",
      snapshot: {
        reference: { version: 1 as const, id: "c083c5f9-1134-4412-bdd1-ea7f2c12c167" },
        profileId: "channel-member",
        scopes: ["operator.write"],
      },
    };
    const job = await cron.add(
      {
        ...jobInput,
        sessionTarget: "current",
        sessionKey,
        owner: { agentId: "main", sessionKey, accountId: "default" },
      },
      {
        operatorSource: source,
        sourceConversation: { sessionKey, sessionId },
        scheduledToolPolicy: createAccountCronScheduledToolPolicy({
          ownerSessionKey: sessionKey,
          ownerAccountId: "default",
        }),
      },
    );
    const before = expectDefined(cron.getJob(job.id), "original job");
    const result = await invoke("cron.update", {
      id: job.id,
      patch: { schedule: { kind: "every", everyMs: 7_200_000 } },
    });
    expect(result[0], result[2]?.message).toBe(true);
    const after = expectDefined(cron.getJob(job.id), "updated job");
    expect(after.operatorSource?.source).toEqual(source);
    expect(after.sourceConversation).toEqual(before.sourceConversation);
    expect(after.schedule).toMatchObject({ kind: "every", everyMs: 7_200_000 });
  });
});
