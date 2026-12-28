import { expectDefined } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  createTestAdmittedRunContext,
  createTestOperatorAuthority,
} from "../../agents/admitted-run-context.test-support.js";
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
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { holdNextCronCreatorRead } from "../../cron/creator-channel.test-support.js";
import { resolveCronLegacyPinnedProfileId } from "../../cron/inference-binding.js";
import { cronJobDefinitionFromReadView, cronJobReadView } from "../../cron/job-read-view.js";
import { transferredCronAuthContext } from "../../cron/owner-transfer-account.js";
import { buildCronCommandBody } from "../../cron/run-prompt.js";
import { createAccountCronScheduledToolPolicy } from "../../cron/scheduled-tool-policy.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import type { CronAddOptions } from "../../cron/service/state.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import type { CronJobCreate, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { withTimeout } from "../../infra/fs-safe.js";
import { createPluginRuntimeCapabilityLease } from "../../plugins/capability-lease.js";
import { createPluginServiceCronGetter } from "../../plugins/service-cron.js";
import { recordAgentDatabaseAdmissions } from "../../state/agent-database-admission.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  linkCanonicalOpenClawIdUserProfile,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileRole,
} from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { pruneStaleControlPlaneBuckets } from "../control-plane-rate-limit.js";
import {
  createCronCreatorAuthorityRunScope,
  mintCronCreatorAuthorityGrant,
  revokeCronCreatorAuthorityRunScope,
} from "../cron-creator-authority-grant.js";
import { restoreCronOperatorSource } from "../cron-operator-source.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { cronListShareKey } from "../methods/read-share-keys.js";
import { setOpenClawIdOwnerAccountResolver } from "../openclaw-id/owner-account.js";
import {
  guardBrowserChannel,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "../openclaw-id/tunnel-principal.js";
import { readOperatorRefusalCause, refuseMissingCronPinnedAccount } from "../operator-refusal.js";
import {
  pairedOperator,
  persistDevices,
  recoveryFixture,
} from "../operator-run-recovery.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { buildGatewayCronService } from "../server-cron.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { handleGatewayRequest } from "../server-methods.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { SharedGatewaySessionGenerationState } from "../server-shared-auth-generation.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { dispatchSharedRead } from "../shared-read-responses.js";
import {
  assertCronOwnerRecovery,
  captureHumanCronAccess,
  cronViewerAccess,
} from "./cron-human-owner.js";
import { cronHandlers } from "./cron.js";
import { createCronJob } from "./cron.validation.test-support.js";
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

function createPolicyFixture(storePath: string) {
  const enqueueSystemEvent = vi.fn();
  const commandRunner = vi.fn(async () => ({ status: "ok" as const }));
  const agentRunner = vi.fn(async () => ({ status: "ok" as const }));
  const scheduler = createTestGatewayScheduler();
  const cron = new CronService({
    scheduler,
    storePath,
    cronEnabled: false,
    defaultAgentId: "main",
    log: createNoopLogger(),
    enqueueSystemEvent,
    runIsolatedAgentJob: agentRunner,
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
    signal?: AbortSignal,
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
      signal,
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
    enqueueSystemEvent,
    commandRunner,
    agentRunner,
    invoke,
    tool: (identity: AgentRuntimeIdentity) => {
      gatewayCall.mockImplementation(async (method: string, _options: unknown, params: unknown) => {
        const caller = getGatewayToolCallerIdentity();
        const response = await invoke(method, params as Record<string, unknown>, {
          ...identity,
          ...caller,
        });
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
      });
    },
  };
}

async function withCron(run: (fixture: ReturnType<typeof createPolicyFixture>) => Promise<void>) {
  await withOpenClawTestState({ label: "cron-gateway-policy" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const fixture = createPolicyFixture(state.statePath("cron", "jobs.json"));
    try {
      await fixture.cron.start();
      await run(fixture);
    } finally {
      fixture.cron.stop();
      await fixture.scheduler.stop();
    }
  });
}

describe("Gateway automation policy", () => {
  it("separates personal management, shared attribution, and host execution", async () => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        setRuntimeConfigSnapshot({});
        const shared = await ensureCanonicalGatewayOwnerProfile("Shared");
        const device = createOperatorClient({ profileId: shared.id, scopes: ["operator.write"] });
        device.authenticatedUserId = undefined;
        device.internal = { authenticatedOperator: true };
        const owner = createOperatorClient({ profileName: "owner", scopes: ["operator.write"] });
        const personalId = expectDefined(owner.authenticatedUserProfile, "owner").profileId;
        const { cron, invoke, scheduler, readJobs, commandRunner } = createPolicyFixture(
          state.path("cron", "jobs.json"),
        );
        const enqueue = vi
          .spyOn(cron, "enqueueRun")
          .mockImplementation(async (_id, _mode, options) => {
            options?.commitGuard?.();
            return { ok: true, enqueued: true, runId: "fixture" };
          });
        const add = (id: string, input = jobInput) =>
          cron.add(input, { createdActor: { type: "human", source: "profile", id } });
        const call = (client: GatewayClient, method: string, id: string, extra = {}) =>
          invoke(method, { id, ...extra }, undefined, undefined, client);
        try {
          const job = await add(shared.id);
          const ordinary = await add(personalId);
          const command = await add(personalId, commandJob);
          const before = await readJobs();
          for (const method of ["cron.update", "cron.run", "cron.scratch.set", "cron.remove"]) {
            const extra =
              method === "cron.update"
                ? { patch: { name: "Changed" } }
                : method === "cron.scratch.set"
                  ? { content: "edit" }
                  : {};
            expect((await call(device, method, job.id, extra))[0], method).toBe(false);
          }
          const expectHostRefusal = (response: Parameters<RespondFn>) => {
            expectDenied(response, "Ask an administrator with operator.admin");
            expect(response[2]?.code).toBe("FORBIDDEN");
            expect(readOperatorRefusalCause(response[2]?.message)).toBe(
              "automation-host-command-admin-only",
            );
          };
          expectHostRefusal(await call(owner, "cron.run", command.id));
          for (const patch of [
            { payload: commandJob.payload },
            { schedule: { kind: "on-exit", command: "fixture" } },
            { schedule: { kind: "stream", command: ["fixture"] } },
          ]) {
            expectHostRefusal(await call(owner, "cron.update", ordinary.id, { patch }));
          }
          for (const patch of [
            { enabled: true },
            { payload: { kind: "command", argv: ["changed"] } },
            { payload: jobInput.payload },
          ]) {
            expectHostRefusal(await call(owner, "cron.update", command.id, { patch }));
          }
          expect(enqueue).not.toHaveBeenCalled();
          expect(await readJobs()).toEqual(before);
          expect((await cron.readScratch(job.id)).scratch).toBeUndefined();
          expect((await call(owner, "cron.run", ordinary.id))[0]).toBe(true);
          expect((await invoke("cron.run", { id: command.id }))[0]).toBe(true);
          expect(enqueue).toHaveBeenCalledTimes(2);
          const paused = await call(owner, "cron.update", command.id, {
            patch: { enabled: false, name: "Paused" },
          });
          expect(paused[0], paused[2]?.message).toBe(true);
          expect((await call(owner, "cron.remove", command.id))[0]).toBe(true);
          expect(commandRunner).not.toHaveBeenCalled();
        } finally {
          cron.stop();
          await scheduler.stop();
        }
      },
    );
  });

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

const principal = {
  kind: "owner",
  peerKey: `iroh:${"ae".repeat(32)}`,
  authority: { clawId: "schedule", rootPub: "owner-root", listedSeq: 1 },
} satisfies OpenClawIdTunnelPrincipal;

const profileActor = (id: string) => ({ type: "human", source: "profile", id }) as const;
const profileWriter = (profileName: string) =>
  createOperatorClient({ profileName, scopes: ["operator.write"] });
const ownedBy = (id: string, operatorSource: NonNullable<CronAddOptions["operatorSource"]>) => ({
  createdActor: profileActor(id),
  operatorSource,
});

async function withSharedOwner(
  run: (
    fixture: ReturnType<typeof createPolicyFixture> & {
      stateDir: string;
      admin: GatewayClient;
      tokenAdmin: GatewayClient;
      writer: GatewayClient;
      shared: GatewayClient;
      enqueue: MockInstance<CronService["enqueueRun"]>;
      source: NonNullable<CronAddOptions["operatorSource"]>;
      call: (
        client: GatewayClient,
        method: string,
        params: Record<string, unknown>,
      ) => Promise<Parameters<RespondFn>>;
      rpc: (client: GatewayClient, params: Record<string, unknown>) => Promise<unknown>;
    },
  ) => Promise<void>,
  expectedEnqueues = 0,
  ownerPrincipal: OpenClawIdTunnelPrincipal = principal,
) {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      setRuntimeConfigSnapshot({});
      const owner = await ensureCanonicalGatewayOwnerProfile("Shared");
      const fixture = createPolicyFixture(state.path("cron", "jobs.json"));
      const { context, cron, scheduler } = fixture;
      setOpenClawIdTunnelPrincipalLookup((key) =>
        key === ownerPrincipal.peerKey ? ownerPrincipal : undefined,
      );
      const device = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
      try {
        const { client: admin, snapshot } = await recoveryFixture(state.stateDir, owner.id, {
          context,
          config: { gateway: { openclawId: { enabled: true } } },
          openclawIdPrincipal: ownerPrincipal,
        });
        admin.internal = {
          ...admin.internal,
          authenticatedControlUi: true,
          operatorAccessAuthority: null,
        };
        const writer = {
          ...admin,
          internal: { ...admin.internal, controlUiAdmin: undefined },
          connect: { ...admin.connect, scopes: ["operator.write"] },
        };
        const shared = {
          ...writer,
          internal: {
            authenticatedOperator: true as const,
            authenticatedControlUi: true as const,
            operatorAccessAuthority: null,
          },
        };
        const enqueue = vi
          .spyOn(cron, "enqueueRun")
          .mockRejectedValue(new Error("unexpected enqueue"));
        await run({
          ...fixture,
          stateDir: state.stateDir,
          admin,
          tokenAdmin: {
            ...admin,
            authenticatedUserId: undefined,
            internal: { ...admin.internal, openclawIdPrincipal: undefined },
            authPolicy: captureGatewayAuthPolicy(context.getRuntimeConfig(), {
              role: "operator",
              authMethod: "token",
            }),
          },
          writer,
          shared,
          enqueue,
          source: { version: 1, kind: "gateway", agentId: "main", sourceRunId: "prior", snapshot },
          call: (client, method, params) =>
            fixture.invoke(method, params, undefined, undefined, client),
          rpc: (client, params) =>
            dispatchGatewayRequestInProcess("cron.update", params, {
              client,
              context,
              hasCurrentClientAuthority: device.isCurrent,
            }),
        });
        expect(enqueue).toHaveBeenCalledTimes(expectedEnqueues);
        expect(fixture.commandRunner).not.toHaveBeenCalled();
        expect(fixture.agentRunner).not.toHaveBeenCalled();
      } finally {
        device.release();
        setOpenClawIdTunnelPrincipalLookup(undefined);
        cron.stop();
        await scheduler.stop();
      }
    },
  );
}

