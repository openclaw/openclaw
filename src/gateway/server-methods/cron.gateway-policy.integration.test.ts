import { expectDefined } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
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
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { resolveCronLegacyPinnedProfileId } from "../../cron/inference-binding.js";
import { cronJobDefinitionFromReadView, cronJobReadView } from "../../cron/job-read-view.js";
import { buildCronCommandBody } from "../../cron/run-prompt.js";
import { normalizeCronRuntimeAuthority } from "../../cron/runtime-authority.js";
import { createAccountCronScheduledToolPolicy } from "../../cron/scheduled-tool-policy.js";
import { CronService } from "../../cron/service.js";
import { createNoopLogger } from "../../cron/service.test-harness.js";
import {
  resolveCronExecutionChanges,
  resolveCronOperatorExecutionRevision,
} from "../../cron/service/jobs-tool-policy.js";
import type { CronAddOptions } from "../../cron/service/state.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { resolveCronRunToolsAllow } from "../../cron/tools-allow.js";
import type { CronJobCreate, CronJobPatch, CronStoredJob } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { createPluginRuntimeCapabilityLease } from "../../plugins/capability-lease.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { createPluginServiceCronGetter } from "../../plugins/service-cron.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  linkCanonicalOpenClawIdUserProfile,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileRole,
} from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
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
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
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
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { handleGatewayRequest } from "../server-methods.js";
import { createOperatorClient } from "../server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { SharedGatewaySessionGenerationState } from "../server-shared-auth-generation.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { dispatchSharedRead } from "../shared-read-responses.js";
import { assertValidCronUpdatePatch } from "./cron-input-validation.js";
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
    getRuntimeConfig: () => context.getRuntimeConfig(),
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
  it("retains the requester when an administrator resumes and an owner converts a session-backed job", async () => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async (state) => {
        const cfg = rolePolicyConfig();
        const commandScopes: GatewayOperatorRoleDefinition["scopes"] = [
          "operator.read",
          "operator.write",
          "operator.admin",
        ];
        expectDefined(cfg.gateway?.roles?.definitions?.write, "writer role").scopes = commandScopes;
        expectDefined(cfg.gateway?.roles?.definitions?.write, "writer role").sandbox = "required";
        expectDefined(cfg.gateway?.roles?.definitions, "roles").admin = {
          scopes: ["operator.admin"],
          agents: "*",
          sessions: { others: "write" },
        };
        const email = "command-conversion@example.test";
        const adminEmail = "command-controller@example.test";
        expectDefined(cfg.gateway, "Gateway config").auth = {
          mode: "trusted-proxy",
          identityScopes: {
            [email]: commandScopes,
            [adminEmail]: ["operator.admin"],
          },
          trustedProxy: { userHeader: "x-fixture-user", allowUsers: [email, adminEmail] },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const profileId = expectDefined(
          roleClient("write", "command-conversion").authenticatedUserProfile,
          "command owner",
        ).profileId;
        const adminId = expectDefined(
          roleClient("write", "command-controller").authenticatedUserProfile,
          "administrator",
        ).profileId;
        await setCanonicalUserProfileRole(adminId, "admin");
        const fixture = createPolicyFixture(state.path("cron", "jobs.json"));
        const { cron, context } = fixture;
        const { client, snapshot, target, entry } = await recoveryFixture(
          state.stateDir,
          profileId,
          {
            config: cfg,
            context,
            tokenlessDevice: true,
            trustedProxyUser: email,
            scopes: commandScopes,
          },
        );
        client.internal = { ...client.internal, operatorAccessAuthority: null };
        const { client: admin, target: adminTarget } = await recoveryFixture(
          state.stateDir,
          adminId,
          {
            config: cfg,
            context,
            sessionKey: "agent:main:command-controller",
            tokenlessDevice: true,
            trustedProxyUser: adminEmail,
            scopes: ["operator.admin"],
          },
        );
        admin.internal = { ...admin.internal, operatorAccessAuthority: null };
        using device = {
          ...captureGatewayDeviceRevocation(context, { role: "operator" }, () => true),
          [Symbol.dispose]() {
            this.release();
          },
        };
        try {
          const job = await cron.add(
            {
              ...jobInput,
              enabled: false,
              sessionKey: adminTarget.sessionKey,
              sessionTarget: `session:${target.sessionKey}`,
              owner: { agentId: "main", accountId: "default", sessionKey: target.sessionKey },
            },
            {
              createdActor: { type: "human", source: "profile", id: profileId },
              sourceConversation: {
                sessionKey: target.sessionKey,
                sessionId: entry.sessionId,
                lifecycleRevision: entry.lifecycleRevision,
              },
              scheduledToolPolicy: createAccountCronScheduledToolPolicy({
                ownerSessionKey: target.sessionKey,
                ownerAccountId: "default",
              }),
              operatorSource: {
                version: 1,
                agentId: "main",
                sessionKey: target.sessionKey,
                sessionId: entry.sessionId,
                lifecycleRevision: entry.lifecycleRevision,
                sourceRunId: "command-conversion",
                snapshot,
              },
            },
          );
          expect(job.operatorSource?.source.snapshot.profileId).toBe(profileId);
          await dispatchGatewayRequestInProcess(
            "cron.update",
            { id: job.id, patch: { enabled: true } },
            { client: admin, context, hasCurrentClientAuthority: device.isCurrent },
          );
          expect((await cron.readJob(job.id))?.operatorSource).toEqual(job.operatorSource);
          await dispatchGatewayRequestInProcess(
            "cron.update",
            {
              id: job.id,
              patch: {
                name: job.name,
                description: job.description ?? "",
                enabled: true,
                sessionTarget: job.sessionTarget,
                wakeMode: job.wakeMode,
                schedule: { kind: "every", everyMs: 7_200_000 },
                payload: job.payload,
              },
            },
            { client: admin, context, hasCurrentClientAuthority: device.isCurrent },
          );
          let rescheduledSource = (await cron.readJob(job.id))?.operatorSource;
          expect(rescheduledSource?.source).toEqual(job.operatorSource?.source);
          await dispatchGatewayRequestInProcess(
            "cron.update",
            { id: job.id, patch: { schedule: { kind: "every", everyMs: 8_100_000 } } },
            { client, context, hasCurrentClientAuthority: device.isCurrent },
          );
          rescheduledSource = (await cron.readJob(job.id))?.operatorSource;
          expect(rescheduledSource?.source).toEqual(job.operatorSource?.source);
          expect((await cron.readJob(job.id))?.sourceConversation).toEqual(job.sourceConversation);
          const independentSource = {
            version: 1 as const,
            kind: "gateway" as const,
            agentId: "main",
            sourceRunId: "executable-inputs",
            snapshot,
          };
          const reminder = await cron.add(
            {
              ...jobInput,
              sessionTarget: "main",
              payload: { kind: "systemEvent", text: "Synthetic reminder" },
            },
            { createdActor: job.createdActor, operatorSource: independentSource },
          );
          await expect(
            dispatchGatewayRequestInProcess(
              "cron.update",
              { id: reminder.id, patch: { name: "Different instructions" } },
              { client: admin, context, hasCurrentClientAuthority: device.isCurrent },
            ),
          ).rejects.toThrow("original requester");
          await dispatchGatewayRequestInProcess(
            "cron.update",
            { id: reminder.id, patch: { name: "Reviewed reminder" } },
            { client, context, hasCurrentClientAuthority: device.isCurrent },
          );
          const script = await cron.add(
            {
              ...jobInput,
              payload: { kind: "script", script: "return trigger.state" },
              state: { triggerState: { instruction: "original" } },
            },
            { createdActor: job.createdActor, operatorSource: independentSource },
          );
          const pluginCron = expectDefined(
            createPluginServiceCronGetter({
              getCron: () => cron,
              lease: createPluginRuntimeCapabilityLease("requester proof"),
              isStopping: () => false,
              pluginId: "requester-proof",
            })(),
            "plugin cron",
          );
          const serviceStatePatch = {
            enabled: script.enabled,
            state: { triggerState: { instruction: "changed by service" } },
          };
          await expect(pluginCron.update(script.id, serviceStatePatch)).rejects.toThrow(
            "original requester",
          );
          await expect(
            dispatchGatewayRequestInProcess(
              "cron.update",
              { id: script.id, patch: { name: "Different wake instructions" } },
              { client: admin, context, hasCurrentClientAuthority: device.isCurrent },
            ),
          ).rejects.toThrow("original requester");
          await expect(
            dispatchGatewayRequestInProcess(
              "cron.update",
              { id: script.id, patch: { state: { triggerState: { instruction: "changed" } } } },
              { client: admin, context, hasCurrentClientAuthority: device.isCurrent },
            ),
          ).rejects.toThrow("original requester");
          expect((await cron.readJob(script.id))?.state.triggerState).toEqual(
            script.state.triggerState,
          );
          await dispatchGatewayRequestInProcess(
            "cron.update",
            { id: script.id, patch: { state: { triggerState: { instruction: "reviewed" } } } },
            { client, context, hasCurrentClientAuthority: device.isCurrent },
          );
          expect((await cron.readJob(script.id))?.state.triggerState).toEqual({
            instruction: "reviewed",
          });
          const eventRegistry = createEmptyPluginRegistry();
          eventRegistry.services.push({
            id: "fixture-events",
            pluginId: "fixture-events",
            source: "test",
            origin: "workspace",
            service: { id: "fixture-events", start() {} },
          });
          const eventJob = await withPluginRuntimeRegistryScope(eventRegistry, () =>
            cron.add(
              {
                ...jobInput,
                enabled: false,
                schedule: {
                  kind: "event",
                  source: "fixture-events",
                  options: { document: "one" },
                },
                sessionTarget: job.sessionTarget,
                owner: job.owner,
              },
              {
                createdActor: job.createdActor,
                scheduledToolPolicy: job.scheduledToolPolicy,
                operatorSource: expectDefined(job.operatorSource, "original source").source,
              },
            ),
          );
          await expect(
            withPluginRuntimeRegistryScope(eventRegistry, () =>
              dispatchGatewayRequestInProcess(
                "cron.update",
                {
                  id: eventJob.id,
                  patch: {
                    schedule: {
                      kind: "event",
                      source: "fixture-events",
                      options: { document: "two" },
                    },
                  },
                },
                { client: admin, context, hasCurrentClientAuthority: device.isCurrent },
              ),
            ),
          ).rejects.toThrow("original requester");
          expect((await cron.readJob(eventJob.id))?.operatorSource).toEqual(
            eventJob.operatorSource,
          );
          expect((await cron.readJob(eventJob.id))?.schedule).toEqual(eventJob.schedule);
          const commandPatch: CronJobPatch = {
            enabled: false,
            sessionTarget: "isolated",
            payload: { kind: "command", argv: [process.execPath, "--version"] },
          };
          await expect(
            dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, patch: commandPatch },
              { client: admin, context, hasCurrentClientAuthority: device.isCurrent },
            ),
          ).rejects.toThrow("original requester");
          expect((await cron.readJob(job.id))?.operatorSource).toEqual(rescheduledSource);
          await dispatchGatewayRequestInProcess(
            "cron.update",
            { id: job.id, patch: commandPatch },
            { client, context, hasCurrentClientAuthority: device.isCurrent },
          );
          const saved = expectDefined(await cron.readJob(job.id), "converted job");
          expect(saved.operatorSource?.source).toMatchObject({
            kind: "gateway",
            snapshot: { profileId },
          });
          await expect(
            restoreCronOperatorSource({
              job: saved,
              context,
              executionHost: "gateway",
              deliveryAttemptFence: null,
              sourceGuard: () => {},
            }),
          ).rejects.toThrow("your role requires a sandbox");
          expect(fixture.commandRunner).not.toHaveBeenCalled();
        } finally {
          cron.stop();
          await fixture.scheduler.stop();
        }
      },
    );
  });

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
      const email = "retarget-writer@example.test";
      const scopes: GatewayOperatorRoleDefinition["scopes"] = ["operator.read", "operator.write"];
      expectDefined(cfg.gateway, "Gateway config").auth = {
        mode: "trusted-proxy",
        identityScopes: { [email]: scopes },
        trustedProxy: { userHeader: "x-fixture-user", allowUsers: [email] },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const profileId = expectDefined(
        roleClient("write", "retarget-writer").authenticatedUserProfile,
        "writer",
      ).profileId;
      const { cron, context, readJobs, scheduler } = createPolicyFixture(
        state.path("cron", "jobs.json"),
      );
      try {
        const readConfig = context.getRuntimeConfig;
        const { client } = await recoveryFixture(state.stateDir, profileId, {
          config: cfg,
          context,
          tokenlessDevice: true,
          trustedProxyUser: email,
          scopes,
        });
        context.getRuntimeConfig = readConfig;
        client.internal = { ...client.internal, operatorAccessAuthority: null };
        using device = {
          ...captureGatewayDeviceRevocation(context, { role: "operator" }, () => true),
          [Symbol.dispose]() {
            this.release();
          },
        };
        const job = await cron.add(jobInput, {
          createdActor: { type: "human", source: "profile", id: profileId },
        });
        const retarget = (sessionKey: string) =>
          dispatchGatewayRequestInProcess(
            "cron.update",
            { id: job.id, patch: { sessionKey } },
            { client, context, hasCurrentClientAuthority: device.isCurrent },
          );
        const update = cron.updateWithPrecondition.bind(cron);
        vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
          setRuntimeConfigSnapshot({
            ...cfg,
            gateway: { ...cfg.gateway, roles: rolePolicyConfig(["other"]).gateway?.roles },
          });
          return update(...args);
        });
        await expect(retarget("agent:main:admitted-target")).resolves.toMatchObject({
          sessionKey: "agent:main:admitted-target",
        });
        expect((await readJobs()).jobs.find((entry) => entry.id === job.id)).toMatchObject({
          sessionKey: "agent:main:admitted-target",
          operatorSource: { source: { snapshot: { profileId } } },
        });
        await expect(retarget("agent:main:next-target")).rejects.toThrow();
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
        if (!enabled) {
          expect(cron.getJob(job.id)).toMatchObject({ enabled: false, ownerTransferPending: true });
        }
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
      rpc: (
        client: GatewayClient,
        params: Record<string, unknown>,
        method?: string,
      ) => Promise<unknown>;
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
        admin.connect = {
          ...admin.connect,
          caps: [...(admin.connect.caps ?? []), GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY],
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
          rpc: (client, params, method = "cron.update") =>
            dispatchGatewayRequestInProcess(method, params, {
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

it.each([{ toolsAllow: ["exec"] }, { toolsAllow: ["*"] }])(
  "keeps separate exec-target approval when taking over $toolsAllow",
  async ({ toolsAllow }) => {
    await withSharedOwner(async ({ cron, rpc, admin, source, readJobs }) => {
      const target = { version: 1, host: "gateway", ask: "always" } as const;
      const { id } = await cron.add(
        { ...jobInput, payload: { kind: "agentTurn", message: "Approved target", toolsAllow } },
        { ...ownedBy("gateway-owner", source), toolsAllowExecTarget: target },
      );
      const before = expectDefined(
        (await readJobs()).jobs.find((job) => job.id === id),
        "restricted job",
      );
      expect(before.toolsAllowExecTargetRequirement).toMatchObject({ target });
      await expect(rpc(admin, { id }, "cron.get")).resolves.toMatchObject({
        canUseOwnAccount: false,
      });
      await expect(
        rpc(admin, {
          id,
          expectedConfigRevision: resolveCronJobConfigRevision(before),
          executionAccount: "self",
          patch: { payload: { kind: "agentTurn", message: "Reviewed instructions", toolsAllow } },
        }),
      ).rejects.toThrow(/separate script or process authorization/i);
      expect((await readJobs()).jobs.find((job) => job.id === id)).toEqual(before);
    });
  },
);

it("keeps an administrator’s chat sign-in off a member-owned job without a saved requester", async () => {
  await withSharedOwner(async ({ cron, invoke, stateDir, context, readJobs }) => {
    const member = profileWriter("unsealed-member");
    const memberId = expectDefined(member.authenticatedUserProfile, "member").profileId;
    const sessionKey = "agent:main:unsealed-member-job";
    const { sourceAuthority, target, entry } = await recoveryFixture(stateDir, "gateway-owner", {
      config: context.getRuntimeConfig(),
      context,
      sessionKey,
      openclawIdPrincipal: principal,
    });
    const job = await cron.add(
      {
        ...jobInput,
        owner: { agentId: "main", sessionKey: target.sessionKey, accountId: "default" },
      },
      {
        createdActor: profileActor(memberId),
        sourceConversation: {
          sessionKey: target.sessionKey,
          sessionId: entry.sessionId,
          lifecycleRevision: entry.lifecycleRevision,
        },
        scheduledToolPolicy: createAccountCronScheduledToolPolicy({
          ownerSessionKey: target.sessionKey,
          ownerAccountId: "default",
        }),
      },
    );
    const { operationalRunInstance } = createTestAdmittedRunContext("unsealed-member-job");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const scope = createCronCreatorAuthorityRunScope(
      operationalRunInstance.runId,
      { kind: "local" },
      { source: "operator" },
    );
    const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
    client.internal = { ...client.internal, operatorRunAuthority: sourceAuthority };
    try {
      await runWithCronCreatorAuthorityCapability(scope, async () => {
        const update = (patch: CronJobPatch) => {
          const identity: AgentRuntimeIdentity = {
            kind: "agentRuntime",
            agentId: "main",
            sessionKey: target.sessionKey,
            operationalRunInstance,
            delegatedAuthority: { kind: "local", ...authority },
            cronCreatorAuthorityGrant: mintCronCreatorAuthorityGrant(
              scope,
              undefined,
              undefined,
              undefined,
              "requester",
            ),
            cronManagementGrant: mintCronCreatorAuthorityGrant(scope, undefined, undefined, {
              method: "cron.update",
              authority,
            }),
          };
          return withGatewayToolCallerIdentity({ ...identity, approvalAuthority: authority }, () =>
            invoke("cron.update", { id: job.id, patch }, identity, undefined, client),
          );
        };
        const control = await update({ displayName: "Garden schedule" });
        expect(control[0], control[2]?.message).toBe(true);
        const afterControl = expectDefined((await readJobs()).jobs[0], "updated job");
        expect(afterControl.displayName).toBe("Garden schedule");
        expect(afterControl.operatorSource).toBeUndefined();
        const executable = await update({
          payload: { kind: "agentTurn", message: "Apply the new instructions" },
        });
        expectDenied(executable, "original requester");
        expect((await readJobs()).jobs[0]).toEqual(afterControl);
      });
    } finally {
      revokeCronCreatorAuthorityRunScope(scope);
      releaseAgentRunDelegatedAuthority(authority);
    }
  });
});

it("requires the original conversation for an OpenClaw ID owner's first sign-in, including redeclarations", async () => {
  await withSharedOwner(async ({ cron, invoke, stateDir, context, readJobs }) => {
    const profileId = expectDefined(
      profileWriter("chat-owner").authenticatedUserProfile,
      "owner",
    ).profileId;
    const member = {
      kind: "member",
      peerKey: `iroh:${"ab".repeat(32)}`,
      role: "admin",
      accountId: "chat-owner",
      authority: principal.authority,
    } satisfies OpenClawIdTunnelPrincipal;
    await linkCanonicalOpenClawIdUserProfile({
      profileId,
      accountId: member.accountId,
      email: "chat-owner@example.test",
    });
    const config = rolePolicyConfig();
    expectDefined(config.gateway, "Gateway").openclawId = { enabled: true };
    expectDefined(config.gateway?.roles?.definitions, "roles").admin = {
      scopes: ["operator.admin"],
      agents: "*",
      sessions: { others: "write" },
    };
    setRuntimeConfigSnapshot(config);
    await setCanonicalUserProfileRole(profileId, "admin");
    setOpenClawIdTunnelPrincipalLookup((key) =>
      key === member.peerKey ? member : key === principal.peerKey ? principal : undefined,
    );
    const recovery = (sessionKey: string) =>
      recoveryFixture(stateDir, profileId, {
        config,
        context,
        sessionKey,
        sessionId: sessionKey.split(":").at(-1),
        openclawIdPrincipal: member,
      });
    const original = await recovery("agent:main:original-owner-chat");
    const other = await recovery("agent:main:other-owner-chat");
    const owner = { agentId: "main", sessionKey: original.target.sessionKey, accountId: "default" };
    const createdActor = profileActor(profileId);
    const linked = await cron.add(
      { ...jobInput, owner },
      {
        createdActor,
        sourceConversation: {
          sessionKey: original.target.sessionKey,
          sessionId: original.entry.sessionId,
          lifecycleRevision: original.entry.lifecycleRevision,
        },
        scheduledToolPolicy: createAccountCronScheduledToolPolicy({
          ownerSessionKey: original.target.sessionKey,
          ownerAccountId: "default",
        }),
      },
    );
    const declaration: CronJobCreate = {
      ...jobInput,
      declarationKey: "first-sign-in-reminder",
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "Check the garden" },
    };
    const declared = await cron.add({ ...declaration, owner }, { createdActor });
    const independent = await cron.add(jobInput, { createdActor });
    const boundOnly = await cron.add(jobInput, {
      createdActor,
      sourceConversation: {
        sessionKey: original.target.sessionKey,
        sessionId: original.entry.sessionId,
        lifecycleRevision: original.entry.lifecycleRevision,
      },
    });
    const group = await recovery("agent:main:discord:group:ops");
    const legacy = await cron.add(
      {
        ...jobInput,
        owner: { agentId: "main", sessionKey: group.target.sessionKey },
      },
      {
        createdActor,
        sourceConversation: {
          sessionKey: group.target.sessionKey,
          sessionId: group.entry.sessionId,
          lifecycleRevision: group.entry.lifecycleRevision,
        },
      },
    );
    let sequence = 0;
    const request = async (
      from: typeof original,
      method: "cron.update" | "cron.add",
      params: Record<string, unknown>,
      management = method === "cron.update",
      accountId?: string,
    ) => {
      const { operationalRunInstance } = createTestAdmittedRunContext(`owner-first-${++sequence}`);
      const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
      const scope = createCronCreatorAuthorityRunScope(
        operationalRunInstance.runId,
        { kind: "local" },
        management ? { source: "operator" } : undefined,
        undefined,
        undefined,
        true,
        { personalProfileId: profileId },
      );
      const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
      client.internal = { ...client.internal, operatorRunAuthority: from.sourceAuthority };
      try {
        return await runWithCronCreatorAuthorityCapability(scope, async () => {
          const identity: AgentRuntimeIdentity = {
            kind: "agentRuntime",
            agentId: "main",
            sessionKey: from.target.sessionKey,
            turnSourceAccountId: accountId,
            operationalRunInstance,
            delegatedAuthority: { kind: "local", ...authority },
            cronCreatorAuthorityGrant: mintCronCreatorAuthorityGrant(
              scope,
              undefined,
              undefined,
              undefined,
              "requester",
            ),
            ...(management
              ? {
                  cronManagementGrant: mintCronCreatorAuthorityGrant(scope, undefined, undefined, {
                    method,
                    authority,
                  }),
                }
              : {}),
          };
          return await withGatewayToolCallerIdentity(
            { ...identity, approvalAuthority: authority },
            () => invoke(method, params, identity, undefined, client),
          );
        });
      } finally {
        revokeCronCreatorAuthorityRunScope(scope);
        releaseAgentRunDelegatedAuthority(authority);
      }
    };
    const update = (
      from: typeof original,
      id: string,
      patch: CronJobPatch,
      management = true,
      accountId?: string,
    ) => request(from, "cron.update", { id, patch }, management, accountId);
    const prompt = {
      payload: { kind: "agentTurn", message: "Review the revised garden plan" },
    } as const;
    const reminder = { ...declaration, payload: { kind: "systemEvent", text: "Check the pond" } };
    const label = await update(other, linked.id, { displayName: "Garden plan" }, false);
    expect(label[0], label[2]?.message).toBe(true);
    const before = await readJobs();
    expect(before.jobs.find((job) => job.id === linked.id)?.operatorSource).toBeUndefined();
    expectDenied(await update(other, linked.id, prompt), "original requester");
    expectDenied(await update(other, linked.id, { enabled: true }), "original requester");
    expectDenied(await request(other, "cron.add", reminder), "original requester");
    expect(await readJobs()).toEqual(before);
    const saved = await update(original, linked.id, prompt);
    expect(saved[0], saved[2]?.message).toBe(true);
    const redeclared = await request(original, "cron.add", reminder);
    expect(redeclared[0], redeclared[2]?.message).toBe(true);
    const token = await recoveryFixture(stateDir, profileId, {
      config,
      context,
      sessionKey: other.target.sessionKey,
      sessionId: other.entry.sessionId,
    });
    const enabled = await update(token, independent.id, { enabled: true });
    expect(enabled[0], enabled[2]?.message).toBe(true);
    expectDenied(await update(token, boundOnly.id, prompt), "original requester");
    const tokenOriginal = await recoveryFixture(stateDir, profileId, {
      config,
      context,
      sessionKey: original.target.sessionKey,
      sessionId: original.entry.sessionId,
    });
    const bound = await update(tokenOriginal, boundOnly.id, prompt);
    expect(bound[0], bound[2]?.message).toBe(true);
    expectDenied(await update(other, legacy.id, prompt, true, "work"), "original requester");
    const inGroup = await update(group, legacy.id, prompt, true, "work");
    expect(inGroup[0], inGroup[2]?.message).toBe(true);
    const stored = (await readJobs()).jobs;
    expect(stored).toHaveLength(5);
    for (const id of [linked.id, declared.id, independent.id, boundOnly.id, legacy.id]) {
      expect(stored.find((job) => job.id === id)?.operatorSource?.source.snapshot.profileId).toBe(
        profileId,
      );
    }
    expect(stored.find((job) => job.id === linked.id)?.sourceConversation?.sessionKey).toBe(
      original.target.sessionKey,
    );
  });
});

it.each(["token", "password"] as const)(
  "allows a local administrator's first Shared sign-in with the standalone Gateway %s",
  async (method) => {
    await withSharedOwner(async ({ cron, rpc, stateDir, context, readJobs }) => {
      const config: OpenClawConfig = {
        gateway: {
          auth: { mode: method, [method]: "fixture-local-recovery" },
          openclawId: { enabled: false },
        },
      };
      const generation = "local-recovery-generation";
      context.sharedGatewaySessionGenerationState = new SharedGatewaySessionGenerationState({
        current: generation,
        required: null,
      });
      const signIn = async (overrides: Partial<Parameters<typeof recoveryFixture>[2]> = {}) => {
        const { client } = await recoveryFixture(stateDir, "gateway-owner", {
          config,
          context,
          localOperator: true,
          sharedGeneration: generation,
          ...overrides,
        });
        client.authPolicy = captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: method,
        });
        client.internal = {
          ...client.internal,
          authenticatedControlUi: true,
          operatorAccessAuthority: null,
        };
        return client;
      };
      const job = await cron.add(jobInput, { createdActor: profileActor("gateway-owner") });
      const request = { id: job.id, patch: { enabled: true } };
      const before = await readJobs();
      await expect(rpc(await signIn({ localOperator: false }), request)).rejects.toThrow(
        "original requester",
      );
      await expect(rpc(await signIn({ sharedGeneration: undefined }), request)).rejects.toThrow(
        "original requester",
      );
      await expect(
        rpc(await signIn({ scopes: ["operator.read", "operator.write"] }), request),
      ).rejects.toThrow();
      expect(await readJobs()).toEqual(before);
      expectDefined(config.gateway, "Gateway").openclawId = { enabled: true };
      await expect(rpc(await signIn(), request)).rejects.toThrow("original requester");
      expect(await readJobs()).toEqual(before);
      expectDefined(config.gateway, "Gateway").openclawId = { enabled: false };
      await rpc(await signIn(), request);
      expect((await readJobs()).jobs[0]).toMatchObject({
        enabled: true,
        ownerProfileId: "gateway-owner",
        operatorSource: {
          source: {
            snapshot: {
              profileId: "gateway-owner",
              localOperator: true,
              sharedGeneration: generation,
              authPolicy: { authMethod: method },
            },
          },
        },
      });
    });
  },
);

it("requires the verified Shared owner to supply the first sign-in for a Shared job", async () => {
  await withSharedOwner(async ({ cron, rpc, admin, tokenAdmin, readJobs }) => {
    const job = await cron.add(jobInput, { createdActor: profileActor("gateway-owner") });
    await rpc(tokenAdmin, { id: job.id, patch: { displayName: "Shared schedule" } });
    const before = await readJobs();
    expect(before.jobs[0]?.operatorSource).toBeUndefined();
    const request = {
      id: job.id,
      patch: { payload: { kind: "agentTurn", message: "Reviewed instructions" } },
    };
    await expect(rpc(tokenAdmin, request)).rejects.toThrow("original requester");
    expect(await readJobs()).toEqual(before);
    await rpc(admin, request);
    expect((await readJobs()).jobs[0]?.operatorSource?.source.snapshot).toMatchObject({
      profileId: "gateway-owner",
      openclawIdPrincipal: { kind: "owner", authority: principal.authority },
    });
  });
});

it("accepts an ordinary first sign-in from a merged personal owner", async () => {
  await withSharedOwner(async ({ cron, rpc, admin, context, stateDir, readJobs }) => {
    const recorded = expectDefined(
      profileWriter("first-merged").authenticatedUserProfile,
      "old owner",
    );
    const current = expectDefined(profileWriter("first-owner").authenticatedUserProfile, "owner");
    const { id } = await cron.add(jobInput, { createdActor: profileActor(recorded.profileId) });
    const runtimeAuthority = {
      version: 1 as const,
      runtimeId: "fixture-runtime",
      namespace: "fixture-calendar",
      payload: { account: "original-account" },
    };
    const paused = await cron.add(
      { ...jobInput, name: "Paused calendar task" },
      {
        createdActor: profileActor(recorded.profileId),
        captureRuntimeAuthority: () => runtimeAuthority,
      },
    );
    await mergeCanonicalUserProfiles(recorded.profileId, current.profileId);
    const { client } = await recoveryFixture(stateDir, current.profileId, {
      context,
      config: context.getRuntimeConfig(),
      scopes: ["operator.read", "operator.write"],
      sessionKey: "agent:main:first-merged-owner",
    });
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    const patch = { payload: { kind: "agentTurn", message: "Owner-reviewed instructions" } };
    await expect(rpc(admin, { id, patch })).rejects.toThrow("original requester");
    await rpc(client, { id, patch });
    const saved = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === id),
      "automation",
    );
    expect(saved).toMatchObject({
      ownerProfileId: recorded.profileId,
      payload: patch.payload,
      operatorSource: { source: { snapshot: { profileId: current.profileId } } },
    });
    expect(saved.useTransferredOwnerAccount).toBeUndefined();
    await rpc(client, { id: paused.id, patch: { enabled: true } });
    const resumed = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === paused.id),
      "resumed automation",
    );
    expect(resumed).toMatchObject({
      enabled: true,
      ownerProfileId: recorded.profileId,
      operatorSource: { source: { snapshot: { profileId: current.profileId } } },
      runtimeAuthority,
    });
    expect(resumed.runtimeAuthorityRecoveryRequired).toBeUndefined();
  });
});