it.each([
  ["command", "command", commandJob.delivery],
  ["on-exit", "agentTurn", jobInput.delivery],
  ["stream", "agentTurn", jobInput.delivery],
  ["on-exit", "systemEvent", jobInput.delivery],
  ["stream", "systemEvent", jobInput.delivery],
  ["stream", "systemEvent", undefined],
  ["on-exit", "systemEvent", { mode: "none", failureDestination: {} }],
  [
    "stream",
    "systemEvent",
    {
      mode: "webhook",
      to: "https://example.org/done",
      failureDestination: { mode: "webhook", to: "https://example.org/failed" },
    },
  ],
] as const)(
  "keeps the original device for a passive %s %s rename with delivery %j",
  async (kind, payload, delivery) => {
    await withSharedOwner(async ({ cron, writer, rpc, context, source, readJobs }) => {
      const second = { ...principal, peerKey: `iroh:${"ac".repeat(32)}` };
      const editor = { ...writer, internal: { ...writer.internal, openclawIdPrincipal: second } };
      const lookup = (key: string) => (key === second.peerKey ? second : undefined);
      setOpenClawIdTunnelPrincipalLookup((key) =>
        key === principal.peerKey ? principal : lookup(key),
      );
      const { id } = await cron.add(
        {
          ...(kind === "command" ? commandJob : jobInput),
          delivery,
          ...(payload === "systemEvent"
            ? {
                sessionTarget: "main" as const,
                payload: { kind: payload, text: "Check the report" },
              }
            : {}),
          enabled: true,
          schedule:
            kind === "command"
              ? commandJob.schedule
              : kind === "stream"
                ? { kind, command: ["fixture"] }
                : { kind, command: "fixture" },
        },
        ownedBy("gateway-owner", source),
      );
      const current = () => expectDefined(cron.getJob(id), "scheduled job");
      const admit = () =>
        restoreCronOperatorSource({
          job: current(),
          context,
          executionHost: "gateway",
          deliveryAttemptFence: null,
          sourceGuard: () => {},
        });
      const prompt = (job: CronStoredJob) =>
        buildCronCommandBody({
          job,
          cfg: {},
          message:
            job.payload.kind === "agentTurn"
              ? job.payload.message
              : job.payload.kind === "systemEvent"
                ? job.payload.text.trim()
                : "",
          baseSessionKey: "main",
          formattedTime: "now",
          timeLine: "now",
        }).commandBody;
      const before = current();
      const original = expectDefined(before.operatorSource, "original source");
      expectDefined(await admit(), "original admission").release();
      await rpc(editor, { id, patch: { name: "New name" } });
      const saved = expectDefined((await readJobs()).jobs[0], "renamed job");
      expect(saved.displayName ?? saved.name).toBe("New name");
      expect(saved.operatorSource?.source).toEqual(original.source);
      if (kind === "command") {
        expect(saved.name).toBe("New name");
        expect(saved.operatorSource?.executionRevision).not.toBe(original.executionRevision);
      } else {
        expect(before.delivery).toEqual(delivery);
        expect.soft(saved.delivery).toEqual(before.delivery);
        expect.soft(prompt(saved)).toBe(prompt(before));
        expect.soft(saved.operatorSource?.executionRevision).toBe(original.executionRevision);
        expect.soft(saved.name).toBe(before.name);
        expect(saved.payload).toEqual(before.payload);
        expect(saved.scheduledToolPolicy).toEqual(before.scheduledToolPolicy);
        expect(saved.inferenceBinding).toEqual(before.inferenceBinding);
        if (payload === "systemEvent") {
          expect(saved.systemEventAccount).toBe("session");
        }
        expect(resolveCronJobConfigRevision(saved)).not.toBe(resolveCronJobConfigRevision(before));
        await rpc(editor, { id, patch: { displayName: null } });
        const cleared = expectDefined((await readJobs()).jobs[0], "cleared label");
        expect(cleared.displayName).toBeUndefined();
        expect(prompt(cleared)).toBe(prompt(before));
        expect.soft(cleared.delivery).toEqual(before.delivery);
        expect(cleared.operatorSource).toEqual(original);
      }
      expectDefined(await admit(), "renamed admission").release();
      setOpenClawIdTunnelPrincipalLookup(lookup);
      await expect(admit().then((grant) => grant?.release())).rejects.toThrow();
    });
  },
);

it.each(["agentTurn", "systemEvent"] as const)(
  "distinguishes passive labels from explicit %s watcher definition edits",
  async (kind) => {
    await withSharedOwner(async ({ cron, rpc, writer, admin, source, readJobs }) => {
      const { id, name } = await cron.add(
        {
          ...jobInput,
          displayName: "Old label",
          schedule: { kind: "on-exit", command: "fixture" },
          ...(kind === "systemEvent"
            ? { sessionTarget: "main" as const, payload: { kind, text: "Fixture" } }
            : {}),
        },
        ownedBy("gateway-owner", source),
      );
      const before = await readJobs();
      for (const displayName of ["Different", null]) {
        await expect(rpc(writer, { id, patch: { name: "New name", displayName } })).rejects.toThrow(
          "operator.admin",
        );
      }
      expect(await readJobs()).toEqual(before);
      await rpc(writer, { id, patch: { name: " Label ", displayName: "Label" } });
      expect(cron.getJob(id)).toMatchObject({ name, displayName: "Label" });
      await rpc(writer, { id, patch: { name, displayName: null } });
      expect(cron.getJob(id)?.displayName).toBeUndefined();
      expect(cron.getJob(id)?.operatorSource).toEqual(before.jobs[0]?.operatorSource);
      await rpc(admin, { id, patch: { name: "New name", displayName: "Different" } });
      expect((await readJobs()).jobs[0]).toMatchObject({
        name: "New name",
        displayName: "Different",
      });
    });
  },
);

it("rejects a passive rename racing an administrator's command change", async () => {
  await withSharedOwner(async ({ cron, writer, admin, rpc, source }) => {
    const replacement = { ...principal, peerKey: `iroh:${"ac".repeat(32)}` };
    const editor = { ...admin, internal: { ...admin.internal, openclawIdPrincipal: replacement } };
    setOpenClawIdTunnelPrincipalLookup((key) =>
      key === principal.peerKey ? principal : key === replacement.peerKey ? replacement : undefined,
    );
    const { id } = await cron.add(
      { ...commandJob, enabled: true },
      ownedBy("gateway-owner", source),
    );
    const patch = { payload: { kind: "command", argv: ["different"] } };
    await expect(rpc(writer, { id, patch })).rejects.toThrow("operator.admin");
    const update = cron.updateWithPrecondition.bind(cron);
    vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
      await rpc(editor, { id, patch });
      expect(cron.getJob(id)).toMatchObject(patch);
      await rpc(editor, { id, patch: { payload: commandJob.payload } });
      return update(...args);
    });
    await expect(rpc(writer, { id, patch: { name: "Outdated" } })).rejects.toThrow(
      "loaded version",
    );
    expect(cron.getJob(id)).toMatchObject({
      payload: commandJob.payload,
      name: commandJob.name,
      operatorSource: { source: { snapshot: { openclawIdPrincipal: replacement } } },
    });
  });
});

it.each(["personal", "Shared"] as const)(
  "reports a suspended offer from a %s owner only while it matches",
  async (kind) => {
    await withSharedOwner(async ({ cron, writer, source, invoke, call, context, readJobs }) => {
      const sender = kind === "Shared" ? writer : profileWriter("alex");
      const recipient = profileWriter("sam");
      const ownerProfileId = expectDefined(sender.authenticatedUserProfile, "sender").profileId;
      const pendingOwnerProfileId = expectDefined(
        recipient.authenticatedUserProfile,
        "recipient",
      ).profileId;
      const sessionKey = "agent:main:main";
      const { id } = await cron.add(
        {
          ...jobInput,
          enabled: true,
          owner: { agentId: "main", sessionKey, accountId: "work" },
          payload: { kind: "agentTurn", message: "Read notes", toolsAllow: ["read"] },
        },
        {
          operatorSource: {
            ...source,
            snapshot: { ...source.snapshot, profileId: ownerProfileId },
          },
          createdActor: profileActor(ownerProfileId),
          scheduledToolPolicy: createAccountCronScheduledToolPolicy({
            ownerSessionKey: sessionKey,
            ownerAccountId: "work",
          }),
        },
      );

      for (const patch of [{ ownerProfileId: pendingOwnerProfileId }, { enabled: false }]) {
        expect((await call(sender, "cron.update", { id, patch }))[0]).toBe(true);
      }
      const read = async (client: GatewayClient, blocked: boolean) => {
        const expected = {
          id,
          ownerProfileId,
          pendingOwnerProfileId,
          enabled: false,
          reauthorizationRequired: true,
          canManage: client === sender,
        };
        const get = await call(client, "cron.get", { id });
        const page = await call(client, "cron.list", { includeDisabled: true });
        expect(get[1]).toMatchObject(expected);
        expect(page[1]).toMatchObject({ jobs: [expected] });
        for (const [view, prefix] of [
          [get[1], ""],
          [page[1], "jobs.0."],
        ] as const) {
          expect(view).not.toHaveProperty(prefix + "canAcceptTransfer");
          if (blocked) {
            expect(view).toHaveProperty(prefix + "transferBlockedBySuspension", true);
          } else {
            expect(view).not.toHaveProperty(prefix + "transferBlockedBySuspension");
          }
        }
      };
      await read(sender, false);
      await read(recipient, false);
      await cron.suspendOpenClawIdJobs({ clawId: "schedule", rootPub: "owner-root" }, () => {});
      const before = await readJobs();
      const job = expectDefined(cron.getJob(id), "suspended offer");
      const expectedConfigRevision = resolveCronJobConfigRevision(job);
      for (const client of [sender, recipient]) {
        await read(client, true);
        const patch = {
          ownerProfileId: client === sender ? ownerProfileId : pendingOwnerProfileId,
        };
        expectDenied(
          await call(client, "cron.update", { id, expectedConfigRevision, patch }),
          "Reauthorize",
        );
      }
      const compact = await call(sender, "cron.list", { includeDisabled: true, compact: true });
      expect(compact[1]).toMatchObject({ jobs: [{ id }] });
      expect(compact[1]).not.toHaveProperty("jobs.0.transferBlockedBySuspension");
      const indirect = await invoke("cron.get", { id });
      expect(indirect[1]).toMatchObject({ id });
      expect(indirect[1]).not.toHaveProperty("transferBlockedBySuspension");
      const loaded = vi.spyOn(cron, "getLoadedJobs");
      const lookup = vi.spyOn(cron, "getJob");
      for (const changed of [
        { ...job, ownerProfileId: "other" },
        { ...job, pendingOwnerProfileId: undefined },
        { ...job, name: "New revision" },
      ]) {
        lookup.mockReturnValueOnce(changed);
        const stale = await call(sender, "cron.get", { id });
        expect(stale[1]).toMatchObject({ id });
        expect(stale[1]).not.toHaveProperty("transferBlockedBySuspension");
        loaded.mockReturnValueOnce([changed]);
        const list = await sharedCronList(context, sender, false);
        expect(list).toMatchObject({ jobs: [{ id }] });
        expect(list).not.toHaveProperty("jobs.0.transferBlockedBySuspension");
      }
      expect(cronJobReadView(job)).not.toHaveProperty("transferBlockedBySuspension");
      expect(resolveCronJobConfigRevision(job)).toBe(expectedConfigRevision);
      expect(await readJobs()).toEqual(before);
    });
  },
);

function resetOwnerFixture() {
  const previous = { v: 2 as const, clawId: "schedule", generation: "previous" };
  const current = {
    ...principal,
    authority: { ...previous, generation: "current", grantId: "active" },
  };
  const retired = { ...current, authority: { ...previous, grantId: "retired" } };
  return { previous, current, retired };
}