it.each(["current", "merged"] as const)(
  "lets a signed-in personal owner replace a foreign sign-in on their %s profile",
  async (profile) => {
    await withSharedOwner(async ({ cron, rpc, source, context, stateDir, readJobs }) => {
      const member = expectDefined(
        profileWriter("recovery-owner").authenticatedUserProfile,
        "owner",
      );
      const recorded =
        profile === "current"
          ? member
          : expectDefined(
              profileWriter("recovery-merged").authenticatedUserProfile,
              "merged owner",
            );
      const { id } = await cron.add(
        {
          ...jobInput,
          enabled: false,
          payload: { kind: "agentTurn", message: "Initial instructions", toolsAllow: [] },
        },
        {
          ...ownedBy(recorded.profileId, source),
          captureRuntimeAuthority: () => ({
            version: 1,
            runtimeId: "fixture",
            namespace: "calendar",
            payload: { actions: ["read"] },
          }),
        },
      );
      if (profile === "merged") {
        await mergeCanonicalUserProfiles(recorded.profileId, member.profileId);
      }
      const connect = async (profileId: string) => {
        const { client, snapshot } = await recoveryFixture(stateDir, profileId, {
          context,
          config: context.getRuntimeConfig(),
          scopes: ["operator.read", "operator.write"],
          sessionKey: "agent:main:recovery-" + profileId,
        });
        client.internal = {
          ...client.internal,
          authenticatedControlUi: true,
          operatorAccessAuthority: null,
        };
        client.connect = {
          ...client.connect,
          caps: [GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY],
        };
        return { client, snapshot };
      };
      const other = expectDefined(
        profileWriter("recovery-other").authenticatedUserProfile,
        "other",
      );
      const { client: outsider } = await connect(other.profileId);
      const { client: owner, snapshot } = await connect(member.profileId);
      const before = expectDefined(
        (await readJobs()).jobs.find((job) => job.id === id),
        "automation",
      );
      const patch = { payload: { kind: "agentTurn", message: "Owner-reviewed instructions" } };
      const request = {
        id,
        expectedConfigRevision: resolveCronJobConfigRevision(before),
        executionAccount: "self",
        patch,
      };
      await expect(rpc(owner, { id }, "cron.get")).resolves.toMatchObject({
        canUseOwnAccount: true,
      });
      await expect(rpc(outsider, request)).rejects.toThrow(/Automation not found/i);
      await expect(rpc(owner, { id, patch })).rejects.toThrow(/original requester|signed-in owner/);
      expect((await readJobs()).jobs.find((job) => job.id === id)).toEqual(before);
      await rpc(owner, request);
      const after = expectDefined(
        (await readJobs()).jobs.find((job) => job.id === id),
        "recovered automation",
      );
      expect(after).toMatchObject({
        id,
        ownerProfileId: member.profileId,
        enabled: false,
        schedule: before.schedule,
        payload: patch.payload,
        useTransferredOwnerAccount: true,
        operatorSource: {
          source: {
            kind: "gateway",
            snapshot: { profileId: member.profileId, scopes: ["operator.read", "operator.write"] },
          },
        },
        runtimeAuthorityRecoveryRequired: true,
      });
      expect(after.runtimeAuthority).toBeUndefined();
      await expect(rpc(owner, { id }, "cron.get")).resolves.toMatchObject({
        canUseOwnAccount: false,
      });
      const ordinary = await cron.add(jobInput, ownedBy(member.profileId, { ...source, snapshot }));
      await expect(rpc(owner, { id: ordinary.id }, "cron.get")).resolves.toMatchObject({
        canUseOwnAccount: false,
      });
      await rpc(owner, {
        id: ordinary.id,
        expectedConfigRevision: resolveCronJobConfigRevision(ordinary),
        executionAccount: "self",
        patch: {},
      });
      expect((await readJobs()).jobs.find((job) => job.id === ordinary.id)).toMatchObject({
        useTransferredOwnerAccount: true,
      });
      if (profile === "current") {
        const host = await cron.add(
          { ...jobInput, enabled: false, payload: { kind: "command", argv: ["fixture-command"] } },
          ownedBy(member.profileId, source),
        );
        await expect(rpc(owner, { id: host.id }, "cron.get")).resolves.toMatchObject({
          canUseOwnAccount: false,
        });
        await expect(
          rpc(owner, {
            id: host.id,
            expectedConfigRevision: resolveCronJobConfigRevision(host),
            executionAccount: "self",
            patch: {},
          }),
        ).rejects.toThrow(/administrator|separate script or process authorization/i);
        expect(
          (await readJobs()).jobs.find((job) => job.id === host.id)?.operatorSource?.source.snapshot
            .profileId,
        ).toBe("gateway-owner");
      }
    });
  },
);

it("requires owner authorization to change an unsigned script’s executable name", async () => {
  await withSharedOwner(async ({ cron, rpc, tokenAdmin, context, stateDir, readJobs }) => {
    const profileId = expectDefined(
      profileWriter("unsigned-script-owner").authenticatedUserProfile,
      "script owner",
    ).profileId;
    const { id } = await cron.add(
      { ...jobInput, payload: { kind: "script", script: "return {}", toolsAllow: [] } },
      { createdActor: profileActor(profileId) },
    );
    await rpc(tokenAdmin, { id, patch: { displayName: "New visible label" } });
    const before = await readJobs();
    const request = { id, patch: { name: "Different wake instructions" } };
    await expect(rpc(tokenAdmin, request)).rejects.toThrow("original requester");
    expect(await readJobs()).toEqual(before);
    const { client } = await recoveryFixture(stateDir, profileId, {
      context,
      config: context.getRuntimeConfig(),
      scopes: ["operator.read", "operator.write"],
    });
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    await rpc(client, request);
    expect((await readJobs()).jobs.find((job) => job.id === id)).toMatchObject({
      name: request.patch.name,
      operatorSource: { source: { snapshot: { profileId } } },
    });
  });
});

it("offers account recovery only when the current sign-in can authorize future runs", async () => {
  await withSharedOwner(async ({ cron, rpc, source, context, stateDir, readJobs }) => {
    const profileId = expectDefined(
      profileWriter("unrecoverable-account").authenticatedUserProfile,
      "owner",
    ).profileId;
    const { id } = await cron.add(jobInput, ownedBy(profileId, source));
    const pending = await cron.add(
      { ...jobInput, name: "Pending authorization" },
      ownedBy("gateway-owner", source),
    );
    await cron.update(pending.id, { ownerProfileId: profileId });
    const { client } = await recoveryFixture(stateDir, profileId, {
      context,
      config: context.getRuntimeConfig(),
      scopes: ["operator.read", "operator.write"],
      sessionKey: "agent:main:unrecoverable-account",
    });
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    client.connect = { ...client.connect, caps: [GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY] };
    const expectEligibility = async (canUseOwnAccount: boolean) => {
      await expect(rpc(client, { id }, "cron.get")).resolves.toMatchObject({ canUseOwnAccount });
      await expect(rpc(client, { id: pending.id }, "cron.get")).resolves.toMatchObject({
        pendingOwnerAuthorization: { canAuthorize: canUseOwnAccount },
      });
      await expect(rpc(client, { includeDisabled: true }, "cron.list")).resolves.toMatchObject({
        jobs: expect.arrayContaining([
          expect.objectContaining({ id, canUseOwnAccount }),
          expect.objectContaining({
            id: pending.id,
            pendingOwnerAuthorization: { canAuthorize: canUseOwnAccount },
          }),
        ]),
      });
    };
    await expectEligibility(true);
    const saved = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === id),
      "job",
    );
    const recoverable = client.internal;
    client.internal = {
      ...recoverable,
      operatorAccessAuthority: { signal: new AbortController().signal, assertCurrent() {} },
    };
    try {
      await expectEligibility(false);
      await expect(
        rpc(client, {
          id,
          expectedConfigRevision: resolveCronJobConfigRevision(saved),
          executionAccount: "self",
          patch: {},
        }),
      ).rejects.toThrow(/authenticated authority|authenticated execution authority/i);
      expect((await readJobs()).jobs.find((job) => job.id === id)).toEqual(saved);
    } finally {
      client.internal = recoverable;
    }
    await expectEligibility(true);
  });
});