it("restores paused and enabled main events with their reviewed delivery after reset", async () => {
  const { previous, current, retired } = resetOwnerFixture();
  await withSharedOwner(
    async ({ cron, admin, context, source, readJobs, enqueueSystemEvent }) => {
      const add = (enabled: boolean, delivery?: CronJobCreate["delivery"]) =>
        cron.add(
          {
            ...jobInput,
            enabled,
            delivery,
            sessionTarget: "main",
            payload: { kind: "systemEvent", text: "Check the report" },
          },
          {
            createdActor: profileActor("gateway-owner"),
            operatorSource: {
              ...source,
              snapshot: { ...source.snapshot, openclawIdPrincipal: retired },
            },
          },
        );
      const events = [
        await add(false, jobInput.delivery),
        await add(true, jobInput.delivery),
        await add(false),
        await add(false, { mode: "none", failureDestination: {} }),
        await add(true, {
          mode: "webhook",
          to: "https://example.org/done",
          failureDestination: { mode: "webhook", to: "https://example.org/failed" },
        }),
      ];
      await cron.suspendOpenClawIdJobs(previous, () => {});
      const suspended = (await readJobs()).jobs;
      const jobs = events.map(({ id, enabled }) => {
        const job = expectDefined(
          suspended.find((item) => item.id === id),
          "suspended event",
        );
        expect(job).toMatchObject({
          enabled: false,
          openClawIdSuspension: { wasEnabled: enabled },
        });
        return { id, revision: resolveCronJobConfigRevision(job) };
      });
      const result = await dispatchGatewayRequestInProcess(
        "cron.reauthorize",
        { jobs },
        {
          client: admin,
          context,
          hasCurrentClientAuthority: () => true,
        },
      );
      expect.soft(result).toEqual({
        restored: events.map(({ id, enabled }) => ({ id, enabled })),
        skipped: [],
      });
      cron.stop();
      const reopened = (await readJobs()).jobs;
      for (const event of events) {
        const saved = expectDefined(
          reopened.find((item) => item.id === event.id),
          "stored event",
        );
        expect.soft(saved.enabled).toBe(event.enabled);
        expect.soft(saved.delivery).toEqual(event.delivery);
        expect.soft(saved.openClawIdSuspension).toBeUndefined();
        expect.soft(saved.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(current);
        expect
          .soft(saved.operatorSource?.executionRevision)
          .toBe(event.operatorSource?.executionRevision);
        expect(saved.state.lastRunAtMs).toBeUndefined();
      }
      expect(enqueueSystemEvent).not.toHaveBeenCalled();
    },
    0,
    current,
  );
});

it.each(["removed", "refused"] as const)(
  "keeps inventory and recovery available when another agent is %s",
  async (reason) => {
    const { previous, current, retired } = resetOwnerFixture();
    await withSharedOwner(
      async ({ cron, admin, context, scheduler, source, readJobs }) => {
        const { id } = await cron.add(
          {
            ...jobInput,
            enabled: true,
            sessionTarget: "main",
            payload: { kind: "systemEvent", text: "Check the report" },
          },
          {
            createdActor: profileActor("gateway-owner"),
            operatorSource: {
              ...source,
              snapshot: { ...source.snapshot, openclawIdPrincipal: retired },
            },
          },
        );
        await cron.suspendOpenClawIdJobs(previous, () => {});
        const store = await readJobs();
        const suspended = expectDefined(
          store.jobs.find((job) => job.id === id),
          "suspended job",
        );
        const jobs = [{ id, revision: resolveCronJobConfigRevision(suspended) }];
        cron.stop();

        const cfg: OpenClawConfig = {
          cron: { enabled: false },
          agents: {
            defaults: { systemAgent: { agentId: "main" } },
            entries: { main: {}, ops: {} },
          },
        };
        setRuntimeConfigSnapshot(cfg);
        for (const agentId of ["main", "ops"]) {
          const sessionKey = `agent:${agentId}:fork:report`;
          replaceSessionEntrySync(
            { agentId, sessionKey, storePath: resolveSessionStorePathCore(undefined, { agentId }) },
            {
              sessionId: `report-${agentId}`,
              updatedAt: Date.now(),
              delivery: normalizeSessionDeliveryState({
                context: { channel: "telegram", to: "recipient", accountId: "work" },
              }),
              forkSource: {
                sessionKey: `agent:${agentId}:telegram:group:dev`,
                sessionId: `source-${agentId}`,
                conversationScope: { channel: "telegram", kind: "group", id: "dev" },
              },
            },
          );
          const job: CronStoredJob = {
            ...createCronJob({
              id: agentId,
              enabled: false,
              agentId,
              owner: { agentId, sessionKey, accountId: "work" },
              sessionTarget: `session:${sessionKey}`,
              payload: { kind: "agentTurn", message: "Review", toolsAllow: ["read"] },
            }),
            scheduledToolPolicy: createAccountCronScheduledToolPolicy({
              ownerSessionKey: sessionKey,
              ownerAccountId: "work",
            }),
            toolsAllowProvenance: {
              version: 1,
              source: "authenticated-requester",
              callerOrigin: { kind: "local" },
            },
          };
          store.jobs.push(job);
          if (agentId === "ops") {
            store.jobs.push({
              ...job,
              id: "script",
              sessionTarget: "isolated",
              payload: { kind: "script", script: "return {};", toolsAllow: ["read"] },
            });
          }
        }
        await saveCronStore(context.cronStorePath, store);
        const gateway = buildGatewayCronService({
          cfg,
          deps: {},
          scheduler,
          storePath: context.cronStorePath,
          broadcast: vi.fn(),
        });
        const request = (method: string, params = {}) =>
          dispatchGatewayRequestInProcess(method, params, {
            client: admin,
            context: { ...context, cron: gateway.cron },
            hasCurrentClientAuthority: () => true,
          });
        const page = () =>
          request("cron.list", { includeDisabled: true, includeDeliveryPreviews: false });
        try {
          expect(await request("cron.status")).toMatchObject({
            jobs: 4,
            reauthorizationRequired: 1,
          });
          if (reason === "removed") {
            setRuntimeConfigSnapshot({ ...cfg, agents: { entries: { main: {} } } });
          } else {
            recordAgentDatabaseAdmissions([
              {
                agentId: "ops",
                code: "agent-database-inspection-pending",
                paths: [],
                reason: "Pending inspection",
                repairHint: "Wait for preparation",
              },
            ]);
          }
          expect(await request("cron.status")).toMatchObject({
            jobs: 4,
            reauthorizationRequired: 3,
          });
          expect(await page()).toMatchObject({
            jobs: expect.arrayContaining([
              expect.objectContaining({ id: "main", reauthorizationRequired: false }),
              expect.objectContaining({ id: "ops", reauthorizationRequired: true }),
              expect.objectContaining({ id: "script", reauthorizationRequired: true }),
            ]),
          });
          expect(await request("cron.get", { id: "ops" })).toMatchObject({
            reauthorizationRequired: true,
          });
          expect(await request("cron.listSuspended")).toMatchObject({ jobs });
          expect(await request("cron.reauthorize", { jobs })).toEqual({
            restored: [{ id, enabled: true }],
            skipped: [],
          });
          expect(await request("cron.status")).toMatchObject({ reauthorizationRequired: 2 });
          recordAgentDatabaseAdmissions([]);
          setRuntimeConfigSnapshot(cfg);
          expect(await request("cron.status")).toMatchObject({ reauthorizationRequired: 0 });
          expect((await readJobs()).jobs.find((job) => job.id === id)).toMatchObject({
            enabled: true,
          });
        } finally {
          recordAgentDatabaseAdmissions([]);
          await gateway.cron.stopAndDrain?.();
        }
      },
      0,
      current,
    );
  },
);

it("restores only reviewed scripts with an available creator room after reset", async ({
  signal,
}) => {
  const { previous, current, retired } = resetOwnerFixture();
  await withSharedOwner(
    async ({ cron, admin, context, source, readJobs }) => {
      const add = (sessionKey: string, enabled = true) =>
        cron.add(
          {
            ...jobInput,
            enabled,
            owner: { agentId: "main", sessionKey, accountId: "work" },
            payload: { kind: "script", script: "return {};", toolsAllow: ["read"] },
          },
          {
            createdActor: profileActor("gateway-owner"),
            operatorSource: {
              ...source,
              snapshot: { ...source.snapshot, openclawIdPrincipal: retired },
            },
            scheduledToolPolicy: createAccountCronScheduledToolPolicy({
              ownerSessionKey: sessionKey,
              ownerAccountId: "work",
            }),
          },
        );
      const sessionKey = "agent:main:fork:recorded";
      replaceSessionEntrySync(
        {
          sessionKey,
          agentId: "main",
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        },
        {
          sessionId: "fork-session",
          updatedAt: Date.now(),
          forkSource: {
            sessionKey: "agent:main:telegram:group:dev",
            sessionId: "source-session",
            conversationScope: { channel: "telegram", kind: "group", id: "dev" },
          },
        },
      );
      const ready = await add(sessionKey);
      const missing = await add("agent:main:fork:missing");
      const paused = await add("agent:main:fork:paused", false);
      const changed = await add(sessionKey);
      const racing = await add(sessionKey);
      await cron.suspendOpenClawIdJobs(previous, () => {});
      const before = (await readJobs()).jobs;
      const jobs = before.map((job) => ({
        id: job.id,
        revision: job.id === changed.id ? "stale" : resolveCronJobConfigRevision(job),
      }));
      const held = holdNextCronCreatorRead();
      const restore = dispatchGatewayRequestInProcess(
        "cron.reauthorize",
        { jobs },
        { client: admin, context, hasCurrentClientAuthority: () => true },
      );
      const renamed = structuredClone(before);
      expectDefined(
        renamed.find((job) => job.id === racing.id),
        "reviewed script",
      ).name = "Edited during recovery";
      try {
        await held.waitFor(restore, signal);
        await saveCronStore(context.cronStorePath, { version: 1, jobs: renamed });
        await expect(
          withTimeout(cron.readJob(racing.id), 5_000, { message: "Blocked read during recovery" }),
        ).resolves.toMatchObject({ name: "Edited during recovery" });
      } finally {
        held.release();
        await restore;
      }
      expect(await restore).toEqual({
        restored: [
          { id: ready.id, enabled: true },
          { id: paused.id, enabled: false },
        ],
        skipped: expect.arrayContaining([
          { id: missing.id, reason: "approval-required" },
          { id: changed.id, reason: "changed" },
          { id: racing.id, reason: "changed" },
        ]),
      });
      cron.stop();
      const after = (await readJobs()).jobs;
      for (const { id, enabled, scheduledToolPolicy } of [ready, paused]) {
        const saved = after.find((job) => job.id === id);
        expect(saved).toMatchObject({ enabled, scheduledToolPolicy });
        expect(saved?.openClawIdSuspension).toBeUndefined();
        expect(saved?.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(current);
      }
      for (const { id } of [missing, changed, racing]) {
        expect(after.find((job) => job.id === id)).toEqual(renamed.find((job) => job.id === id));
      }
    },
    0,
    current,
  );
});

it("checks the Shared owner generation and host approval on each reset review item", async () => {
  const { previous, current, retired } = resetOwnerFixture();
  await withSharedOwner(
    async ({ cron, writer, admin, source, call, readJobs, stateDir, context, rpc }) => {
      const alex = profileWriter("alex");
      const profileId = expectDefined(alex.authenticatedUserProfile, "profile").profileId;
      const addPrevious = (id: string, input: CronJobCreate) =>
        cron.add(input, {
          createdActor: profileActor(id),
          operatorSource: {
            ...source,
            snapshot: {
              ...source.snapshot,
              profileId: id,
              openclawIdPrincipal: retired,
            },
          },
        });
      const old = await addPrevious("gateway-owner", jobInput);
      const ordinary = await addPrevious(profileId, jobInput);
      await cron.update(ordinary.id, {}, { offerOwnerProfileId: "gateway-owner" });
      const host = await addPrevious(profileId, commandJob);
      const active = await cron.add(jobInput, ownedBy("gateway-owner", source));
      const initial = await readJobs();
      expect((await call(writer, "cron.get", { id: active.id }))[1]).toMatchObject({
        canManage: true,
      });
      const edit = { id: old.id, patch: { name: "Changed" } };
      expect((await call(writer, "cron.update", edit))[0]).toBe(false);
      expect(await readJobs()).toEqual(initial);
      await cron.suspendOpenClawIdJobs(previous, () => {});
      const before = await readJobs();
      const jobs = before.jobs
        .filter((job) => job.openClawIdSuspension)
        .map((job) => ({ id: job.id, revision: resolveCronJobConfigRevision(job) }));
      expect((await call(admin, "cron.listSuspended", {}))[1]).toMatchObject({
        jobs: [{ id: old.id }],
      });
      expect((await call(writer, "cron.listSuspended", {}))[1]).toEqual({ jobs: [] });
      expectDenied(await call(admin, "cron.update", edit), "Reauthorize");
      const blocked = await expectSharedOfferAccess(context, admin, ordinary.id, false);
      expect((await call(admin, "cron.get", { id: ordinary.id }))[1]).toHaveProperty(
        "transferBlockedBySuspension",
        true,
      );
      expect((await call(admin, "cron.get", { id: old.id }))[1]).not.toHaveProperty(
        "transferBlockedBySuspension",
      );
      await expect(rpc(admin, blocked)).rejects.toThrow("Reauthorize");
      expect(await readJobs()).toEqual(before);
      const { client } = await recoveryFixture(stateDir, profileId, {
        context,
        localOperator: true,
        device: pairedOperator(),
        scopes: ["operator.write"],
      });
      client.internal = { ...client.internal, operatorAccessAuthority: null };
      const revision = expectDefined(
        jobs.find((job) => job.id === host.id),
        "suspended host",
      ).revision;
      expect((await call(client, "cron.listSuspended", {}))[1]).toMatchObject({
        jobs: expect.arrayContaining([expect.objectContaining({ id: host.id, revision })]),
      });
      expect((await call(client, "cron.get", { id: host.id }))[1]).toMatchObject({
        id: host.id,
        configRevision: revision,
        payload: { kind: "command" },
      });
      expect((await call(client, "cron.reauthorize", { jobs }))[1]).toMatchObject({ restored: [] });
      expect(await readJobs()).toEqual(before);
      const result = await dispatchGatewayRequestInProcess(
        "cron.reauthorize",
        { jobs },
        {
          client,
          context,
          hasCurrentClientAuthority: () => true,
        },
      );
      expect(result).toEqual({
        restored: [{ id: ordinary.id, enabled: false }],
        skipped: expect.arrayContaining([
          { id: old.id, reason: "unavailable" },
          { id: host.id, reason: "approval-required" },
        ]),
      });
      const after = await readJobs();
      expect(after.jobs.filter((job) => job.id !== ordinary.id)).toEqual(
        before.jobs.filter((job) => job.id !== ordinary.id),
      );
      const restored = expectDefined(
        after.jobs.find((job) => job.id === ordinary.id),
        "restored",
      );
      expect(restored).not.toHaveProperty("openClawIdSuspension");
      expect(restored.operatorSource?.source.snapshot).toMatchObject({
        profileId,
        scopes: ["operator.write"],
      });
      expect(restored.operatorSource?.source.snapshot.openclawIdPrincipal).toBeUndefined();
      const accept = await expectSharedOfferAccess(context, admin, ordinary.id, true);
      expect((await call(admin, "cron.get", { id: ordinary.id }))[1]).not.toHaveProperty(
        "transferBlockedBySuspension",
      );
      await expect(rpc(admin, blocked)).rejects.toThrow();
      await rpc(admin, accept);
      expect(cron.getJob(ordinary.id)).toMatchObject({
        ownerProfileId: "gateway-owner",
        enabled: false,
      });
    },
    0,
    current,
  );
});

it.each(["stream", "on-exit"] as const)(
  "preserves captured tool restrictions on passive %s edits",
  async (kind) => {
    await withSharedOwner(async ({ cron, call, readJobs }) => {
      const owner = profileWriter("owner");
      const id = expectDefined(owner.authenticatedUserProfile, "owner").profileId;
      const target = { version: 1, host: "gateway", ask: "always" } as const;
      const provenance = {
        version: 1,
        source: "final-executable-surface",
        callerOrigin: { kind: "unknown" },
      } as const;
      const job = await cron.add(
        {
          ...jobInput,
          schedule:
            kind === "stream" ? { kind, command: ["fixture"] } : { kind, command: "fixture" },
          payload: {
            kind: "agentTurn",
            message: "Read notes",
            toolsAllow: kind === "stream" ? ["exec"] : ["*"],
          },
        },
        {
          createdActor: profileActor(id),
          toolsAllowExecTarget: target,
          toolsAllowProvenance: provenance,
        },
      );
      const restrictions = {
        toolsAllowExecTarget: target,
        toolsAllowExecTargetRequirement: { version: 1, target, grantIndex: 0 },
        toolsAllowProvenance: provenance,
      };
      const before = await readJobs();
      expect(before.jobs[0]).toMatchObject(restrictions);
      const update = (patch: CronJobPatch) => call(owner, "cron.update", { id: job.id, patch });
      const replay = await update({ payload: job.payload, description: "Edit" });
      expect(await readJobs()).toEqual(before);
      expectDenied(replay, "operator.admin");
      const passive = await update({ description: "Edit", enabled: false });
      expect(passive[0], passive[2]?.message).toBe(true);
      expect((await readJobs()).jobs[0]).toMatchObject({
        ...restrictions,
        description: "Edit",
        enabled: false,
      });
    });
  },
);

it.each(["on-exit", "stream"] as const)(
  "preserves legacy tools and the pinned account on passive %s saves",
  async (kind) => {
    await withSharedOwner(async ({ context, call, readJobs }) => {
      const owner = profileWriter("owner");
      const job = {
        ...createCronJob({
          ...jobInput,
          ownerProfileId: expectDefined(owner.authenticatedUserProfile, "owner").profileId,
          schedule:
            kind === "stream" ? { kind, command: ["fixture"] } : { kind, command: "fixture" },
          payload: {
            kind: "agentTurn",
            message: "Read notes",
            model: "openai/gpt-5",
            toolsAllow: ["read"],
            toolsAllowIsDefault: true,
          },
        }),
        inferenceBinding: {
          version: 1,
          source: "user",
          provider: "openai",
          profileId: "openai:work",
        },
      };
      await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
      await context.cron.status();
      const read = async () => expectDefined((await readJobs()).jobs[0], "legacy job");
      const before = await read();
      const update = (patch: CronJobPatch) => call(owner, "cron.update", { id: job.id, patch });
      expectDenied(await update({ agentId: "changed", enabled: false }), "operator.admin");
      expect(await read()).toEqual(before);
      for (const echo of [{ agentId: job.agentId }, { payload: job.payload }]) {
        const response = await update({
          ...echo,
          name: "Renamed",
          enabled: false,
          description: "Paused",
        });
        expect(response[0], response[2]?.message).toBe(true);
        const saved = await read();
        expect(saved).toMatchObject({
          name: before.name,
          displayName: "Renamed",
          description: "Paused",
        });
        expect.soft(saved.payload).toEqual(before.payload);
        expect.soft(saved.scheduledToolPolicy).toBeUndefined();
        expect.soft(resolveCronRunToolsAllow(saved)).toEqual(["read"]);
        expect.soft(resolveCronLegacyPinnedProfileId(saved, "openai")).toBe("openai:work");
        expect.soft(saved.operatorSource).toEqual(before.operatorSource);
      }
    });
  },
);

it("distinguishes exhausted host stream activation from a passive edit", async () => {
  await withSharedOwner(async ({ cron, rpc, writer, admin, source, readJobs }) => {
    const id = "gateway-owner";
    const stream = await cron.add(
      {
        ...jobInput,
        enabled: true,
        schedule: { kind: "stream", command: ["fixture"] },
        state: { streamRestartExhausted: true },
      },
      ownedBy(id, source),
    );
    const enable = { id: stream.id, patch: { enabled: true } };
    const before = await readJobs();
    expect(before.jobs[0]?.state.streamRestartExhausted).toBe(true);
    await expect(rpc(writer, enable)).rejects.toThrow("operator.admin");
    expect(await readJobs()).toEqual(before);
    await rpc(writer, { id: stream.id, patch: { name: "Still exhausted" } });
    expect((await readJobs()).jobs[0]).toMatchObject({
      displayName: "Still exhausted",
      state: { streamRestartExhausted: true },
    });
    await rpc(admin, enable);
    const recovered = (await readJobs()).jobs[0];
    expect(recovered?.state.streamRestartExhausted).toBeUndefined();
    expect(recovered?.streamOperatorSource).toBeDefined();
  });
});

it("allows effective on-exit retention defaults without allowing retention changes", async () => {
  await withSharedOwner(async ({ cron, call, readJobs }) => {
    const owner = profileWriter("owner");
    const id = expectDefined(owner.authenticatedUserProfile, "owner").profileId;
    const job = await cron.add(
      { ...jobInput, schedule: { kind: "on-exit", command: "fixture" } },
      { createdActor: profileActor(id) },
    );
    const edit = (deleteAfterRun: boolean) =>
      call(owner, "cron.update", {
        id: job.id,
        patch: { name: "Renamed", deleteAfterRun, schedule: job.schedule, payload: job.payload },
      });
    expect(job.deleteAfterRun).toBeUndefined();
    expectDenied(await edit(true), "operator.admin");
    const renamed = await edit(false);
    expect(renamed[0], renamed[2]?.message).toBe(true);
    expect((await readJobs()).jobs[0]?.displayName).toBe("Renamed");
  });
});

it("uses the admitted Shared owner for direct mutations and verifies each new request", async () => {
  await withSharedOwner(async ({ cron, writer, source, call, enqueue, readJobs }) => {
    const job = await cron.add(jobInput, ownedBy("gateway-owner", source));
    const request = (method: string, params = {}) =>
      call(writer, method, { id: job.id, ...params });
    const read = cron.readJob.bind(cron);
    const reads = vi.spyOn(cron, "readJob");
    enqueue.mockImplementationOnce(async (_id, _mode, options) => {
      options?.commitGuard?.();
      return { ok: true, enqueued: true, runId: "fixture" };
    });
    for (const [method, params] of [
      ["cron.run", {}],
      ["cron.update", { patch: { description: "Saved" } }],
      ["cron.scratch.set", { content: "Note" }],
      ["cron.remove", {}],
    ] as const) {
      setOpenClawIdTunnelPrincipalLookup(() => principal);
      reads.mockImplementationOnce((...args) => {
        setOpenClawIdTunnelPrincipalLookup(undefined);
        return read(...args);
      });
      const admitted = await request(method, params);
      expect(admitted[0], admitted[2]?.message).toBe(true);
      expect((await request(method, params))[0], method).toBe(false);
      if (method === "cron.update") {
        expect((await readJobs()).jobs[0]?.description).toBe("Saved");
      }
      if (method === "cron.scratch.set") {
        expect((await cron.readScratch(job.id)).scratch?.content).toBe("Note");
      }
    }
    expect((await readJobs()).jobs).toEqual([]);
  }, 1);
});

it("stops a Shared enqueue on request cancellation or a changed stored owner", async () => {
  await withSharedOwner(async ({ cron, writer, source, invoke, enqueue, readJobs }) => {
    const job = await cron.add(jobInput, ownedBy("gateway-owner", source));
    const cancellation = new AbortController();
    const other = profileWriter("other");
    const ownerProfileId = expectDefined(other.authenticatedUserProfile, "new owner").profileId;
    let enqueued = 0;
    enqueue.mockImplementation(async (_id, _mode, options) => {
      if (cancellation.signal.aborted) {
        await cron.update(job.id, { ownerProfileId });
      } else {
        cancellation.abort(new TypeError("Request cancelled"));
      }
      options?.commitGuard?.();
      enqueued++;
      return { ok: true, enqueued: true, runId: "fixture" };
    });
    const run = (signal?: AbortSignal) =>
      invoke("cron.run", { id: job.id }, undefined, undefined, writer, signal);
    expectDenied(await run(cancellation.signal), "Request cancelled");
    expectDenied(await run(), "Only the automation's human owner");
    expect(enqueued).toBe(0);
    expect((await readJobs()).jobs[0]?.ownerProfileId).toBe(ownerProfileId);
  }, 2);
});

it("verifies the personal turn's owner device before delegated edits and runs", async () => {
  await withSharedOwner(async ({ cron, source, invoke, readJobs, enqueue }) => {
    const id = "gateway-owner";
    const job = await cron.add(jobInput, ownedBy(id, source));
    let revoke = false;
    let enqueued = 0;
    enqueue.mockImplementation(async (_id, _mode, options) => {
      if (revoke) {
        setOpenClawIdTunnelPrincipalLookup(undefined);
      }
      options?.commitGuard?.();
      enqueued++;
      return { ok: true, enqueued: true, runId: "fixture" };
    });
    const call = async (method: string, device?: OpenClawIdTunnelPrincipal) => {
      const operationalRunInstance =
        createTestAdmittedRunContext("personal-turn").operationalRunInstance;
      const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
      const scope = createCronCreatorAuthorityRunScope(
        operationalRunInstance.runId,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { personalProfileId: id, personalEditsOnly: true },
      );
      const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
      client.internal = {
        ...client.internal,
        operatorRunAuthority: createTestOperatorAuthority({
          scopes: ["operator.write"],
          profileId: id,
          canonicalIdentity: { profileId: id },
          openclawIdPrincipal: device,
        }),
      };
      try {
        return await runWithCronCreatorAuthorityCapability(scope, async () => {
          const identity: AgentRuntimeIdentity = {
            kind: "agentRuntime",
            agentId: "main",
            sessionKey: "agent:main:other",
            operationalRunInstance,
            delegatedAuthority: { kind: "local", ...authority },
            cronCreatorAuthorityGrant: mintCronCreatorAuthorityGrant(
              scope,
              undefined,
              undefined,
              undefined,
              "requester",
            ),
          };
          return await withGatewayToolCallerIdentity(
            { ...identity, approvalAuthority: authority },
            () =>
              invoke(
                method,
                {
                  id: job.id,
                  ...(method === "cron.update" ? { patch: { description: "New" } } : {}),
                },
                identity,
                undefined,
                client,
              ),
          );
        });
      } finally {
        revokeCronCreatorAuthorityRunScope(scope);
        releaseAgentRunDelegatedAuthority(authority);
      }
    };
    const before = await readJobs();
    for (const method of ["cron.run", "cron.update"]) {
      expect((await call(method))[0], method).toBe(false);
    }
    const other = {
      ...principal,
      authority: { clawId: "other", rootPub: "unrelated", listedSeq: 1 },
    };
    setOpenClawIdTunnelPrincipalLookup(() => other);
    expect((await call("cron.run", other))[0]).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await readJobs()).toEqual(before);
    setOpenClawIdTunnelPrincipalLookup(() => principal);
    for (const method of ["cron.update", "cron.run"]) {
      const result = await call(method, principal);
      expect(result[0], result[2]?.message).toBe(true);
    }
    expect(enqueue).toHaveBeenCalledOnce();
    expect((await readJobs()).jobs[0]?.description).toBe("New");
    revoke = true;
    const admitted = await call("cron.run", principal);
    expect(admitted[0], admitted[2]?.message).toBe(true);
    expect((await call("cron.run", principal))[0]).toBe(false);
    expect((await call("cron.update", principal))[0]).toBe(false);
    expect(enqueued).toBe(2);
  }, 2);
});

it("checks OpenClaw ID before offering an active job to Shared owner and permits cancellation when disabled", async () => {
  await withSharedOwner(async ({ cron, context, call, readJobs }) => {
    const alice = profileWriter("alice");
    const id = expectDefined(alice.authenticatedUserProfile, "owner").profileId;
    const job = await cron.add({ ...jobInput, enabled: true }, { createdActor: profileActor(id) });
    const offer = (ownerProfileId: string) =>
      call(alice, "cron.update", { id: job.id, patch: { ownerProfileId } });
    const config = vi.spyOn(context, "getRuntimeConfig");
    const update = cron.updateWithPrecondition.bind(cron);
    const locked = vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce((...args) => {
      config.mockReturnValue({ gateway: { openclawId: { enabled: false } } });
      return update(...args);
    });
    const eligible = await offer("gateway-owner");
    expect(eligible[0], eligible[2]?.message).toBe(true);
    expect((await readJobs()).jobs[0]?.pendingOwnerProfileId).toBe("gateway-owner");
    expectDenied(await offer("gateway-owner"), "wait for the recipient");
    const cancel = await offer(id);
    expect(cancel[0], cancel[2]?.message).toBe(true);
    const saved = (await readJobs()).jobs[0];
    expect(saved?.pendingOwnerProfileId).toBeUndefined();
    expect(saved).toMatchObject({ ownerProfileId: id, enabled: true, state: job.state });
    const before = await readJobs();
    expectDenied(await offer("gateway-owner"), "OpenClaw ID is disabled");
    config.mockReturnValue({});
    expectDenied(await offer("gateway-owner"), "OpenClaw ID is disabled");
    expect(locked).toHaveBeenCalledTimes(2);
    expect(await readJobs()).toEqual(before);
    const alex = profileWriter("alex");
    const recipient = expectDefined(alex.authenticatedUserProfile, "recipient").profileId;
    const personal = await offer(recipient);
    expect(personal[0], personal[2]?.message).toBe(true);
    expect((await readJobs()).jobs[0]?.pendingOwnerProfileId).toBe(recipient);
  });
});

it("checks paused Shared destinations at read and commit without requiring the sender to take ownership", async () => {
  await withSharedOwner(async ({ cron, context, call, readJobs, source }) => {
    const alice = profileWriter("alice");
    const id = expectDefined(alice.authenticatedUserProfile, "owner").profileId;
    const job = await cron.add(jobInput, ownedBy(id, source));
    const transfer = () =>
      call(alice, "cron.update", {
        id: job.id,
        patch: { ownerProfileId: "gateway-owner" },
      });
    const before = await readJobs();
    const converted = await call(alice, "cron.update", {
      id: job.id,
      patch: {
        ownerProfileId: "gateway-owner",
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Fixture" },
      },
    });
    expectDenied(converted, "available personal profile");
    const update = cron.updateWithPrecondition.bind(cron);
    const locked = vi.spyOn(cron, "updateWithPrecondition");
    const config = vi.spyOn(context, "getRuntimeConfig").mockReturnValue({});
    expectDenied(await transfer(), "OpenClaw ID is disabled");
    expect(locked).not.toHaveBeenCalled();
    expect(await readJobs()).toEqual(before);
    config.mockRestore();
    const accountId = "linked-owner";
    await linkCanonicalOpenClawIdUserProfile({
      profileId: id,
      accountId,
      email: "alice@example.test",
    });
    locked.mockImplementationOnce((...args) => {
      setOpenClawIdOwnerAccountResolver(() => accountId);
      return update(...args);
    });
    try {
      expectDenied(await transfer(), "linked profile");
      expectDenied(await transfer(), "linked profile");
      expect(locked).toHaveBeenCalledOnce();
      expect(await readJobs()).toEqual(before);
    } finally {
      setOpenClawIdOwnerAccountResolver(undefined);
    }
    locked.mockImplementationOnce((...args) => {
      vi.spyOn(context, "getRuntimeConfig").mockReturnValue({});
      return update(...args);
    });
    const result = await transfer();
    expect(result[0], result[2]?.message).toBe(true);
    const saved = expectDefined((await readJobs()).jobs[0], "transferred");
    expect(saved).toMatchObject({
      id: job.id,
      ownerProfileId: "gateway-owner",
      enabled: false,
      ownerTransferPending: true,
      schedule: job.schedule,
    });
    expect(saved.operatorSource).toBeUndefined();
    expect(saved.pendingOwnerProfileId).toBeUndefined();
    expect(saved.state.nextRunAtMs).toBeUndefined();
  });
});

it("directs paused system event assignments to an available personal profile", async () => {
  await withSharedOwner(async ({ admin, tokenAdmin, cron, call, rpc, readJobs }) => {
    const alice = profileWriter("alice");
    const job = await cron.add(
      {
        ...jobInput,
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Fixture" },
        delivery: undefined,
      },
      {
        createdActor: profileActor(
          expectDefined(alice.authenticatedUserProfile, "owner").profileId,
        ),
      },
    );
    const request = { id: job.id, expectedConfigRevision: resolveCronJobConfigRevision(job) };
    const full = { name: job.name, enabled: false, payload: job.payload };
    const before = await readJobs();
    expectDenied(
      await call(alice, "cron.update", { id: job.id, patch: { ownerProfileId: "gateway-owner" } }),
      "available personal profile",
    );
    for (const client of [alice, tokenAdmin, admin]) {
      for (const fields of [full, {}]) {
        const params = { ...request, patch: { ...fields, ownerProfileId: "gateway-owner" } };
        const reply = await call(client, "cron.update", params);
        expectDenied(reply, "available personal profile");
        expect(reply[2]?.code).toBe("INVALID_REQUEST");
      }
    }
    expect(await readJobs()).toEqual(before);
    const alex = profileWriter("alex");
    const ownerProfileId = expectDefined(alex.authenticatedUserProfile, "recipient").profileId;
    await rpc(admin, { ...request, patch: { ...full, ownerProfileId } });
    expect((await readJobs()).jobs[0]).toMatchObject({
      ownerProfileId,
      enabled: false,
      payload: job.payload,
    });
  });
});

it("directs a Shared owner offer to the linked profile before creating a pending handoff", async () => {
  await withSharedOwner(async ({ cron, call, readJobs }) => {
    const alice = profileWriter("alice");
    const alex = createOperatorClient({ profileName: "alex", scopes: ["operator.admin"] });
    const profileId = expectDefined(alex.authenticatedUserProfile, "recipient").profileId;
    const accountId = "test-account";
    await linkCanonicalOpenClawIdUserProfile({ profileId, accountId, email: "alex@example.test" });
    const job = await cron.add(
      { ...jobInput, enabled: true },
      {
        createdActor: profileActor(
          expectDefined(alice.authenticatedUserProfile, "owner").profileId,
        ),
      },
    );
    const offer = (ownerProfileId: string) =>
      call(alice, "cron.update", { id: job.id, patch: { ownerProfileId } });
    const before = await readJobs();
    const update = cron.updateWithPrecondition.bind(cron);
    const locked = vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce((...args) => {
      setOpenClawIdOwnerAccountResolver(() => accountId);
      return update(...args);
    });
    try {
      expectDenied(await offer("gateway-owner"), "linked profile");
      expectDenied(await offer("gateway-owner"), "linked profile");
      expect(locked).toHaveBeenCalledOnce();
      expect(await readJobs()).toEqual(before);
      const personal = await offer(profileId);
      expect(personal[0], personal[2]?.message).toBe(true);
      expect((await readJobs()).jobs[0]?.pendingOwnerProfileId).toBe(profileId);
    } finally {
      setOpenClawIdOwnerAccountResolver(undefined);
    }
  });
});

async function sharedCronList(
  context: ReturnType<typeof createPolicyFixture>["context"],
  client: GatewayClient,
  previews: boolean,
) {
  const respond = vi.fn<RespondFn>();
  const params = { includeDisabled: true, includeDeliveryPreviews: previews };
  await dispatchSharedRead(
    expectDefined(cronHandlers["cron.list"], "list"),
    {
      req: { type: "req", method: "cron.list", id: "read" },
      params,
      client,
      context,
      respond,
      isWebchatConnect: () => false,
    },
    { shareKey: cronListShareKey, shareMaxAgeMs: 5000, shareInvalidationEvents: ["cron"] },
    () => {},
  );
  return respond.mock.calls[0]?.[1];
}

async function expectSharedOfferAccess(
  context: ReturnType<typeof createPolicyFixture>["context"],
  client: GatewayClient,
  id: string,
  canAcceptTransfer: boolean,
) {
  const job = expectDefined(context.cron.getJob(id), "pending offer");
  const configRevision = resolveCronJobConfigRevision(job);
  const expected = {
    id,
    configRevision,
    pendingOwnerProfileId: "gateway-owner",
    canAcceptTransfer,
  };
  const page = await sharedCronList(context, client, false);
  expect(page).toMatchObject({ jobs: expect.arrayContaining([expect.objectContaining(expected)]) });
  const read = await dispatchGatewayRequestInProcess(
    "cron.get",
    { id },
    {
      client,
      context,
      hasCurrentClientAuthority: () => true,
    },
  );
  expect(read).toMatchObject(expected);
  return { id, expectedConfigRevision: configRevision, patch: { ownerProfileId: "gateway-owner" } };
}

it("offers an ownerless automation to the verified Shared recipient", async () => {
  await withSharedOwner(async ({ cron, admin, tokenAdmin, rpc, context }) => {
    const job = await cron.add({ ...jobInput, enabled: true });
    expect(job.ownerProfileId).toBeUndefined();
    await rpc(admin, {
      id: job.id,
      expectedConfigRevision: resolveCronJobConfigRevision(job),
      patch: { ownerProfileId: "gateway-owner", name: job.name, payload: job.payload },
    });
    expect(cron.getJob(job.id)?.ownerProfileId).toBeUndefined();
    const accept = await expectSharedOfferAccess(context, admin, job.id, true);
    await expectSharedOfferAccess(context, tokenAdmin, job.id, false);
    await expect(rpc(tokenAdmin, accept)).rejects.toThrow(
      "Ask that administrator to open this automation and accept the transfer.",
    );
    await rpc(admin, accept);
    const saved = cron.getJob(job.id);
    expect(saved?.pendingOwnerProfileId).toBeUndefined();
    expect(saved).toMatchObject({
      ownerProfileId: "gateway-owner",
      enabled: true,
      state: job.state,
    });
    expect(saved?.operatorSource?.source.snapshot.profileId).toBe("gateway-owner");
  });
});

it("projects a pending Shared offer for the current browser after each cached read", async () => {
  const browser: OpenClawIdTunnelPrincipal = {
    ...principal,
    authority: { v: 2, clawId: "schedule", generation: "current", grantId: "active" },
  };
  let connected = true;
  guardBrowserChannel(browser, () => connected);
  await withSharedOwner(
    async ({ admin, tokenAdmin, writer, cron, context, invoke, call, readJobs }) => {
      setOpenClawIdTunnelPrincipalLookup(() => undefined);
      const sender = profileWriter("alex");
      const job = createCronJob({
        ...jobInput,
        enabled: true,
        ownerProfileId: expectDefined(sender.authenticatedUserProfile, "sender").profileId,
        pendingOwnerProfileId: "gateway-owner",
        state: { nextRunAtMs: 1893452400000 },
      });
      await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
      await cron.status();
      const before = await readJobs();
      const current = expectDefined(cron.getJob(job.id), "offer");
      const configRevision = resolveCronJobConfigRevision(current);
      const list = vi.spyOn(cron, "listPage");
      const read = async (client: GatewayClient, canAcceptTransfer: boolean) => {
        const expected = { id: job.id, configRevision, canAcceptTransfer };
        const page = await sharedCronList(context, client, false);
        expect(page).toMatchObject({ jobs: [expected] });
        const get = await call(client, "cron.get", { id: job.id });
        expect(get[1]).toMatchObject(expected);
        if (client === tokenAdmin || client === admin) {
          expect(get[1]).toMatchObject({ canManage: true });
        }
      };
      await read(admin, true);
      await read(
        {
          ...admin,
          connId: "other-browser",
          internal: { ...admin.internal, openclawIdPrincipal: undefined },
        },
        false,
      );
      connected = false;
      await read(admin, false);
      expect(list).toHaveBeenCalledOnce();
      connected = true;
      const loaded = vi.spyOn(cron, "getLoadedJobs");
      const lookup = vi.spyOn(cron, "getJob");
      for (const changed of [
        { ...current, ownerProfileId: "another" },
        { ...current, pendingOwnerProfileId: undefined },
        { ...current, name: "New revision" },
      ]) {
        loaded.mockReturnValueOnce([changed]);
        expect(await sharedCronList(context, admin, false)).toMatchObject({
          jobs: [{ canAcceptTransfer: false }],
        });
        lookup.mockReturnValueOnce(changed);
        const stale = await call(admin, "cron.get", { id: job.id });
        expect(stale[1]).toMatchObject({ canAcceptTransfer: false });
      }
      await read(admin, true);
      expect(list).toHaveBeenCalledOnce();
      await read(tokenAdmin, false);
      await read(writer, false);
      const indirect = await invoke("cron.get", { id: job.id });
      expect(indirect[1]).toMatchObject({ id: job.id });
      expect(indirect[1]).not.toHaveProperty("canAcceptTransfer");
      const compact = await call(admin, "cron.list", { compact: true });
      expect(compact[1]).toMatchObject({ jobs: [{ id: job.id }] });
      expect(compact[1]).not.toHaveProperty("jobs.0.canAcceptTransfer");
      const definition = cronJobDefinitionFromReadView({
        ...cronJobReadView(current),
        canManage: true,
        canAcceptTransfer: true,
        transferBlockedBySuspension: true,
      });
      expect(definition).not.toHaveProperty("transferBlockedBySuspension");
      expect(definition).not.toHaveProperty("canAcceptTransfer");
      expect(resolveCronJobConfigRevision(current)).toBe(configRevision);
      expect(current).not.toHaveProperty("canAcceptTransfer");
      expect(await readJobs()).toEqual(before);
    },
    0,
    browser,
  );
});

it("projects management for each viewer after sharing the full automation list", async () => {
  await withSharedOwner(async ({ writer, shared, source, cron, context, call, readJobs }) => {
    const job = await cron.add(jobInput, ownedBy("gateway-owner", source));
    const list = vi.spyOn(cron, "listPage");
    for (const previews of [true, false]) {
      const clients = previews ? [writer, shared] : [shared, writer];
      for (const client of clients) {
        const expected = { id: job.id, canManage: client === writer };
        const page = await sharedCronList(context, client, previews);
        expect(page).toMatchObject({ jobs: [expected] });
        expect(page).not.toHaveProperty("jobs.0.operatorSource");
        expect(page).not.toHaveProperty("jobs.0.canAcceptTransfer");
        const get = await call(client, "cron.get", { id: job.id });
        expect(get[1]).toMatchObject(expected);
        expect(get[1]).not.toHaveProperty("canAcceptTransfer");
      }
    }
    expect(list).toHaveBeenCalledTimes(2);
    const compact = await call(writer, "cron.list", { compact: true, includeDisabled: true });
    expect(compact[1]).toMatchObject({ jobs: [{ id: job.id }] });
    expect(compact[1]).not.toHaveProperty("jobs.0.canManage");
    const edit = (client: GatewayClient) =>
      call(client, "cron.update", { id: job.id, patch: { description: "Edited" } });
    expect((await edit(shared))[0]).toBe(false);
    const before = await readJobs();
    for (const authority of [
      undefined,
      { clawId: "schedule", rootPub: "other", listedSeq: 1 },
      { v: 2, clawId: "schedule", generation: "current", grantId: "active" },
    ] as const) {
      const device = { ...principal, authority };
      setOpenClawIdTunnelPrincipalLookup((key) => (key === device.peerKey ? device : undefined));
      const client = { ...writer, internal: { ...writer.internal, openclawIdPrincipal: device } };
      expect((await edit(client))[0]).toBe(false);
    }
    expect(await readJobs()).toEqual(before);
    const replacement = { ...principal, peerKey: `iroh:${"ac".repeat(32)}` };
    const replacementClient = {
      ...writer,
      internal: { ...writer.internal, openclawIdPrincipal: replacement },
    };
    setOpenClawIdTunnelPrincipalLookup((key) =>
      key === replacement.peerKey ? replacement : undefined,
    );
    expect((await edit(writer))[0]).toBe(false);
    const accepted = await edit(replacementClient);
    expect(accepted[0], accepted[2]?.message).toBe(true);
    expect((await readJobs()).jobs[0]).not.toHaveProperty("canManage");
  });
});

it("keeps account failures distinct from permission refusals on update and run", async () => {
  await withSharedOwner(async ({ cron, admin, rpc, call, enqueue, source }) => {
    const { id } = await cron.add(jobInput, ownedBy("gateway-owner", source));
    const failure = refuseMissingCronPinnedAccount(new Error("missing account"));
    vi.spyOn(cron, "updateWithPrecondition").mockRejectedValueOnce(failure);
    enqueue.mockRejectedValueOnce(failure);
    await expect(rpc(admin, { id, patch: { name: "Renamed" } })).rejects.toBe(failure);
    await expect(call(admin, "cron.run", { id })).rejects.toBe(failure);
  }, 1);
});

it("preserves the stored account and schedule until a Shared owner offer is accepted", async () => {
  await withSharedOwner(async ({ context, admin, rpc, call, readJobs }) => {
    const alice = profileWriter("alex");
    const ownerProfileId = expectDefined(alice.authenticatedUserProfile, "owner").profileId;
    const job = {
      ...createCronJob({
        ...jobInput,
        enabled: true,
        ownerProfileId,
        payload: { kind: "agentTurn", message: "Fixture", model: "openai/gpt-5", toolsAllow: [] },
        state: { nextRunAtMs: 1_893_452_400_000 },
      }),
      inferenceBinding: {
        version: 1,
        source: "user",
        provider: "openai",
        profileId: "openai:work",
      },
    };
    await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
    const read = async () => expectDefined((await readJobs()).jobs[0], "stored job");
    const original = await read();
    const request = { id: job.id, expectedConfigRevision: resolveCronJobConfigRevision(original) };
    const destination = { ownerProfileId: "gateway-owner" };
    const offer = (patch: CronJobPatch) =>
      call(alice, "cron.update", { ...request, patch: { ...destination, ...patch } });
    expect(resolveCronLegacyPinnedProfileId(original, "openai")).toBe("openai:work");
    for (const change of [
      { schedule: { kind: "every", everyMs: 60_000 } },
      { state: { nextRunAtMs: 1_893_456_000_000 } },
      { payload: { kind: "agentTurn", message: "Changed" } },
    ] satisfies CronJobPatch[]) {
      expectDenied(await offer(change), "Save execution changes separately");
      expect(await read()).toEqual(original);
    }
    const response = await offer({
      agentId: job.agentId,
      schedule: job.schedule,
      payload: { kind: "agentTurn", message: "Fixture", model: "openai/gpt-5" },
    });
    expect(response[0], response[2]?.message).toBe(true);
    const pending = await read();
    expect(resolveCronLegacyPinnedProfileId(pending, "openai")).toBe("openai:work");
    expect(resolveCronJobConfigRevision(pending)).toBe(request.expectedConfigRevision);
    expect(pending).toMatchObject({
      ownerProfileId,
      pendingOwnerProfileId: "gateway-owner",
      state: original.state,
    });
    await rpc(admin, { ...request, patch: destination });
    const accepted = await read();
    expect(accepted).toMatchObject({ ...destination, enabled: true, state: original.state });
    expect(accepted.inferenceBinding).toBeUndefined();
  });
});

it.each([
  [jobInput.schedule, jobInput.delivery],
  [{ kind: "cron", expr: "0 * * * *", tz: "UTC" }, jobInput.delivery],
  [jobInput.schedule, undefined],
  [{ kind: "at", at: "2099-01-01T00:00:00.000Z" }, jobInput.delivery],
] as const)(
  "preserves main system event settings through a Shared offer with %j and %j",
  async (schedule, delivery) => {
    await withSharedOwner(async ({ admin, source, cron, rpc, readJobs }) => {
      const owner = profileWriter("alex");
      const ownerId = expectDefined(owner.authenticatedUserProfile, "owner").profileId;
      const job = await cron.add(
        {
          ...jobInput,
          enabled: true,
          schedule,
          delivery,
          failureAlert: false,
          sessionTarget: "main",
          payload: { kind: "systemEvent", text: "Check the report" },
        },
        ownedBy(ownerId, source),
      );
      const id = job.id;
      const destination = { ownerProfileId: "gateway-owner" };
      const read = async () => {
        const current = expectDefined((await readJobs()).jobs[0], "stored event");
        expect(current).toMatchObject({
          id,
          enabled: true,
          schedule: job.schedule,
          payload: job.payload,
          sessionTarget: "main",
          name: job.name,
        });
        expect(current.deleteAfterRun).toBe(job.deleteAfterRun);
        expect(current.delivery).toEqual(delivery);
        expect(current.state.nextRunAtMs).toBe(job.state.nextRunAtMs);
        expect(current.state.lastRunAtMs).toBeUndefined();
        return current;
      };
      expect(job.state.nextRunAtMs).toBeDefined();
      const expectedConfigRevision = resolveCronJobConfigRevision(job);
      if (schedule.kind === "every" && delivery) {
        await expect(
          rpc(owner, {
            id,
            expectedConfigRevision,
            patch: {
              ...destination,
              delivery: { mode: "webhook", to: "https://example.org/changed" },
            },
          }),
        ).rejects.toThrow("Save execution changes separately");
        expect((await read()).pendingOwnerProfileId).toBeUndefined();
      }
      await rpc(owner, {
        id,
        expectedConfigRevision,
        patch:
          schedule.kind === "every" && delivery
            ? { ...destination, name: job.name, description: "", failureAlert: job.failureAlert }
            : destination,
      });
      const offered = await read();
      expect(offered.ownerProfileId).toBe(ownerId);
      expect(offered.pendingOwnerProfileId).toBe(destination.ownerProfileId);
      expect(offered.operatorSource).toEqual(job.operatorSource);
      expect(offered.systemEventAccount).toBe("session");
      expect(offered.failureAlert).toBe(false);
      await rpc(admin, {
        id,
        expectedConfigRevision: resolveCronJobConfigRevision(offered),
        patch: destination,
      });
      const accepted = await read();
      expect(accepted.ownerProfileId).toBe(destination.ownerProfileId);
      expect(accepted.pendingOwnerProfileId).toBeUndefined();
      expect(accepted.systemEventAccount).toBeUndefined();
      expect(accepted.operatorSource?.source).not.toEqual(source);
      expect(accepted.operatorSource?.source.snapshot).toMatchObject({
        profileId: destination.ownerProfileId,
        openclawIdPrincipal: principal,
      });
    });
  },
);

it.each(["enabled", "admin", "paused", "save"] as const)(
  "requires deliberate Shared owner transfer with a fresh source (%s)",
  async (mode) => {
    await withSharedOwner(
      async ({ admin, writer, tokenAdmin, source, cron, rpc, readJobs, call }) => {
        const alice = profileWriter("alex");
        const aliceId = expectDefined(alice.authenticatedUserProfile, "owner").profileId;
        const job = await cron.add(
          { ...jobInput, enabled: mode !== "save" },
          {
            createdActor: profileActor(aliceId),
            ...(mode === "enabled" || mode === "admin" ? { operatorSource: source } : {}),
          },
        );
        const { id } = job;
        const edit = async (patch: CronJobPatch) => {
          const response = await call(alice, "cron.update", { id, patch });
          expect(response[0], response[2]?.message).toBe(true);
        };
        const destination = { ownerProfileId: "gateway-owner" };
        const saved = () => expectDefined(cron.getJob(id), "saved");
        if (mode !== "save") {
          if (mode === "admin") {
            await rpc(admin, {
              id,
              expectedConfigRevision: resolveCronJobConfigRevision(job),
              patch: {
                ...destination,
                payload: job.payload,
                name: job.name,
                enabled: true,
              },
            });
          } else {
            await edit(destination);
          }
          expect(saved()).toMatchObject({
            ownerProfileId: aliceId,
            pendingOwnerProfileId: "gateway-owner",
            enabled: true,
          });
          expect(saved().operatorSource).toEqual(job.operatorSource);
          expect(saved().state.nextRunAtMs).toBe(job.state.nextRunAtMs);
          if (mode === "paused") {
            await edit({ enabled: false });
          }
        }
        const revision = resolveCronJobConfigRevision(saved());
        const request = { id, expectedConfigRevision: revision, patch: destination };
        const full = {
          ...request,
          patch: { ...destination, name: job.name, payload: job.payload, enabled: true },
        };
        await expect(rpc(writer, request)).rejects.toThrow();
        if (mode === "save") {
          const before = await readJobs();
          await expect(rpc(tokenAdmin, request)).rejects.toThrow("save its full settings");
          const denied = await call(tokenAdmin, "cron.update", full);
          expectDenied(denied, "OpenClaw ID owner");
          expect(denied[2]?.message).toContain("Select an available personal profile");
          expect(denied[2]?.code).toBe("FORBIDDEN");
          expect(readOperatorRefusalCause(denied[2]?.message)).toBe(
            "automation-shared-owner-required",
          );
          await expect(rpc(admin, request)).rejects.toThrow("save its full settings");
          const update = cron.updateWithPrecondition.bind(cron);
          vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce((...args) => {
            setOpenClawIdTunnelPrincipalLookup(undefined);
            return update(...args);
          });
          expect(await readJobs()).toEqual(before);
          await expect(rpc(admin, full)).resolves.toMatchObject({ enabled: false, ...destination });
        } else {
          const before = await readJobs();
          const denied = await call(tokenAdmin, "cron.update", request);
          expectDenied(denied, "OpenClaw ID owner");
          expect(denied[2]?.message).toContain(
            "Ask that administrator to open this automation and accept the transfer.",
          );
          expect(denied[2]?.code).toBe("FORBIDDEN");
          expect(readOperatorRefusalCause(denied[2]?.message)).toBe(
            "automation-shared-acceptance-required",
          );
          await expect(
            rpc(tokenAdmin, { ...request, expectedConfigRevision: "changed" }),
          ).rejects.toMatchObject({
            gatewayCode: "INVALID_REQUEST",
            details: { code: "CRON_JOB_CHANGED" },
          });
          expect(await readJobs()).toEqual(before);
          await expect(
            rpc(admin, { ...request, expectedConfigRevision: "changed" }),
          ).rejects.toThrow();
          await expect(rpc(admin, full)).rejects.toThrow();
          expect(saved().ownerProfileId).toBe(aliceId);
          if (mode === "admin") {
            await edit({ ownerProfileId: aliceId });
            await expect(rpc(admin, request)).rejects.toThrow("start a new transfer offer");
            await expect(rpc(tokenAdmin, request)).rejects.toThrow("start a new transfer offer");
            expect(saved().pendingOwnerProfileId).toBeUndefined();
            await rpc(admin, full);
            const update = cron.updateWithPrecondition.bind(cron);
            vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
              setOpenClawIdTunnelPrincipalLookup(undefined);
              return update(...args);
            });
          }
          if (mode === "paused") {
            expectDenied(await call(alice, "cron.update", full), "wait for the recipient");
            const renewOffer = async () => {
              await edit({ enabled: true });
              await edit(destination);
              await edit({ enabled: false });
              expect(resolveCronJobConfigRevision(saved())).toBe(revision);
            };
            await edit({ ownerProfileId: aliceId });
            await expect(rpc(admin, request)).rejects.toThrow("save its full settings");
            await expect(rpc(tokenAdmin, request)).rejects.toThrow("save its full settings");
            await renewOffer();
            const update = cron.updateWithPrecondition.bind(cron);
            vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
              await edit({ ownerProfileId: aliceId });
              return update(...args);
            });
            await expect(rpc(admin, request)).rejects.toThrow();
            expect(saved().ownerProfileId).toBe(aliceId);
            await renewOffer();
          }
          await expect(rpc(admin, request)).resolves.toMatchObject(destination);
        }
        const persisted = expectDefined((await readJobs()).jobs[0], "persisted");
        expect(persisted).toMatchObject({
          id,
          ...destination,
          enabled: mode === "enabled" || mode === "admin",
          operatorSource: {
            source: { snapshot: { profileId: "gateway-owner", openclawIdPrincipal: principal } },
          },
        });
        expect(persisted.pendingOwnerProfileId).toBeUndefined();
        expect(persisted.ownerTransferPending).toBeUndefined();
        expect(persisted.operatorSource?.source).not.toEqual(source);
        expect(persisted.state.nextRunAtMs).toBe(
          mode === "enabled" || mode === "admin" ? job.state.nextRunAtMs : undefined,
        );
      },
    );
  },
);

it("rechecks the requester's sandbox requirement at a scheduled host start", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const config = rolePolicyConfig();
      const profileId = expectDefined(
        roleClient("view", "schedule-owner").authenticatedUserProfile,
        "requester",
      ).profileId;
      expectDefined(config.gateway?.roles?.definitions?.write, "restricted").sandbox = "required";
      setRuntimeConfigSnapshot(config);
      const { context, cron, scheduler, commandRunner } = createPolicyFixture(
        state.path("cron", "jobs.json"),
      );
      try {
        const { snapshot } = await recoveryFixture(state.stateDir, profileId, {
          config,
          context,
          scopes: ["operator.read", "operator.write"],
        });
        const saved = await cron.add(
          { ...commandJob, enabled: true },
          {
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "creation",
              snapshot,
            },
          },
        );
        const job = expectDefined(cron.getJob(saved.id), "scheduled command");
        const admit = () =>
          restoreCronOperatorSource({
            job,
            context,
            executionHost: "gateway",
            deliveryAttemptFence: null,
            sourceGuard: () => {},
          });
        expectDefined(await admit(), "original admission").release();
        await setCanonicalUserProfileRole(profileId, "write");
        await expect(admit()).rejects.toThrow(/sandbox/);
        expect(commandRunner).not.toHaveBeenCalled();
      } finally {
        cron.stop();
        await scheduler.stop();
      }
    },
  );
});