it("requires target access to offer account recovery and paused execution authorization", async () => {
  await withSharedOwner(async ({ cron, rpc, source, context, stateDir, readJobs }) => {
    const cfg = rolePolicyConfig();
    cfg.agents = { entries: { main: {}, other: {} } };
    const email = "target-access-owner@example.test";
    const scopes: GatewayOperatorRoleDefinition["scopes"] = ["operator.read", "operator.write"];
    expectDefined(cfg.gateway, "Gateway config").auth = {
      mode: "trusted-proxy",
      identityScopes: { [email]: scopes },
      trustedProxy: { userHeader: "x-fixture-user", allowUsers: [email] },
    };
    setRuntimeConfigSnapshot(cfg);
    const profileId = expectDefined(
      roleClient("write", "target-access-owner").authenticatedUserProfile,
      "owner",
    ).profileId;
    const { client } = await recoveryFixture(stateDir, profileId, {
      context,
      config: cfg,
      tokenlessDevice: true,
      trustedProxyUser: email,
      scopes,
    });
    prepareGatewayRecipientProfile(client);
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    client.connect = { ...client.connect, caps: [GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY] };
    const own = await cron.add(jobInput, ownedBy(profileId, source));
    const retarget = await cron.add(
      { ...jobInput, name: "Retargeted account recovery" },
      ownedBy(profileId, source),
    );
    const bound = await cron.add(
      {
        ...jobInput,
        name: "Recovery with a missing bound conversation",
        agentId: "other",
        owner: { agentId: "main", sessionKey: "agent:main:private", accountId: "default" },
      },
      ownedBy(profileId, { ...source, agentId: "other" }),
    );
    const pending = await cron.add(
      { ...jobInput, name: "Pending target access" },
      ownedBy("gateway-owner", source),
    );
    await cron.update(pending.id, { ownerProfileId: profileId });
    const expectEligibility = async (allowed: boolean) => {
      const recovery = { id: own.id, canManage: true, canUseOwnAccount: allowed };
      const authorization = {
        id: pending.id,
        canManage: true,
        pendingOwnerAuthorization: { canAuthorize: allowed },
      };
      await expect(rpc(client, { id: own.id }, "cron.get")).resolves.toMatchObject(recovery);
      await expect(rpc(client, { id: pending.id }, "cron.get")).resolves.toMatchObject(
        authorization,
      );
      const page = await sharedCronList(context, client, false, () => true);
      expect(page).toMatchObject({
        jobs: expect.arrayContaining([
          expect.objectContaining(recovery),
          expect.objectContaining(authorization),
        ]),
      });
    };
    await expectEligibility(true);
    const mainOnly = {
      ...cfg,
      gateway: { ...cfg.gateway, roles: rolePolicyConfig(["main"]).gateway?.roles },
    };
    context.getRuntimeConfig = () => mainOnly;
    setRuntimeConfigSnapshot(mainOnly);
    await expect(
      rpc(client, { id: own.id, accountTarget: { agentId: "other" } }, "cron.get"),
    ).resolves.toMatchObject({ id: own.id, canManage: true, canUseOwnAccount: false });
    await expectEligibility(true);
    const restricted = {
      ...cfg,
      gateway: { ...cfg.gateway, roles: rolePolicyConfig(["other"]).gateway?.roles },
    };
    context.getRuntimeConfig = () => restricted;
    setRuntimeConfigSnapshot(restricted);
    await expect(
      rpc(client, {
        id: bound.id,
        expectedConfigRevision: resolveCronJobConfigRevision(bound),
        executionAccount: "self",
        patch: {},
      }),
    ).rejects.toThrow("Your role on this Gateway does not include this agent.");
    await expect(rpc(client, { id: bound.id }, "cron.get")).resolves.toMatchObject({
      id: bound.id,
      canUseOwnAccount: false,
    });
    await expect(
      rpc(client, {
        id: own.id,
        expectedConfigRevision: resolveCronJobConfigRevision(own),
        executionAccount: "self",
        patch: {},
      }),
    ).rejects.toThrow(/agent|role/i);
    await expectEligibility(false);
    const revision = resolveCronJobConfigRevision(own);
    await expect(
      rpc(client, { id: own.id, accountTarget: { agentId: "other" } }, "cron.get"),
    ).resolves.toMatchObject({
      id: own.id,
      agentId: own.agentId,
      configRevision: revision,
      canManage: true,
      canUseOwnAccount: true,
    });
    await expect(
      rpc(
        client,
        {
          id: own.id,
          accountTarget: { agentId: "other", sessionTarget: "session:agent:main:private" },
        },
        "cron.get",
      ),
    ).resolves.toMatchObject({ id: own.id, canUseOwnAccount: false });
    await expect(
      rpc(client, { id: pending.id, accountTarget: { agentId: "other" } }, "cron.get"),
    ).resolves.toMatchObject({
      id: pending.id,
      pendingOwnerAuthorization: { canAuthorize: false },
    });
    await expect(
      rpc(client, {
        id: retarget.id,
        expectedConfigRevision: resolveCronJobConfigRevision(retarget),
        executionAccount: "self",
        patch: { agentId: "other" },
      }),
    ).resolves.toMatchObject({ agentId: "other" });
    expect(cron.getJob(retarget.id)?.operatorSource?.source).toMatchObject({
      agentId: "other",
      snapshot: { profileId },
    });
    context.getRuntimeConfig = () => cfg;
    setRuntimeConfigSnapshot(cfg);
    await expect(
      rpc(
        client,
        { id: own.id, accountTarget: { agentId: "other", sessionKey: "agent:main:private" } },
        "cron.get",
      ),
    ).resolves.toMatchObject({ id: own.id, canUseOwnAccount: false });
    await expectEligibility(true);
    const privateSessionKey = "agent:main:another-persons-draft";
    const privateOwner = expectDefined(
      roleClient("write", "private-conversation-owner").authenticatedUserProfile,
      "private conversation owner",
    ).profileId;
    await replaceSessionEntry(
      { sessionKey: privateSessionKey },
      {
        sessionId: "private-conversation-id",
        updatedAt: 1,
        visibility: "draft",
        createdActor: profileActor(privateOwner),
      },
    );
    const privateJob = await cron.add(
      {
        ...jobInput,
        name: "Pending authorization for a private conversation",
        owner: { agentId: "main", accountId: "default", sessionKey: privateSessionKey },
      },
      ownedBy("gateway-owner", source),
    );
    const privatePending = await cron.update(privateJob.id, { ownerProfileId: profileId });
    expect(privatePending).toMatchObject({
      enabled: false,
      ownerTransferPending: true,
      owner: { sessionKey: privateSessionKey },
    });
    await expect(rpc(client, { id: privateJob.id }, "cron.get")).resolves.toMatchObject({
      pendingOwnerAuthorization: { canAuthorize: false },
    });
    const before = await readJobs();
    const expectedConfigRevision = resolveCronJobConfigRevision(privatePending);
    for (const authorization of [
      { patch: { enabled: true } },
      { patch: {}, authorizeOwnerExecution: true },
    ]) {
      await expect(
        rpc(client, { id: privateJob.id, expectedConfigRevision, ...authorization }),
      ).rejects.toThrow("session is draft for this connection");
      expect(await readJobs()).toEqual(before);
    }
    const missingConversation = {
      sessionKey: "agent:main:removed-conversation",
      sessionId: "removed-conversation-id",
    };
    const missingParentJob = await cron.add(
      { ...jobInput, name: "Recovery with a removed parent" },
      { ...ownedBy(profileId, source), sourceConversation: missingConversation },
    );
    await expect(rpc(client, { id: missingParentJob.id }, "cron.get")).resolves.toMatchObject({
      canUseOwnAccount: true,
    });
    await rpc(client, {
      id: missingParentJob.id,
      expectedConfigRevision: resolveCronJobConfigRevision(missingParentJob),
      executionAccount: "self",
      patch: {},
    });
    const recovered = expectDefined(cron.getJob(missingParentJob.id), "recovered job");
    expect(recovered).toMatchObject({
      enabled: false,
      operatorSource: { source: { kind: "gateway", snapshot: { profileId } } },
      sourceConversation: missingConversation,
    });
    const occurrence = await admitScheduledOccurrence({
      cfg,
      job: recovered,
      agentId: "main",
      trigger: "cron",
    });
    try {
      expect(occurrence.pause).toEqual({
        reason: "removed",
        parentSessionKey: missingConversation.sessionKey,
      });
    } finally {
      occurrence.release();
    }
  });
});

it("checks saved sign-ins only for returned rows on cold and shared cron pages", async () => {
  await withSharedOwner(async ({ cron, source, context, stateDir }) => {
    const profileId = expectDefined(
      profileWriter("paged-account-owner").authenticatedUserProfile,
      "owner",
    ).profileId;
    const signIn = {
      context,
      config: context.getRuntimeConfig(),
      scopes: ["operator.read", "operator.write"],
    };
    const { snapshot } = await recoveryFixture(stateDir, profileId, {
      ...signIn,
      device: pairedOperator(),
    });
    const { client } = await recoveryFixture(stateDir, profileId, signIn);
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    client.connect = { ...client.connect, caps: [GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY] };
    if (snapshot.sourceIngress === "principal" || !snapshot.device) {
      throw new Error("Expected a paired-device sign-in");
    }
    const ids = [];
    for (let index = 0; index < 5; index++) {
      const job = await cron.add(
        { ...jobInput, name: "Paged account " + index },
        ownedBy(profileId, {
          ...source,
          snapshot: { ...snapshot, device: { ...snapshot.device, deviceId: "ended-" + index } },
        }),
      );
      ids.push(job.id);
    }
    const checks = vi.spyOn(await import("../cron-operator-source.js"), "readCronSourceRefusal");
    const cold = createPolicyFixture(context.cronStorePath);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      cold.cron.stop();
      await cold.scheduler.stop();
    });
    const readContext = { ...context, cron: cold.cron };
    expect(cold.cron.getLoadedJobs()).toBeUndefined();
    const list = vi.spyOn(cold.cron, "listPage");
    const read = async (query: string, offset = 0) => {
      checks.mockClear();
      const respond = vi.fn<RespondFn>();
      await dispatchSharedRead(
        expectDefined(cronHandlers["cron.list"], "list"),
        {
          req: { type: "req", method: "cron.list", id: "paged-read" },
          params: {
            includeDisabled: true,
            includeDeliveryPreviews: false,
            limit: 1,
            sortBy: "name",
            sortDir: "asc",
            query,
            offset,
          },
          client,
          context: readContext,
          hasCurrentClientAuthority: () => true,
          respond,
          isWebchatConnect: () => false,
        },
        { shareKey: cronListShareKey, shareMaxAgeMs: 5000, shareInvalidationEvents: ["cron"] },
        () => {},
      );
      return { page: respond.mock.calls[0]?.[1], checks: checks.mock.calls.length };
    };
    const work = [];
    for (let sample = 0; sample < 5; sample++) {
      const empty = await read("no rows " + sample);
      const repeatedEmpty = await read("no rows " + sample);
      const one = await read("paged account", sample);
      const repeatedOne = await read("paged account", sample);
      for (const result of [empty, repeatedEmpty]) {
        expect(result.page).toMatchObject({ jobs: [] });
      }
      for (const result of [one, repeatedOne]) {
        expect(result.page).toMatchObject({
          jobs: [{ id: ids[sample], canUseOwnAccount: true }],
        });
      }
      work.push([empty.checks, repeatedEmpty.checks, one.checks, repeatedOne.checks]);
    }
    expect(work).toEqual(Array.from({ length: 5 }, () => [0, 0, 1, 1]));
    expect(list).toHaveBeenCalledTimes(10);
  });
});

it("offers account recovery only after a member’s saved device sign-in ends", async () => {
  await withSharedOwner(async ({ cron, rpc, source, context, stateDir, readJobs }) => {
    const profileId = expectDefined(
      profileWriter("revoked-recovery-owner").authenticatedUserProfile,
      "owner",
    ).profileId;
    const signIn = {
      context,
      config: context.getRuntimeConfig(),
      scopes: ["operator.read", "operator.write"],
    };
    const { snapshot } = await recoveryFixture(stateDir, profileId, {
      ...signIn,
      device: pairedOperator(),
      sessionKey: "agent:main:old-member-device",
    });
    const { id } = await cron.add(jobInput, ownedBy(profileId, { ...source, snapshot }));
    const { client } = await recoveryFixture(stateDir, profileId, {
      ...signIn,
      sessionKey: "agent:main:new-member-sign-in",
    });
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    client.connect = { ...client.connect, caps: [GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY] };
    const expectEligibility = async (canUseOwnAccount: boolean) => {
      await expect(rpc(client, { id }, "cron.get")).resolves.toMatchObject({ canUseOwnAccount });
      await expect(rpc(client, { includeDisabled: true }, "cron.list")).resolves.toMatchObject({
        jobs: expect.arrayContaining([expect.objectContaining({ id, canUseOwnAccount })]),
      });
    };
    await expectEligibility(false);
    persistDevices(stateDir, [], "paired");
    await expectEligibility(true);
    const before = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === id),
      "automation",
    );
    await rpc(client, {
      id,
      expectedConfigRevision: resolveCronJobConfigRevision(before),
      executionAccount: "self",
      patch: {},
    });
    const saved = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === id),
      "recovered automation",
    );
    expect(saved).toMatchObject({
      enabled: false,
      ownerProfileId: profileId,
      operatorSource: { source: { kind: "gateway", snapshot: { profileId } } },
    });
    expect(saved.operatorSource?.source.snapshot.device).toBeUndefined();
    await expectEligibility(false);
  });
});

it("preserves an already-current administrator’s app grant on a control-only account save", async () => {
  await withSharedOwner(async ({ cron, rpc, admin, context, source, readJobs }) => {
    const connectionId = expectDefined(admin.connId, "administrator connection");
    context.getClientConnIds = (filter) => new Set(!filter || filter(admin) ? [connectionId] : []);
    const { authProfileId } = connectUserModelAccount({
      ownerProfileId: "gateway-owner",
      credential: { type: "api_key", provider: "fixture", key: "synthetic-account" },
      assertCurrent() {},
    });
    const model = `fixture/model@${authProfileId}`;
    const { id } = await cron.add(
      {
        ...jobInput,
        payload: { kind: "agentTurn", message: "Read the calendar", model, toolsAllow: [] },
      },
      {
        ...ownedBy("gateway-owner", source),
        captureRuntimeAuthority: () => ({
          version: 1,
          runtimeId: "fixture-runtime",
          namespace: "fixture-calendar",
          payload: { account: "previous-requester" },
        }),
      },
    );
    const stored = async () =>
      expectDefined(
        (await readJobs()).jobs.find((job) => job.id === id),
        "saved job",
      );
    const save = async (patch: Record<string, unknown>) =>
      rpc(admin, {
        id,
        expectedConfigRevision: resolveCronJobConfigRevision(await stored()),
        executionAccount: "self",
        patch,
      });
    await expect(rpc(admin, { id }, "cron.get")).resolves.toMatchObject({
      canUseOwnAccount: true,
    });
    await save({});
    const authorized = await stored();
    expect(authorized.payload).toMatchObject({ model });
    expect(authorized.runtimeAuthority).toBeUndefined();
    expect(authorized.runtimeAuthorityRecoveryRequired).toBe(true);
    const runtimeAuthority = {
      version: 1 as const,
      runtimeId: "fixture-runtime",
      namespace: "fixture-calendar",
      payload: { account: "current-requester" },
    };
    await cron.update(
      id,
      { payload: { kind: "agentTurn", toolsAllow: [] } },
      {
        operatorSource: authorized.operatorSource?.source,
        operatorSourceCaptured: true,
        operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(authorized),
        captureRuntimeAuthority: () => runtimeAuthority,
      },
    );
    const before = await stored();
    expect(before.runtimeAuthority).toEqual(runtimeAuthority);
    await expect(rpc(admin, { id }, "cron.get")).resolves.toMatchObject({
      canUseOwnAccount: false,
    });
    await expect(rpc(admin, { includeDisabled: true }, "cron.list")).resolves.toMatchObject({
      jobs: expect.arrayContaining([expect.objectContaining({ id, canUseOwnAccount: false })]),
    });
    await save({ displayName: "Calendar overview", description: "Team schedule", enabled: false });
    const after = await stored();
    expect(after).toMatchObject({
      name: before.name,
      displayName: "Calendar overview",
      description: "Team schedule",
      enabled: false,
      runtimeAuthority,
    });
    expect(after.runtimeAuthorityRecoveryRequired).toBeUndefined();
    expect(after.operatorSource?.source).toEqual(before.operatorSource?.source);
    await save({ payload: { kind: "agentTurn", message: "Change the calendar" } });
    const changed = await stored();
    expect(changed.runtimeAuthority).toBeUndefined();
    expect(changed.runtimeAuthorityRecoveryRequired).toBe(true);
  });
});

it.each([true, false])(
  "explicitly replaces automation execution authority enabled=%s",
  async (enabled) => {
    await withSharedOwner(async ({ cron, rpc, admin, writer, tokenAdmin, source, readJobs }) => {
      const runtimeAuthority = {
        version: 1 as const,
        runtimeId: "fixture-runtime",
        namespace: "fixture-calendar",
        payload: { account: "previous-requester" },
      };
      const { id } = await cron.add(
        {
          ...jobInput,
          enabled,
          payload: { kind: "agentTurn", message: "Original instructions", toolsAllow: [] },
        },
        { ...ownedBy("gateway-owner", source), captureRuntimeAuthority: () => runtimeAuthority },
      );
      const stored = async () =>
        expectDefined(
          (await readJobs()).jobs.find((job) => job.id === id),
          "saved job",
        );
      const before = await stored();
      await expect(rpc(admin, { id }, "cron.get")).resolves.toMatchObject({
        canUseOwnAccount: true,
      });
      await expect(rpc(writer, { id }, "cron.get")).resolves.toMatchObject({
        canUseOwnAccount: false,
      });
      await expect(rpc(tokenAdmin, { id }, "cron.get")).resolves.toMatchObject({
        canUseOwnAccount: false,
      });
      const request = {
        id,
        expectedConfigRevision: resolveCronJobConfigRevision(before),
        executionAccount: "self",
        patch: { payload: { kind: "agentTurn", message: "Reviewed instructions" } },
      };
      await expect(rpc(writer, request)).rejects.toThrow(/administrator/i);
      await expect(rpc(tokenAdmin, request)).rejects.toThrow(/administrator/i);
      await expect(rpc(admin, { ...request, expectedConfigRevision: undefined })).rejects.toThrow(
        /review/i,
      );
      await expect(
        rpc(admin, { ...request, patch: { ownerProfileId: "another-owner" } }),
      ).rejects.toThrow(/another owner/i);
      await expect(rpc(admin, { ...request, expectedConfigRevision: "stale" })).rejects.toThrow(
        /no longer matches/i,
      );
      expect(await stored()).toEqual(before);
      await expect(rpc(admin, request)).resolves.toMatchObject({
        id,
        enabled,
        reauthorizationRequired: true,
      });
      const after = await stored();
      expect(after).toMatchObject({
        id,
        enabled,
        schedule: before.schedule,
        ownerProfileId: "gateway-owner",
        payload: { kind: "agentTurn", message: "Reviewed instructions" },
        useTransferredOwnerAccount: true,
        runtimeAuthorityRecoveryRequired: true,
        operatorSource: { source: { kind: "gateway", snapshot: { profileId: "gateway-owner" } } },
      });
      expect(after.state.nextRunAtMs).toBe(before.state.nextRunAtMs);
      expect(after.runtimeAuthority).toBeUndefined();
      expect(after.pendingOwnerProfileId).toBeUndefined();
      expect(after.ownerTransferPending).toBeUndefined();
      expect(after.operatorSource?.executionRevision).toBe(
        resolveCronOperatorExecutionRevision(after),
      );
      const schedule = { kind: "every", everyMs: 86_400_000 } as const;
      await expect(
        rpc(admin, {
          ...request,
          expectedConfigRevision: resolveCronJobConfigRevision(after),
          patch: { enabled: !enabled, schedule },
        }),
      ).resolves.toMatchObject({ id, enabled: !enabled, schedule });
      const rescheduled = await stored();
      expect(rescheduled.operatorSource?.executionRevision).toBe(
        resolveCronOperatorExecutionRevision(rescheduled),
      );
    });
  },
);

it.each([
  ["agent", "declaration", "ownerless"],
  ["agent", "update", "ownerless"],
  ["direct", "declaration", "ownerless"],
  ["direct", "update", "ownerless"],
  ["agent", "declaration", "recorded conversation"],
  ["agent", "update", "recorded conversation"],
  ["agent", "update", "accountless own conversation"],
] as const)(
  "enforces stored requester ownership for a personal %s %s (%s)",
  async (surface, mutation, ownerKind) => {
    await withSharedOwner(async ({ cron, source, invoke, call, readJobs, stateDir, context }) => {
      const sameRecordedConversation = ownerKind === "accountless own conversation";
      const callerSessionKey = sameRecordedConversation
        ? "agent:main:discord:work:direct:owner"
        : "agent:main:other";
      const input: CronJobCreate = {
        ...jobInput,
        declarationKey: "private-main-reminder",
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "private reminder" },
        ...(ownerKind !== "ownerless"
          ? {
              owner: {
                agentId: "main",
                sessionKey: sameRecordedConversation ? callerSessionKey : "agent:main:owner",
                ...(sameRecordedConversation ? {} : { accountId: "default" }),
              },
            }
          : {}),
      };
      const { id } = await cron.add(input, ownedBy("gateway-owner", source));
      const before = expectDefined(
        (await readJobs()).jobs.find((job) => job.id === id),
        "victim job",
      );
      expect(before.owner).toEqual(input.owner);
      expect(before.scheduledToolPolicy).toBeUndefined();
      const other = profileWriter("other");
      const profileId = expectDefined(other.authenticatedUserProfile, "other profile").profileId;
      const operatorAuthority = sameRecordedConversation
        ? (
            await recoveryFixture(stateDir, profileId, {
              config: context.getRuntimeConfig(),
              context,
              scopes: ["operator.write"],
              sessionKey: callerSessionKey,
            })
          ).sourceAuthority
        : createTestOperatorAuthority({
            scopes: ["operator.write"],
            profileId,
            canonicalIdentity: { profileId },
          });
      const schedule = { kind: "every", everyMs: 120_000 } as const;
      const request = async (method: string, params: Record<string, unknown>) => {
        if (surface === "direct") {
          return call(other, method, params);
        }
        const { operationalRunInstance } = createTestAdmittedRunContext(`personal-${method}`);
        const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
        const scope = createCronCreatorAuthorityRunScope(
          operationalRunInstance.runId,
          { kind: "local" },
          undefined,
          undefined,
          undefined,
          undefined,
          { personalProfileId: profileId },
        );
        const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
        client.internal = {
          ...client.internal,
          operatorRunAuthority: operatorAuthority,
        };
        try {
          return await runWithCronCreatorAuthorityCapability(scope, async () => {
            const identity: AgentRuntimeIdentity = {
              kind: "agentRuntime",
              agentId: "main",
              sessionKey: callerSessionKey,
              ...(sameRecordedConversation ? { turnSourceAccountId: "work" } : {}),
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
              () => invoke(method, params, identity, undefined, client),
            );
          });
        } finally {
          revokeCronCreatorAuthorityRunScope(scope);
          releaseAgentRunDelegatedAuthority(authority);
        }
      };
      const response =
        mutation === "update"
          ? await request("cron.update", { id, patch: { schedule } })
          : await request("cron.add", { ...input, schedule });
      const createsOwnJob = mutation === "declaration" && surface === "agent";
      expect(response[0], response[2]?.message).toBe(createsOwnJob || sameRecordedConversation);
      if (mutation === "declaration" && surface === "direct") {
        expect(response[2]?.message).toBe("missing scope: operator.admin");
      }
      const after = (await readJobs()).jobs;
      if (sameRecordedConversation) {
        expect(after.find((job) => job.id === id)).toMatchObject({
          schedule,
          owner: before.owner,
          operatorSource: { source: before.operatorSource?.source },
        });
      } else {
        expect(after.find((job) => job.id === id)).toEqual(before);
      }
      expect(after.filter((job) => job.id !== id)).toHaveLength(createsOwnJob ? 1 : 0);
    });
  },
);

it.each(["resume", "reschedule", "declaration", "executable declaration"] as const)(
  "preserves channel app access except when execution changes through Gateway %s",
  async (operation) => {
    await withSharedOwner(async ({ cron, rpc, tokenAdmin, readJobs }) => {
      const owner = {
        agentId: "main",
        sessionKey: "agent:main:discord:group:ops",
        accountId: "work",
      };
      const input: CronJobCreate = {
        ...jobInput,
        declarationKey: "channel-app-grant",
        owner,
        payload: { kind: "agentTurn", message: "report", toolsAllow: ["message"] },
      };
      const runtimeAuthority = {
        version: 1 as const,
        runtimeId: "codex",
        namespace: "codex.apps",
        payload: { account: "channel-requester", apps: [{ id: "calendar" }] },
      };
      const { id } = await cron.add(input, {
        scheduledToolPolicy: createAccountCronScheduledToolPolicy({
          ownerSessionKey: owner.sessionKey,
          ownerAccountId: owner.accountId,
        }),
        toolsAllowProvenance: {
          version: 1,
          source: "authenticated-requester",
          channelRequester: {
            version: 1,
            channel: "discord",
            accountId: owner.accountId,
            senderId: "requester-a",
          },
        },
        captureRuntimeAuthority: () => runtimeAuthority,
      });
      expect(cron.getJob(id)?.operatorSource).toBeUndefined();
      const before = expectDefined(cron.getJob(id), "channel-backed job");
      if (operation === "resume" || operation === "reschedule") {
        await rpc(tokenAdmin, {
          id,
          patch:
            operation === "resume"
              ? { enabled: true }
              : { schedule: { kind: "every", everyMs: 120_000 } },
        });
      } else {
        await rpc(
          tokenAdmin,
          operation === "declaration"
            ? input
            : {
                ...input,
                payload: { kind: "agentTurn", message: "Updated report", toolsAllow: ["message"] },
              },
          "cron.add",
        );
      }
      const saved = expectDefined(
        (await readJobs()).jobs.find((job) => job.id === id),
        "saved channel-backed job",
      );
      if (operation === "executable declaration") {
        expect(saved.operatorSource?.source).toMatchObject({ kind: "gateway" });
        expect(saved.runtimeAuthority).toBeUndefined();
        expect(saved.runtimeAuthorityRecoveryRequired).toBe(true);
      } else {
        expect(saved.operatorSource).toBeUndefined();
        expect(saved.toolsAllowProvenance?.channelRequester).toEqual(
          before.toolsAllowProvenance?.channelRequester,
        );
        expect(saved.runtimeAuthority).toEqual(runtimeAuthority);
        expect(saved.runtimeAuthorityRecoveryRequired).toBeUndefined();
        expect(saved.enabled).toBe(operation === "resume");
        if (operation === "reschedule") {
          expect(saved.schedule).toMatchObject({ kind: "every", everyMs: 120_000 });
        } else {
          expect(saved.schedule).toEqual(before.schedule);
        }
      }
    });
  },
);