it("renews a chat-made automation turned on directly by the same person after the Gateway secret changes", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const config: OpenClawConfig = {
        gateway: { auth: { mode: "token", token: "fixture-new-token" } },
      };
      setRuntimeConfigSnapshot(config);
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const profile = (name: string) =>
        expectDefined(roleClient("view", name).authenticatedUserProfile, name).profileId;
      const ownerId = profile("chat-owner");
      const { context, cron, scheduler } = createPolicyFixture(state.path("cron", "jobs.json"));
      const setSecret = (current: string) => {
        context.sharedGatewaySessionGenerationState = new SharedGatewaySessionGenerationState({
          current,
          required: null,
        });
      };
      setSecret("old-generation");
      const signIn = (
        profileId: string,
        overrides: Partial<Parameters<typeof recoveryFixture>[2]>,
      ) => recoveryFixture(state.stateDir, profileId, { config, context, ...overrides });
      type SignIn = Awaited<ReturnType<typeof signIn>>;
      try {
        const sessionKey = "agent:main:recovery-authority";
        const createInChat = (original: SignIn) =>
          cron.add(
            {
              ...jobInput,
              enabled: true,
              owner: { sessionKey, agentId: "main", accountId: "default" },
            },
            {
              createdActor: profileActor(ownerId),
              sourceConversation: {
                sessionKey,
                sessionId: original.target.sessionId,
                lifecycleRevision: original.entry.lifecycleRevision,
              },
              scheduledToolPolicy: createAccountCronScheduledToolPolicy({
                ownerSessionKey: sessionKey,
                ownerAccountId: "default",
              }),
              operatorSource: {
                version: 1,
                agentId: "main",
                sessionKey,
                sourceRunId: "creation",
                snapshot: original.snapshot,
              },
            },
          );
        const removedDevice = await createInChat(
          await signIn(ownerId, { device: pairedOperator() }),
        );
        const removedDeviceAndSecret = await createInChat(
          await signIn(ownerId, { device: pairedOperator(), sharedGeneration: "old-generation" }),
        );
        const saved = await createInChat(
          await signIn(ownerId, {
            sharedGeneration: "old-generation",
            scopes: ["operator.write"],
            sourceIngress: "internal",
          }),
        );
        const stored = (id = saved.id) => expectDefined(cron.getJob(id), "stored automation");
        const admit = (id?: string) =>
          restoreCronOperatorSource({
            job: stored(id),
            context,
            deliveryAttemptFence: null,
            sourceGuard: () => {},
          });
        expectDefined(await admit(), "original admission").release();
        const source = expectDefined(stored().operatorSource, "chat source").source;

        setSecret("new-generation");
        await expect
          .soft(admit())
          .rejects.toThrow(
            "OpenClaw did not run this automation. OpenClaw's sign-in token or password changed",
          );
        config.gateway!.roles = {
          definitions: {
            elsewhere: {
              scopes: ["operator.write"],
              sessions: { others: "none" },
              agents: ["other"],
            },
          },
          default: "elsewhere",
        };
        await expect(admit()).rejects.toThrow('start a session for agent "main"');
        delete config.gateway!.roles;
        await cron.update(saved.id, { enabled: false });

        const enable = async (
          profileId: string,
          sharedGeneration: string | undefined,
          id = saved.id,
        ) => {
          const { client } = await signIn(profileId, { sharedGeneration });
          client.internal = { ...client.internal, operatorAccessAuthority: null };
          const device = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
          try {
            await dispatchGatewayRequestInProcess(
              "cron.update",
              { id, patch: { enabled: true } },
              { client, context, hasCurrentClientAuthority: device.isCurrent },
            );
          } finally {
            device.release();
          }
        };
        await enable(profile("other-admin"), "new-generation");
        expect(stored().operatorSource?.source).toEqual(source);
        await enable(ownerId, undefined);
        expect(stored().operatorSource?.source).toEqual(source);
        await expect.soft(admit()).rejects.toThrow("OpenClaw's sign-in token or password changed");

        await enable(ownerId, "new-generation");
        const renewed = expectDefined(await admit(), "renewed admission");
        expect(renewed.authority.scopes).toEqual(["operator.write"]);
        renewed.release();
        expect(stored()).toMatchObject({
          enabled: true,
          sourceConversation: saved.sourceConversation,
          operatorSource: {
            source: { sessionKey, snapshot: { profileId: ownerId, sourceIngress: "internal" } },
          },
        });

        expectDefined(await admit(removedDevice.id), "paired device admission").release();
        await expect(admit(removedDeviceAndSecret.id)).rejects.toThrow(
          "OpenClaw's sign-in token or password changed",
        );
        persistDevices(state.stateDir, [], "paired");
        for (const { id } of [removedDevice, removedDeviceAndSecret]) {
          await expect(admit(id)).rejects.toThrow("operator authority");
          await cron.update(id, { enabled: false });
          await enable(ownerId, "new-generation", id);
          await expect(admit(id)).rejects.toThrow("operator authority");
        }
      } finally {
        cron.stop();
        await scheduler.stop();
      }
    },
  );
});