it.each<CronJobCreate["payload"]>([
  { kind: "script", script: "return {}", toolsAllow: [] },
  { kind: "systemEvent", text: "scheduled event" },
])("keeps explicit none delivery on passive main-session $kind edits", async (payload) => {
  await withSharedOwner(async ({ cron, rpc, tokenAdmin, source, readJobs }) => {
    const { id } = await cron.add(
      { ...jobInput, enabled: true, sessionTarget: "main", payload, delivery: { mode: "none" } },
      ownedBy("gateway-owner", source),
    );
    const before = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === id),
      "stored job",
    );
    expect(before.delivery).toEqual({ mode: "none" });
    for (const patch of [
      { enabled: false },
      { schedule: { kind: "every", everyMs: 7_200_000 } },
      { schedule: { kind: "every", everyMs: 10_800_000 }, delivery: { mode: "none" } },
    ] satisfies CronJobPatch[]) {
      await rpc(tokenAdmin, { id, patch });
      const saved = expectDefined(
        (await readJobs()).jobs.find((job) => job.id === id),
        "updated job",
      );
      expect(saved).toMatchObject(patch);
      expect(saved.delivery).toEqual(before.delivery);
      expect(saved.operatorSource?.source).toEqual(before.operatorSource?.source);
    }
  });
});

it("keeps persisted app authority when another administrator pauses a job", async () => {
  await withSharedOwner(async ({ cron, rpc, tokenAdmin, source, readJobs }) => {
    const runtimeAuthority = {
      version: 1 as const,
      runtimeId: "fixture-runtime",
      namespace: "fixture-calendar",
      payload: { account: "original-account", apps: [{ id: "calendar" }] },
    };
    const { id } = await cron.add(
      { ...jobInput, enabled: true },
      {
        ...ownedBy("gateway-owner", source),
        captureRuntimeAuthority: () => runtimeAuthority,
      },
    );
    cron.stop();
    await cron.start();
    const before = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === id),
      "stored job",
    );
    const decoded = {
      ...before,
      runtimeAuthority: expectDefined(
        normalizeCronRuntimeAuthority(before.runtimeAuthority),
        "decoded app authority",
      ),
    };
    const preview = await assertValidCronUpdatePatch({
      cfg: {},
      defaultAgentId: "main",
      currentJob: decoded,
      patch: { enabled: false },
    });
    expect(resolveCronExecutionChanges(decoded, preview).executionChanged).toBe(false);
    await rpc(tokenAdmin, { id, patch: { enabled: false } });
    const saved = expectDefined(
      (await readJobs()).jobs.find((job) => job.id === id),
      "paused job",
    );
    expect(saved.enabled).toBe(false);
    expect(saved.runtimeAuthority).toEqual(before.runtimeAuthority);
    expect(saved.runtimeAuthorityRecoveryRequired).toBeUndefined();
    expect(saved.operatorSource).toEqual(before.operatorSource);
  });
});