it("recovers only the direct owner's idle legacy jobs without changing their definition or progress", async () => {
  await withSharedOwner(async ({ cron, context, stateDir, rpc, admin, source, readJobs }) => {
    const profile = profileWriter("garden");
    const owner = expectDefined(profile.authenticatedUserProfile, "owner").profileId;
    const { client } = await recoveryFixture(stateDir, owner, {
      context,
      device: pairedOperator(),
      localOperator: true,
    });
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    const key = "agent:main:main";
    const options = {
      createdActor: profileActor(owner),
      scheduledToolPolicy: createAccountCronScheduledToolPolicy({
        ownerSessionKey: key,
        ownerAccountId: "default",
      }),
    };
    for (const script of [false, true]) {
      const job = await cron.add(
        {
          ...jobInput,
          name: script ? "weather" : "garden",
          enabled: !script,
          owner: { agentId: "main", sessionKey: key, accountId: "default" },
          payload: script
            ? { kind: "script", script: "return {}", toolsAllow: ["read"] }
            : { kind: "agentTurn", message: "Review notes", toolsAllow: ["read"] },
          ...(!script ? { trigger: { script: "return {fire:false}" } } : {}),
        },
        options,
      );
      const store = await readJobs();
      const prior = expectDefined(
        store.jobs.find((j) => j.id === job.id),
        "stored job",
      );
      if (source.snapshot.sourceIngress === "principal") {
        throw new Error("Expected a Gateway device");
      }
      const snapshot = {
        ...source.snapshot,
        profileId: "gateway-owner",
        sourceIngress: script ? ("internal" as const) : ("control-ui" as const),
        authPolicy: {
          ...source.snapshot.authPolicy,
          authMethod: script ? ("password" as const) : ("token" as const),
        },
        localOperator: true,
        openclawIdPrincipal: undefined,
      };
      if (!script) {
        const alias = expectDefined(
          profileWriter("former-garden").authenticatedUserProfile,
          "legacy owner",
        ).profileId;
        await mergeCanonicalUserProfiles(alias, owner);
        prior.ownerProfileId = alias;
        prior.createdActor = profileActor(alias);
      }
      if (script) {
        prior.sessionTarget = "main";
        prior.delivery = { mode: "none", bestEffort: true };
      }
      prior.operatorSource = {
        executionRevision: resolveCronOperatorExecutionRevision(prior),
        source: { kind: "gateway", version: 1, agentId: "main", sourceRunId: "legacy", snapshot },
      };
      prior.state.triggerState = { position: 7 };
      prior.state.consecutiveErrors = 2;
      await saveCronStore(context.cronStorePath, store);
      const get = async () =>
        expectDefined(
          (await readJobs()).jobs.find((j) => j.id === job.id),
          "saved job",
        );
      const before = await get();
      const request = {
        id: job.id,
        expectedConfigRevision: resolveCronJobConfigRevision(before),
        executionAccount: "self",
        patch: {},
      };
      if (!script) {
        const viewer = captureHumanCronAccess(client);
        expect(() =>
          assertCronOwnerRecovery(viewer, { ...before, state: { ...before.state, queuedAtMs: 1 } }),
        ).toThrow(/finish/);
        expect(() =>
          assertCronOwnerRecovery(viewer, {
            ...before,
            owner: { agentId: "main", sessionKey: "agent:main:other", accountId: "default" },
          }),
        ).toThrow(/personal owner/);
        expect(() =>
          assertCronOwnerRecovery(viewer, {
            ...before,
            state: { ...before.state, runningAtMs: 1 },
          }),
        ).toThrow(/finish/);
        expect(() =>
          assertCronOwnerRecovery(viewer, { ...before, ownerProfileId: undefined }),
        ).toThrow(/personal owner/);
        expect(() =>
          assertCronOwnerRecovery(viewer, { ...before, cyberAccessProgram: "standard" }),
        ).toThrow(/access-program/);
        const view = { id: before.id, ownerProfileId: before.ownerProfileId };
        expect(cronViewerAccess(viewer, view, before)).not.toHaveProperty(
          "recoverExecutionAccount",
        );
        const optedIn = captureHumanCronAccess({
          ...client,
          connect: { ...client.connect, caps: ["cron-owner-recovery"] },
          usesSharedGatewayAuth: true,
          authPolicy: { ...client.authPolicy!, authMethod: "trusted-proxy" },
        });
        const malformed = structuredClone(before);
        Reflect.deleteProperty(
          expectDefined(malformed.operatorSource, "legacy source").source,
          "snapshot",
        );
        expect(cronViewerAccess(optedIn, view, malformed)).not.toHaveProperty(
          "recoverExecutionAccount",
        );
        await expect(
          rpc(client, { ...request, patch: { sessionTarget: "unexpected" } }),
        ).rejects.toThrow(/only its account/);
        const automatic: CronStoredJob = {
          ...before,
          trigger: undefined,
          payload: {
            kind: "agentTurn",
            message: "Check",
            toolsAllow: ["read"],
            toolsAllowIsDefault: true,
          },
        };
        expect(cronViewerAccess(optedIn, view, automatic)).toMatchObject({
          recoverExecutionAccount: "all-tools",
        });
        expect(
          cronViewerAccess(optedIn, view, { ...automatic, trigger: before.trigger }),
        ).toMatchObject({ recoverExecutionAccount: "available" });
        expect(cronViewerAccess(optedIn, view, before)).toMatchObject({
          recoverExecutionAccount: "available",
        });
        await expect(
          rpc(client, { ...request, expectedConfigRevision: "sha256:" + "a".repeat(43) }),
        ).rejects.toThrow(/changed|revision|matches/i);
        await expect(rpc(profileWriter("unrelated"), request)).rejects.toThrow(/not found/i);
        await expect(rpc(admin, request)).rejects.toThrow(/personal owner/);
        await expect(
          rpc(
            {
              ...client,
              internal: {
                ...client.internal,
                agentToolCaller: { agentId: "main", sessionKey: key },
              },
            },
            request,
          ),
        ).rejects.toThrow();
        await expect(rpc(client, { ...request, patch: { enabled: true } })).rejects.toThrow(
          /only its account/,
        );
        const update = cron.updateWithPrecondition.bind(cron);
        vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce((id, patch, check, opts) =>
          update(
            id,
            patch,
            (locked, now) => {
              const validation = check(locked, now);
              if (!validation || !("readDelivery" in validation)) {
                throw new Error("Expected delivery validation");
              }
              return {
                ...validation,
                async readDelivery(onResolved) {
                  const channel = await validation.readDelivery(onResolved);
                  await cron.update(id, { state: { queuedAtMs: now } });
                  return channel;
                },
              };
            },
            opts,
          ),
        );
        await expect(rpc(client, request)).rejects.toThrow(/finish/);
        expect((await get()).operatorSource).toEqual(before.operatorSource);
        await saveCronStore(context.cronStorePath, store);
        expect(await get()).toEqual(before);
      }
      await rpc(client, request);
      const after = await get();
      expect(after.operatorSource?.source.snapshot.profileId).toBe(owner);
      expect(transferredCronAuthContext(after, undefined, undefined, undefined)).toBeUndefined();
      expect({
        ...after,
        operatorSource: before.operatorSource,
        updatedAtMs: before.updatedAtMs,
      }).toEqual(before);
      await expect(rpc(client, request)).rejects.toThrow();
      if (!script) {
        await rpc(client, {
          id: job.id,
          expectedConfigRevision: resolveCronJobConfigRevision(after),
          patch: { payload: { kind: "agentTurn", message: "Updated notes" } },
        });
        expect(await get()).toMatchObject({
          ownerProfileId: before.ownerProfileId,
          payload: { message: "Updated notes" },
          operatorSource: { source: { snapshot: { profileId: owner } } },
        });
      }
    }
  });
});