it.each([
  ["command", "command", commandJob.delivery],
  ["on-exit", "agentTurn", jobInput.delivery],
  ["stream", "agentTurn", jobInput.delivery],
  ["on-exit", "script", jobInput.delivery],
  ["stream", "script", jobInput.delivery],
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
            : payload === "script"
              ? { payload: { kind: payload, script: "return { wake: 'now' }" } }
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

it.each(["agentTurn", "systemEvent", "script"] as const)(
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
            : kind === "script"
              ? { payload: { kind, script: "return { wake: 'now' }" } }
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

it("clears a legacy account pin after applying the final caller exec target", async () => {
  await withSharedOwner(async ({ cron, context, source, invoke, readJobs, stateDir }) => {
    const sessionKey = "agent:main:main";
    const payload = {
      kind: "agentTurn" as const,
      message: "Read notes",
      model: "openai/gpt-5",
      toolsAllow: ["exec"],
    };
    const created = await cron.add(
      {
        ...jobInput,
        owner: { agentId: "main", sessionKey, accountId: "default" },
        payload,
      },
      {
        ...ownedBy("gateway-owner", source),
        scheduledToolPolicy: createAccountCronScheduledToolPolicy({
          ownerSessionKey: sessionKey,
          ownerAccountId: "default",
        }),
      },
    );
    const job = structuredClone(expectDefined(cron.getJob(created.id), "legacy pinned job"));
    job.inferenceBinding = { provider: "openai", profileId: "openai:work", source: "user" };
    job.operatorSource = { source, executionRevision: resolveCronOperatorExecutionRevision(job) };
    await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
    await cron.status();
    const { sourceAuthority } = await recoveryFixture(stateDir, "gateway-owner", {
      config: context.getRuntimeConfig(),
      context,
      sessionKey,
      openclawIdPrincipal: principal,
    });
    const { operationalRunInstance } = createTestAdmittedRunContext("legacy-pin-exec-target");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const scope = createCronCreatorAuthorityRunScope(
      operationalRunInstance.runId,
      { kind: "local" },
      { source: "operator" },
    );
    const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
    client.internal = { ...client.internal, operatorRunAuthority: sourceAuthority };
    try {
      const response = await runWithCronCreatorAuthorityCapability(scope, async () => {
        const identity: AgentRuntimeIdentity = {
          kind: "agentRuntime",
          agentId: "main",
          sessionKey,
          operationalRunInstance,
          delegatedAuthority: { kind: "local", ...authority },
          cronToolsAllowCapture: "final-executable-surface",
          cronExecToolTarget: { host: "gateway", ask: "always" },
          cronCreatorAuthorityGrant: mintCronCreatorAuthorityGrant(scope),
          cronManagementGrant: mintCronCreatorAuthorityGrant(scope, undefined, undefined, {
            method: "cron.update",
            authority,
          }),
        };
        return await withGatewayToolCallerIdentity(
          { ...identity, approvalAuthority: authority },
          () =>
            invoke("cron.update", { id: job.id, patch: { payload } }, identity, undefined, client),
        );
      });
      expect(response[0], response[2]?.message).toBe(true);
      const saved = expectDefined(
        (await readJobs()).jobs.find((item) => item.id === job.id),
        "saved job",
      );
      expect(saved.inferenceBinding).toBeUndefined();
      expect(saved.toolsAllowExecTarget).toEqual({ version: 1, host: "gateway", ask: "always" });
      expect(saved.operatorSource?.executionRevision).toBe(
        resolveCronOperatorExecutionRevision(saved),
      );
    } finally {
      revokeCronCreatorAuthorityRunScope(scope);
      releaseAgentRunDelegatedAuthority(authority);
    }
  });
});

it.each([
  "form echo",
  "model only",
  "model with schedule",
  "model with message",
  "CLI with schedule",
  "clear with schedule",
] as const)("preserves explicit legacy account selection for %s", async (mode) => {
  await withSharedOwner(async ({ cron, context, admin, rpc, readJobs, source }) => {
    const model = mode === "clear with schedule" ? undefined : "openai/gpt-5";
    const created = await cron.add(
      { ...jobInput, payload: { kind: "agentTurn", message: "Read notes", model } },
      ownedBy("gateway-owner", source),
    );
    const job = structuredClone(expectDefined(cron.getJob(created.id), "legacy pinned job"));
    job.inferenceBinding = { provider: "openai", profileId: "openai:work", source: "user" };
    job.operatorSource = {
      source,
      executionRevision: resolveCronOperatorExecutionRevision(job),
    };
    await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
    await cron.status();
    const client =
      mode === "CLI with schedule"
        ? {
            ...admin,
            connect: {
              ...admin.connect,
              client: {
                ...admin.connect.client,
                id: GATEWAY_CLIENT_NAMES.CLI,
                mode: GATEWAY_CLIENT_MODES.CLI,
              },
            },
          }
        : admin;
    const patch: CronJobPatch =
      mode === "form echo"
        ? { payload: job.payload, schedule: { kind: "every", everyMs: 7_200_000 } }
        : {
            payload: {
              kind: "agentTurn",
              model: model ?? null,
              ...(mode === "model with message" ? { message: "Read changed notes" } : {}),
            },
            ...(mode.endsWith("with schedule")
              ? { schedule: { kind: "every" as const, everyMs: 7_200_000 } }
              : {}),
          };
    await rpc(client, { id: job.id, patch });
    const saved = expectDefined((await readJobs()).jobs[0], "updated legacy job");
    expect(resolveCronLegacyPinnedProfileId(saved, "openai")).toBe(
      mode === "form echo" ? "openai:work" : undefined,
    );
    expect(saved.operatorSource).toBeDefined();
    expect(saved.operatorSource?.executionRevision).toBe(
      resolveCronOperatorExecutionRevision(saved),
    );
  });
});

it.each([false, true])(
  "honors plugin model selection without bypassing a saved requester (sealed=%s)",
  async (sealed) => {
    await withSharedOwner(async ({ cron, context, readJobs, source }) => {
      const job: CronStoredJob = {
        ...createCronJob({
          ...jobInput,
          payload: { kind: "agentTurn", message: "Read notes", model: "openai/gpt-5" },
        }),
        inferenceBinding: { provider: "openai", profileId: "openai:work", source: "user" },
      };
      if (sealed) {
        job.operatorSource = {
          source,
          executionRevision: resolveCronOperatorExecutionRevision(job),
        };
      }
      await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
      await cron.status();
      const before = await readJobs();
      const pluginCron = expectDefined(
        createPluginServiceCronGetter({
          getCron: () => cron,
          lease: createPluginRuntimeCapabilityLease("fixture plugin"),
          isStopping: () => false,
          pluginId: "fixture-plugin",
        })(),
        "plugin service cron",
      );
      const patch = {
        payload: { kind: "agentTurn", model: "openai/gpt-5" },
      };
      const update = pluginCron.update(job.id, patch);
      if (sealed) {
        await expect(update).rejects.toThrow("original requester");
        expect(await readJobs()).toEqual(before);
      } else {
        await update;
        expect(
          resolveCronLegacyPinnedProfileId((await readJobs()).jobs[0], "openai"),
        ).toBeUndefined();
      }
    });
  },
);

it("lets the owner pause a host job whose saved execution seal is stale", async () => {
  await withSharedOwner(async ({ context, call, readJobs, source }) => {
    const owner = profileWriter("owner");
    const ownerProfileId = expectDefined(owner.authenticatedUserProfile, "owner").profileId;
    const job: CronStoredJob = {
      ...createCronJob({ ...commandJob, enabled: true, ownerProfileId }),
      createdActor: profileActor(ownerProfileId),
      operatorSource: {
        source: { ...source, snapshot: { ...source.snapshot, profileId: ownerProfileId } },
        executionRevision: "stale",
      },
    };
    await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
    await context.cron.status();
    const result = await call(owner, "cron.update", { id: job.id, patch: { enabled: false } });
    expect(result[0], result[2]?.message).toBe(true);
    expect((await readJobs()).jobs[0]).toMatchObject({
      enabled: false,
      operatorSource: job.operatorSource,
    });
  });
});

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

it("requires the verified Shared owner to authorize a paused assignment", async () => {
  await withSharedOwner(async ({ cron, admin, tokenAdmin, rpc, readJobs }) => {
    const alice = profileWriter("pending-alice");
    const job = await cron.add(jobInput, {
      createdActor: profileActor(expectDefined(alice.authenticatedUserProfile, "owner").profileId),
    });
    await cron.update(job.id, { ownerProfileId: "gateway-owner" });
    const before = await readJobs();
    expect(before.jobs[0]).toMatchObject({ ownerTransferPending: true, enabled: false });
    const expectedConfigRevision = resolveCronJobConfigRevision(before.jobs[0]!);
    const authorize = {
      id: job.id,
      expectedConfigRevision,
      patch: {},
      authorizeOwnerExecution: true,
    };
    await expect(rpc(admin, { id: job.id }, "cron.get")).resolves.toMatchObject({
      pendingOwnerAuthorization: { canAuthorize: true },
    });
    await expect(rpc(tokenAdmin, { id: job.id }, "cron.get")).resolves.toMatchObject({
      pendingOwnerAuthorization: { canAuthorize: false },
    });
    await expect(rpc(tokenAdmin, authorize)).rejects.toThrow(/assigned owner/i);
    await expect(rpc(tokenAdmin, { id: job.id, patch: { enabled: true } })).rejects.toThrow(
      "new owner’s signed-in account",
    );
    expect(await readJobs()).toEqual(before);
    await rpc(admin, authorize);
    const saved = expectDefined((await readJobs()).jobs[0], "accepted Shared job");
    expect(saved).toMatchObject({
      enabled: false,
      useTransferredOwnerAccount: true,
      operatorSource: { source: { snapshot: { openclawIdPrincipal: { kind: "owner" } } } },
    });
    expect(saved.ownerTransferPending).toBeUndefined();
    await expect(rpc(admin, { id: job.id }, "cron.get")).resolves.not.toHaveProperty(
      "pendingOwnerAuthorization",
    );
    await rpc(admin, { id: job.id, patch: { enabled: true } });
    expect((await readJobs()).jobs[0]?.enabled).toBe(true);
  });
});

it.each(["enable", "instructions", "authorize historical enabled job"] as const)(
  "lets the assigned recipient replace a foreign parent source with %s",
  async (mode) => {
    await withSharedOwner(async ({ cron, context, stateDir, source, rpc, readJobs }) => {
      const writer = profileWriter("pending-recipient");
      const profileId = expectDefined(writer.authenticatedUserProfile, "recipient").profileId;
      const { client } = await recoveryFixture(stateDir, profileId, {
        context,
        config: context.getRuntimeConfig(),
      });
      client.internal = {
        ...client.internal,
        authenticatedControlUi: true,
        operatorAccessAuthority: null,
      };
      const job: CronStoredJob = {
        ...createCronJob({ ...jobInput, ownerProfileId: profileId }),
        enabled: mode === "authorize historical enabled job",
        ownerTransferPending: true,
      };
      job.operatorSource = {
        source: {
          version: 1,
          agentId: "main",
          sessionKey: "agent:main:old-parent",
          sourceRunId: "old-parent-bind",
          snapshot: source.snapshot,
        },
        executionRevision: resolveCronOperatorExecutionRevision(job),
      };
      await saveCronStore(context.cronStorePath, { version: 1, jobs: [job] });
      await cron.status();
      await rpc(client, {
        id: job.id,
        ...(mode === "authorize historical enabled job"
          ? {
              authorizeOwnerExecution: true,
              expectedConfigRevision: resolveCronJobConfigRevision(job),
            }
          : {}),
        patch:
          mode === "enable"
            ? { enabled: true }
            : mode === "instructions"
              ? { payload: { kind: "agentTurn", message: "Recipient's instructions" } }
              : {},
      });
      const saved = expectDefined((await readJobs()).jobs[0], "accepted recipient job");
      expect(saved).toMatchObject({
        ownerProfileId: profileId,
        enabled: mode === "enable",
        useTransferredOwnerAccount: true,
        operatorSource: { source: { kind: "gateway", snapshot: { profileId } } },
      });
      expect(saved.ownerTransferPending).toBeUndefined();
      expect(saved.operatorSource?.executionRevision).toBe(
        resolveCronOperatorExecutionRevision(saved),
      );
    });
  },
);

it.each(["owner only", "form echo"] as const)(
  "lets an administrator retire a former owner's pinned account during a paused handoff (%s)",
  async (mode) => {
    await withSharedOwner(async ({ cron, context, stateDir, source, admin, rpc, readJobs }) => {
      const original = expectDefined(profileWriter("former").authenticatedUserProfile, "former");
      const recipient = expectDefined(
        profileWriter("recipient").authenticatedUserProfile,
        "recipient",
      );
      const { snapshot } = await recoveryFixture(stateDir, original.profileId, {
        context,
        config: context.getRuntimeConfig(),
      });
      const pin = `personal:${original.profileId}:11111111-1111-1111-1111-111111111111`;
      const job = await cron.add(
        {
          ...jobInput,
          payload: {
            kind: "agentTurn",
            message: "Read notes",
            model: `fixture/model@${pin}`,
            fallbacks: [`fixture/fallback@${pin}`],
          },
        },
        ownedBy(original.profileId, { ...source, snapshot }),
      );
      const request = { id: job.id, expectedConfigRevision: resolveCronJobConfigRevision(job) };
      await expect(
        rpc(admin, {
          ...request,
          patch: {
            ownerProfileId: recipient.profileId,
            payload: { kind: "agentTurn", message: "Replacement instructions" },
          },
        }),
      ).rejects.toThrow(/original requester/);
      await rpc(admin, {
        ...request,
        patch: {
          ...(mode === "form echo" ? { name: job.name, enabled: false, payload: job.payload } : {}),
          ownerProfileId: recipient.profileId,
        },
      });
      const assigned = expectDefined((await readJobs()).jobs[0], "assigned job");
      expect(assigned).toMatchObject({
        ownerProfileId: recipient.profileId,
        ownerTransferPending: true,
        enabled: false,
        payload: { model: "fixture/model", fallbacks: ["fixture/fallback"], message: "Read notes" },
      });
      expect(assigned.operatorSource).toBeUndefined();
    });
  },
);

it("discards the previous account before validating a full-form administrator takeover", async () => {
  await withSharedOwner(async ({ cron, context, stateDir, source, admin, rpc, readJobs }) => {
    const original = expectDefined(profileWriter("former").authenticatedUserProfile, "former");
    const { snapshot } = await recoveryFixture(stateDir, original.profileId, {
      context,
      config: context.getRuntimeConfig(),
    });
    const pin = `personal:${original.profileId}:11111111-1111-1111-1111-111111111111`;
    const job = await cron.add(
      {
        ...jobInput,
        payload: {
          kind: "agentTurn",
          message: "Read notes",
          model: `fixture/model@${pin}`,
          fallbacks: [`fixture/fallback@${pin}`],
        },
      },
      ownedBy(original.profileId, { ...source, snapshot }),
    );
    await rpc(admin, {
      id: job.id,
      expectedConfigRevision: resolveCronJobConfigRevision(job),
      executionAccount: "self",
      patch: { name: job.name, enabled: false, payload: job.payload },
    });
    expect((await readJobs()).jobs[0]).toMatchObject({
      ownerProfileId: "gateway-owner",
      enabled: false,
      useTransferredOwnerAccount: true,
      payload: { model: "fixture/model", fallbacks: ["fixture/fallback"], message: "Read notes" },
      operatorSource: { source: { snapshot: { profileId: "gateway-owner" } } },
    });
  });
});

it("lets the original requester edit execution while assigning a paused job", async () => {
  await withSharedOwner(async ({ cron, context, stateDir, source, rpc, readJobs }) => {
    const original = expectDefined(profileWriter("former").authenticatedUserProfile, "former");
    const recipient = expectDefined(
      profileWriter("recipient").authenticatedUserProfile,
      "recipient",
    );
    const { client, snapshot } = await recoveryFixture(stateDir, original.profileId, {
      context,
      config: context.getRuntimeConfig(),
    });
    client.internal = {
      ...client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    const job = await cron.add(jobInput, ownedBy(original.profileId, { ...source, snapshot }));
    await rpc(client, {
      id: job.id,
      expectedConfigRevision: resolveCronJobConfigRevision(job),
      patch: {
        ownerProfileId: recipient.profileId,
        payload: { kind: "agentTurn", message: "Reviewed replacement" },
      },
    });
    const assigned = expectDefined((await readJobs()).jobs[0], "assigned job");
    expect(assigned).toMatchObject({
      ownerProfileId: recipient.profileId,
      enabled: false,
      ownerTransferPending: true,
      payload: { message: "Reviewed replacement" },
    });
    expect(assigned.operatorSource).toBeUndefined();
  });
});

it.each([
  ["script", false],
  ["command", false],
  ["stream", false],
  ["script", true],
  ["command", true],
] as const)(
  "authorizes a paused %s transfer through the receiving owner's permitted Gateway account (merged=%s)",
  async (kind, merged) => {
    await withSharedOwner(async ({ cron, context, stateDir, source, admin, rpc, readJobs }) => {
      const ownerProfileId = expectDefined(
        profileWriter("recipient").authenticatedUserProfile,
        "recipient",
      ).profileId;
      const recorded = merged
        ? expectDefined(profileWriter("former-recipient").authenticatedUserProfile, "old recipient")
            .profileId
        : ownerProfileId;
      const job = await cron.add(
        {
          ...jobInput,
          ...(kind === "stream"
            ? { schedule: { kind: "stream" as const, command: ["fixture-command"] } }
            : {
                payload:
                  kind === "script"
                    ? { kind, script: "return {}" }
                    : { kind, argv: ["fixture-command"] },
              }),
        },
        {
          ...ownedBy("gateway-owner", source),
          ...(kind === "stream" ? { streamOperatorSource: source.snapshot } : {}),
        },
      );
      await rpc(admin, { id: job.id, patch: { ownerProfileId: recorded } });
      if (merged) {
        await mergeCanonicalUserProfiles(recorded, ownerProfileId);
      }
      const pending = expectDefined((await readJobs()).jobs[0], "pending job");
      const authorize = {
        id: job.id,
        patch: {},
        expectedConfigRevision: resolveCronJobConfigRevision(pending),
        authorizeOwnerExecution: true,
      };
      const makeClient = async (scopes: string[]) => {
        const { client } = await recoveryFixture(stateDir, ownerProfileId, {
          context,
          config: context.getRuntimeConfig(),
          scopes,
        });
        client.internal = {
          ...client.internal,
          authenticatedControlUi: true,
          operatorAccessAuthority: null,
        };
        client.connect = {
          ...client.connect,
          caps: [...(client.connect.caps ?? []), GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY],
        };
        return client;
      };
      const writer = await makeClient(["operator.write"]);
      await expect(rpc(writer, { id: job.id }, "cron.get")).resolves.toMatchObject({
        pendingOwnerAuthorization: { canAuthorize: kind === "script" },
      });
      if (kind !== "script") {
        await expect(rpc(writer, authorize)).rejects.toThrow(/admin/i);
      }
      await expect(rpc(admin, authorize)).rejects.toThrow(/assigned owner/i);
      if (kind === "stream") {
        expect(pending.streamOperatorSource).toBeUndefined();
        expect(pending.operatorSource).toBeUndefined();
      }
      const recipient = kind === "script" ? writer : await makeClient(["operator.admin"]);
      await rpc(recipient, authorize);
      const saved = expectDefined((await readJobs()).jobs[0], "authorized job");
      expect(saved).toMatchObject({
        enabled: false,
        ownerProfileId,
        useTransferredOwnerAccount: true,
        operatorSource: { source: { snapshot: { profileId: ownerProfileId } } },
      });
      expect(saved.ownerTransferPending).toBeUndefined();
      if (kind === "stream") {
        expect(saved.streamOperatorSource).toBeUndefined();
        await rpc(recipient, { id: job.id, patch: { enabled: true } });
        expect((await readJobs()).jobs[0]).toMatchObject({
          enabled: true,
          streamOperatorSource: { profileId: ownerProfileId },
        });
      }
    });
  },
);

it("assigns paused system events to a personal profile and requires its execution authorization", async () => {
  await withSharedOwner(
    async ({ admin, tokenAdmin, context, stateDir, cron, call, rpc, readJobs }) => {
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
        await call(alice, "cron.update", {
          id: job.id,
          patch: { ownerProfileId: "gateway-owner" },
        }),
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
      const assigned = expectDefined((await readJobs()).jobs[0], "assigned reminder");
      expect(assigned).toMatchObject({
        ownerProfileId,
        enabled: false,
        payload: job.payload,
        ownerTransferPending: true,
      });
      expect(assigned.runtimeAuthorityRecoveryRequired).toBeUndefined();
      const { client: recipient } = await recoveryFixture(stateDir, ownerProfileId, {
        context,
        config: context.getRuntimeConfig(),
      });
      recipient.internal = {
        ...recipient.internal,
        authenticatedControlUi: true,
        operatorAccessAuthority: null,
      };
      recipient.connect = {
        ...recipient.connect,
        caps: [...(recipient.connect.caps ?? []), GATEWAY_CLIENT_CAPS.CRON_ACCOUNT_ELIGIBILITY],
      };
      const get = (client: GatewayClient) => rpc(client, { id: job.id }, "cron.get");
      await expect(get(admin)).resolves.toMatchObject({
        pendingOwnerAuthorization: { canAuthorize: false },
      });
      const read = await get(recipient);
      expect(read).toMatchObject({
        id: job.id,
        enabled: false,
        pendingOwnerAuthorization: { canAuthorize: true },
        reauthorizationRequired: false,
      });
      await expect(rpc(admin, { id: job.id, patch: { enabled: true } })).rejects.toThrow(
        "fresh execution authority",
      );
      const authorize = {
        id: job.id,
        expectedConfigRevision: resolveCronJobConfigRevision(assigned),
        patch: {},
        authorizeOwnerExecution: true,
      };
      await expect(rpc(admin, authorize)).rejects.toThrow(/assigned owner/i);
      await expect(
        rpc(recipient, { ...authorize, expectedConfigRevision: undefined }),
      ).rejects.toThrow(/review/i);
      await expect(
        rpc(recipient, { ...authorize, expectedConfigRevision: "stale" }),
      ).rejects.toThrow(/no longer matches/i);
      await expect(rpc(recipient, { ...authorize, patch: { enabled: true } })).rejects.toThrow(
        /separately/i,
      );
      expect((await readJobs()).jobs[0]).toEqual(assigned);
      await rpc(recipient, authorize);
      const accepted = expectDefined((await readJobs()).jobs[0], "authorized reminder");
      expect(accepted).toMatchObject({
        enabled: false,
        ownerProfileId,
        useTransferredOwnerAccount: true,
        operatorSource: { source: { snapshot: { profileId: ownerProfileId } } },
      });
      expect(accepted.ownerTransferPending).toBeUndefined();
      expect(accepted.runtimeAuthorityRecoveryRequired).toBeUndefined();
      await expect(get(recipient)).resolves.not.toHaveProperty("pendingOwnerAuthorization");
      await rpc(admin, { id: job.id, patch: { enabled: true } });
      expect((await readJobs()).jobs[0]?.enabled).toBe(true);
    },
  );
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
  hasCurrentClientAuthority?: () => boolean,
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
      hasCurrentClientAuthority,
      respond,
      isWebchatConnect: () => false,
    },
    { shareKey: cronListShareKey, shareMaxAgeMs: 5000, shareInvalidationEvents: ["cron"] },
    () => {},
  );
  return respond.mock.calls[0]?.[1];
}

it("negotiates account eligibility independently for each cron reader", async () => {
  await withSharedOwner(async ({ admin, writer, source, cron, context, call, rpc }) => {
    const job = await cron.add(jobInput, ownedBy("gateway-owner", source));
    const list = vi.spyOn(cron, "listPage");
    for (const previews of [true, false]) {
      for (const actor of [admin, writer]) {
        for (const supported of [true, false, true]) {
          const client = {
            ...actor,
            connect: {
              ...actor.connect,
              caps: supported ? ["cron-account-eligibility"] : [],
            },
          };
          const page = await sharedCronList(context, client, previews, () => true);
          const get = await rpc(client, { id: job.id }, "cron.get");
          expect(page).toMatchObject({ jobs: [{ id: job.id }] });
          expect(get).toMatchObject({ id: job.id });
          if (supported) {
            const expected = { canUseOwnAccount: actor === admin };
            expect(page).toMatchObject({ jobs: [expected] });
            expect(get).toMatchObject(expected);
          } else {
            expect(page).not.toHaveProperty("jobs.0.canUseOwnAccount");
            expect(get).not.toHaveProperty("canUseOwnAccount");
          }
        }
      }
    }
    expect(list).toHaveBeenCalledTimes(8);
    expect(await sharedCronList(context, admin, false)).toMatchObject({
      jobs: [{ canUseOwnAccount: false }],
    });
    expect((await call(admin, "cron.get", { id: job.id }))[1]).toMatchObject({
      canUseOwnAccount: false,
    });
    const compact = await call(admin, "cron.list", { compact: true, includeDisabled: true });
    expect(compact[1]).not.toHaveProperty("jobs.0.canUseOwnAccount");
  });
});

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
        canUseOwnAccount: true,
        pendingOwnerAuthorization: { canAuthorize: true },
        transferBlockedBySuspension: true,
      });
      expect(definition).not.toHaveProperty("transferBlockedBySuspension");
      expect(definition).not.toHaveProperty("canAcceptTransfer");
      expect(definition).not.toHaveProperty("canUseOwnAccount");
      expect(definition).not.toHaveProperty("pendingOwnerAuthorization");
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
      async ({
        admin,
        writer,
        tokenAdmin,
        source,
        context,
        stateDir,
        cron,
        rpc,
        readJobs,
        call,
      }) => {
        let alice = profileWriter("alex");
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
          await rpc(alice, { id, patch });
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
              return resolveCronJobConfigRevision(saved());
            };
            await edit({ ownerProfileId: aliceId });
            await expect(rpc(admin, request)).rejects.toThrow("save its full settings");
            await expect(rpc(tokenAdmin, request)).rejects.toThrow("save its full settings");
            const { client } = await recoveryFixture(stateDir, aliceId, {
              context,
              config: context.getRuntimeConfig(),
              scopes: ["operator.read", "operator.write"],
              sessionKey: "agent:main:renew-shared-offer",
            });
            client.internal = {
              ...client.internal,
              authenticatedControlUi: true,
              operatorAccessAuthority: null,
            };
            alice = client;
            request.expectedConfigRevision = await renewOffer();
            expect(request.expectedConfigRevision).not.toBe(revision);
            expect(saved().operatorSource?.source.snapshot.profileId).toBe(aliceId);
            const update = cron.updateWithPrecondition.bind(cron);
            vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
              await edit({ ownerProfileId: aliceId });
              expect(resolveCronJobConfigRevision(saved())).toBe(request.expectedConfigRevision);
              return update(...args);
            });
            await expect(rpc(admin, request)).rejects.toThrow();
            expect(saved().ownerProfileId).toBe(aliceId);
            request.expectedConfigRevision = await renewOffer();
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
      const { context, cron, scheduler, invoke } = createPolicyFixture(
        state.path("cron", "jobs.json"),
      );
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
        const createInChat = (original: SignIn, gatewaySource = false) =>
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
                ...(gatewaySource ? { kind: "gateway" as const } : { sessionKey }),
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
        const original = await signIn(ownerId, {
          sharedGeneration: "old-generation",
          scopes: ["operator.write"],
          sourceIngress: "internal",
        });
        const saved = await createInChat(original);
        const agentSaved = await createInChat(original);
        const gatewayLinked = await createInChat(original, true);
        const createDirect = () =>
          cron.add(
            { ...jobInput, enabled: true },
            ownedBy(ownerId, {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "direct-creation",
              snapshot: original.snapshot,
            }),
          );
        const direct = await createDirect();
        const agentDirect = await createDirect();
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
        const directSource = expectDefined(
          stored(direct.id).operatorSource,
          "direct source",
        ).source;
        expectDefined(await admit(direct.id), "original direct admission").release();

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
        await cron.update(agentSaved.id, { enabled: false });
        await cron.update(gatewayLinked.id, { enabled: false });

        const update = async (
          profileId: string,
          sharedGeneration: string | undefined,
          id = saved.id,
          sourceIngress?: "control-ui" | "internal",
          patch: CronJobPatch = { enabled: true },
        ) => {
          const { client } = await signIn(profileId, { sharedGeneration, sourceIngress });
          client.internal = { ...client.internal, operatorAccessAuthority: null };
          const device = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
          try {
            await dispatchGatewayRequestInProcess(
              "cron.update",
              { id, patch },
              { client, context, hasCurrentClientAuthority: device.isCurrent },
            );
          } finally {
            device.release();
          }
        };
        await update(profile("other-admin"), "new-generation");
        expect(stored().operatorSource?.source).toEqual(source);
        await update(ownerId, undefined);
        expect(stored().operatorSource?.source).toEqual(source);
        await expect.soft(admit()).rejects.toThrow("OpenClaw's sign-in token or password changed");

        await update(ownerId, "new-generation", direct.id, "control-ui", {
          enabled: true,
          description: "Updated description",
        });
        expect(stored(direct.id)).toMatchObject({
          description: "Updated description",
          enabled: true,
          operatorSource: { source: directSource },
        });
        await expect(admit(direct.id)).rejects.toThrow(
          "OpenClaw's sign-in token or password changed",
        );
        await update(ownerId, "new-generation", direct.id, "internal", {
          schedule: { kind: "every", everyMs: 7200000 },
        });
        expect(stored(direct.id)).toMatchObject({
          enabled: true,
          operatorSource: { source: directSource },
        });
        await expect(admit(direct.id)).rejects.toThrow(
          "OpenClaw's sign-in token or password changed",
        );
        await cron.update(direct.id, { enabled: false });
        await update(profile("other-admin"), "new-generation", direct.id);
        await update(ownerId, undefined, direct.id, "internal");
        expect(stored(direct.id).operatorSource?.source).toEqual(directSource);
        await expect(admit(direct.id)).rejects.toThrow(
          "OpenClaw's sign-in token or password changed",
        );
        await cron.update(direct.id, { enabled: false });
        await update(ownerId, "new-generation", direct.id, "control-ui", {
          enabled: true,
          schedule: { kind: "every", everyMs: 10800000 },
        });
        expect(stored(direct.id)).toMatchObject({
          enabled: true,
          schedule: { kind: "every", everyMs: 10800000 },
        });
        const renewedDirect = expectDefined(await admit(direct.id), "renewed direct admission");
        expect(renewedDirect.authority.scopes).toEqual(["operator.write"]);
        renewedDirect.release();
        expect(stored(direct.id).operatorSource?.source).toMatchObject({
          kind: "gateway",
          sourceRunId: "direct-creation",
          snapshot: {
            profileId: ownerId,
            sourceIngress: "internal",
            sharedGeneration: "new-generation",
          },
        });

        await update(ownerId, "new-generation");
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

        const { sourceAuthority } = await signIn(ownerId, {
          sharedGeneration: "new-generation",
          sourceIngress: "internal",
        });
        const toolClient = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
        toolClient.internal = { ...toolClient.internal, operatorRunAuthority: sourceAuthority };
        const enableFrom = async (id: string, callerSessionKey: string, accountId?: string) => {
          const { operationalRunInstance } = createTestAdmittedRunContext(
            `renew-${id}-${callerSessionKey}`,
          );
          const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
          const scope = createCronCreatorAuthorityRunScope(
            operationalRunInstance.runId,
            { kind: "local" },
            { source: "operator" },
          );
          try {
            return await runWithCronCreatorAuthorityCapability(scope, async () => {
              const identity: AgentRuntimeIdentity = {
                kind: "agentRuntime",
                agentId: "main",
                sessionKey: callerSessionKey,
                turnSourceAccountId: accountId,
                operationalRunInstance,
                delegatedAuthority: { kind: "local", ...authority },
                cronCreatorAuthorityGrant: mintCronCreatorAuthorityGrant(
                  scope,
                  undefined,
                  undefined,
                  undefined,
                  "requester",
                ),
                cronManagementGrant: mintCronCreatorAuthorityGrant(scope, undefined, undefined, {
                  method: "cron.update",
                  authority,
                }),
              };
              return await withGatewayToolCallerIdentity(
                { ...identity, approvalAuthority: authority },
                () =>
                  invoke(
                    "cron.update",
                    { id, patch: { enabled: true } },
                    identity,
                    undefined,
                    toolClient,
                  ),
              );
            });
          } finally {
            revokeCronCreatorAuthorityRunScope(scope);
            releaseAgentRunDelegatedAuthority(authority);
          }
        };
        const otherSession = "agent:main:another-owner-conversation";
        const unrelated = await enableFrom(agentSaved.id, otherSession);
        expect(unrelated[0], unrelated[2]?.message).toBe(true);
        await expect(admit(agentSaved.id)).rejects.toThrow(
          "OpenClaw's sign-in token or password changed",
        );
        for (const [session, account] of [
          [otherSession, "default"],
          [sessionKey, "work"],
        ] as const) {
          const unrelatedGateway = await enableFrom(gatewayLinked.id, session, account);
          expect(unrelatedGateway[0], unrelatedGateway[2]?.message).toBe(true);
          await expect(admit(gatewayLinked.id)).rejects.toThrow(
            "OpenClaw's sign-in token or password changed",
          );
        }
        const fromParent = await enableFrom(gatewayLinked.id, sessionKey);
        expect(fromParent[0], fromParent[2]?.message).toBe(true);
        const renewedLinked = expectDefined(
          await admit(gatewayLinked.id),
          "linked Gateway renewal",
        );
        expect(renewedLinked.authority.scopes).toEqual(["operator.write"]);
        renewedLinked.release();
        expect(stored(gatewayLinked.id).operatorSource?.source).toMatchObject({
          kind: "gateway",
          sourceRunId: "creation",
          snapshot: { profileId: ownerId, sharedGeneration: "new-generation" },
        });
        const independent = await enableFrom(agentDirect.id, otherSession);
        expect(independent[0], independent[2]?.message).toBe(true);
        const renewedIndependent = expectDefined(
          await admit(agentDirect.id),
          "independent renewal",
        );
        expect(renewedIndependent.authority.scopes).toEqual(["operator.write"]);
        renewedIndependent.release();
        expect(stored(agentDirect.id).operatorSource?.source).toMatchObject({
          kind: "gateway",
          sourceRunId: "direct-creation",
          snapshot: { profileId: ownerId, sharedGeneration: "new-generation" },
        });
        const response = await enableFrom(agentSaved.id, sessionKey);
        expect(response[0], response[2]?.message).toBe(true);
        const renewedAgentJob = expectDefined(await admit(agentSaved.id), "agent renewal");
        expect(renewedAgentJob.authority.scopes).toEqual(["operator.write"]);
        renewedAgentJob.release();
        expect(stored(agentSaved.id).operatorSource?.source).toMatchObject({
          sessionKey,
          sourceRunId: "creation",
          snapshot: { profileId: ownerId, sharedGeneration: "new-generation" },
        });

        expectDefined(await admit(removedDevice.id), "paired device admission").release();
        await expect(admit(removedDeviceAndSecret.id)).rejects.toThrow(
          "OpenClaw's sign-in token or password changed",
        );
        persistDevices(state.stateDir, [], "paired");
        for (const { id } of [removedDevice, removedDeviceAndSecret]) {
          await expect(admit(id)).rejects.toThrow("operator authority");
          await cron.update(id, { enabled: false });
          await update(ownerId, "new-generation", id);
          await expect(admit(id)).rejects.toThrow("operator authority");
        }
      } finally {
        cron.stop();
        await scheduler.stop();
      }
    },
  );
});
