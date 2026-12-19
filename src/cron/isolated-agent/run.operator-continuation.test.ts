import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { readAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { createOpenClawCodingToolsAsync } from "../../agents/agent-tools.js";
import { withPreparedEmbeddedGatewayTools } from "../../agents/embedded-agent-runner/run/attempt-gateway-tools.js";
import { applyEmbeddedToolGrant } from "../../agents/embedded-agent-runner/run/attempt-tool-grant.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { createOpenClawOnlyToolConstructionPlan } from "../../agents/test-helpers/tool-construction-plan.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import * as publicationIdentity from "../../gateway/github-publication-availability.js";
import * as publicationTransport from "../../gateway/github-publication-git-transport.js";
import { createGitHubPublicationCoordinator } from "../../gateway/github-publication.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { cronHandlers } from "../../gateway/server-methods/cron.js";
import {
  admission,
  cron as creatorCron,
  createCronFixture,
  inRun,
  SESSION,
  SESSION_ID,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import { createWorkerSessionPlacementStore } from "../../gateway/worker-environments/placement-store.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getPluginRegistryState } from "../../plugins/runtime-state.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { toolGrantNames } from "../../shared/tool-grant.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createGatewaySchedulerClock } from "../../test-utils/gateway-scheduler-clock.js";
import type { CronEvent } from "../service.js";
import { resolveCronRequesterExecutionRevision } from "../service/jobs-tool-policy.js";
import { onTimer } from "../service/timer.test-support.js";
import { saveCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { updateCronRuntimeRow } from "../store/row-codec.js";
import {
  installOperatorRunFixture,
  withCreatorAutomations,
} from "./run.authority-fixture.test-support.js";
import { prepareAuthorityConfig } from "./run.authority.test-support.js";
import {
  createOperatorContinuationService,
  prepareContinuationRoleConfig,
  publication,
  publicationCommandResult,
} from "./run.operator-continuation.test-support.js";
import {
  prepareContinuationClient,
  PRINCIPAL_POLICY_CASES,
  isPrincipalPolicyScenario,
  preparePrincipalPolicyChange,
  principalGatewayPolicy,
  captureRealIngressOperator,
  expectRetryableOriginalOneShot,
  principalRecoveryFixture,
  registerScheduledPrincipalFixture,
  prepareRestartBeforeScheduling,
} from "./run.operator-restart.test-support.js";
import { loadRunCronIsolatedAgentTurn, runEmbeddedAgentMock } from "./run.test-harness.js";

const sessionRunner = vi.hoisted(() => ({
  runEmbedded: vi.fn<typeof import("../../agents/embedded-agent-runner/run.js").runEmbeddedAgent>(),
}));
// mock-isolation: Only model execution is synthetic; scheduled admission and publication stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: sessionRunner.runEmbedded,
}));

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);
const accessor = await installOperatorRunFixture("scheduled-operator@example.test", () => {
  sessionRunner.runEmbedded
    .mockReset()
    .mockImplementation((params) => runEmbeddedAgentMock(params));
});

it.each([
  "operator",
  "write-scoped operator",
  "cron-scoped operator",
  "self removal",
  "self removal then role revoked during merge",
  "self removal then session replaced during merge",
  "paused force run",
  "restart",
  "principal reload",
  ...PRINCIPAL_POLICY_CASES,
  "principal owner unavailable",
  "principal store unavailable",
  "restart before scheduling",
  "restart before scheduling revoked ingress",
  "restart before scheduling without source",
  "principal ingress revoked",
  "principal ingress replaced",
  "principal role revoked",
  "principal access revoked",
  "guest",
  "legacy attribution",
  "foreign target",
  "member foreign target",
  "current tool deny",
  "role revoked",
  "role definition edited",
  "role revoked during merge",
  "session edited",
  "session replaced",
  "queued owner payload edit",
  "queued manager rename",
  "owner capture races manager payload",
  "recurring trigger reload",
] as const)("scheduled continuation preserves the %s boundary", async (scenario) => {
  const restartBeforeScheduling = scenario.startsWith("restart before scheduling");
  const principalSource = scenario.startsWith("principal") || restartBeforeScheduling;
  const unavailableSource =
    scenario === "principal owner unavailable" || scenario === "principal store unavailable";
  const personPolicySource = isPrincipalPolicyScenario(scenario);
  const personPolicyRemoved = personPolicySource && scenario.endsWith("before restore");
  const realPrincipal = principalSource;
  let restoreIngressOwner: (() => void) | undefined;
  let releaseIngressOwner: (() => void) | undefined;
  const roleRevoked = scenario === "role revoked" || scenario === "principal role revoked";
  const restarting = scenario === "restart";
  const ownerEdit = scenario === "queued owner payload edit";
  const managerRename = scenario === "queued manager rename";
  const captureRace = scenario === "owner capture races manager payload";
  const queuedEdit = ownerEdit || managerRename || captureRace;
  const recurring = scenario === "recurring trigger reload";
  const memberForeign = scenario === "member foreign target";
  const foreignTarget = scenario === "foreign target" || memberForeign;
  const selfRemoving = scenario.startsWith("self removal");
  const roleRevokedDuringMerge =
    scenario === "role revoked during merge" ||
    scenario === "self removal then role revoked during merge";
  const roleDefinitionEdited = scenario === "role definition edited";
  const rolePolicySource = roleRevoked || roleRevokedDuringMerge || roleDefinitionEdited;
  const scopedOperator =
    scenario === "write-scoped operator" || scenario === "cron-scoped operator";
  const config = await prepareAuthorityConfig({
    tools: { allow: [AUTOMATIONS_TOOL_NAME, "github_publish"] },
    ...(realPrincipal ? { gateway: principalGatewayPolicy(personPolicySource) } : {}),
    ...(recurring ? { cron: { triggers: { enabled: true } } } : {}),
  });
  prepareContinuationRoleConfig(config, (rolePolicySource || memberForeign) && !realPrincipal);
  const fixture = createCronFixture(undefined, config);
  const { context } = fixture;
  const resolveGatewayContext = () => context;
  context.resolveGatewayContext = resolveGatewayContext;
  const profile = ensureProfileForEmail("scheduled-operator@example.test");
  if (realPrincipal || rolePolicySource || memberForeign) {
    await setCanonicalUserProfileRole(profile.id, "writer");
  }
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  const { client, revokePersonPolicy } = prepareContinuationClient({
    config,
    context,
    profileId: profile.id,
    scenario,
  });
  const target = {
    agentId: "main",
    sessionKey: SESSION,
    sessionId: SESSION_ID,
    storePath: path.join(stateDir, "agents", "main", "sessions", "sessions.json"),
  };
  const entry: InternalSessionEntry = {
    sessionId: SESSION_ID,
    updatedAt: 1,
    lifecycleRevision: "original-lifecycle",
    parentSessionKey: "agent:main:main",
    spawnDepth: 0,
    createdActor: { type: "human", source: "profile", id: profile.id },
    status: "done",
    abortedLastRun: false,
  };
  await accessor.replaceSessionEntry(target, entry);
  if (restartBeforeScheduling) {
    expect((await readSessionEntryReadOnlyInWorker(target))?.createdActor?.id).toBe(profile.id);
  }
  const captureAuthority = async () =>
    expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client,
        context,
        sourceAuthority: null,
      }),
      "fresh authenticated operator source",
    );
  const original =
    scenario === "legacy attribution"
      ? undefined
      : realPrincipal
        ? await captureRealIngressOperator({
            context,
            config,
            profileId: profile.id,
            scopes: client.connect.scopes ?? [],
          })
        : await captureAuthority();
  const foreignKey = "agent:main:dashboard:foreign-continuation";
  if (foreignTarget) {
    replaceSessionEntrySync(
      { sessionKey: foreignKey },
      {
        sessionId: "foreign-session",
        lifecycleRevision: "foreign",
        updatedAt: Date.now(),
        createdActor: { type: "human", source: "profile", id: "foreign-profile" },
      },
    );
  }
  const targetKey = foreignTarget ? foreignKey : SESSION;
  const clock = createGatewaySchedulerClock(Date.now());
  const toolDefaults = {
    config,
    agentId: "main",
    sessionKey: SESSION,
    sessionId: SESSION_ID,
    workspaceDir: stateDir,
    githubPublicationAvailable: true,
  };
  const gatewayToolDefaults = {
    agentId: "main",
    sessionKey: SESSION,
    sessionId: SESSION_ID,
    agentHarnessId: "openclaw",
  } as const;
  const creatorReady = createDeferredCore();
  const updateCreator = createDeferredCore();
  const creatorUpdated = createDeferredCore();
  const releaseCreator = createDeferredCore();
  if (scenario === "principal access revoked" && original) {
    original.authority = principalRecoveryFixture(
      original.authority,
      scenario === "principal access revoked",
    );
  }
  if (restartBeforeScheduling) {
    expect(config.gateway?.roles).toBeDefined();
    const proceed = await prepareRestartBeforeScheduling({
      original: expectDefined(original, "initiating authenticated turn"),
      target,
      context,
      profile,
      readJobs: fixture.read,
      revoked: scenario === "restart before scheduling revoked ingress",
      sourceLess: scenario === "restart before scheduling without source",
    });
    if (!proceed) {
      creatorCron.stop();
      await creatorCron.waitForIdle();
      return;
    }
  }
  let creation: Promise<unknown> | undefined;
  let releaseAccessPolicy: (() => void) | undefined;
  let managerAttempts = 0;
  let ownerUpdateIntercepted = false;
  const managerUpdate = async (patch: Record<string, unknown>) => {
    managerAttempts++;
    const stored = expectDefined((await fixture.read())[0], "manager target");
    const originalSource = structuredClone(expectDefined(stored.operatorSource, "original source"));
    const respond = vi.fn();
    await expectDefined(
      cronHandlers["cron.update"],
      "cron update handler",
    )({
      req: { type: "req", id: "manager-update", method: "cron.update" },
      params: { jobId: stored.id, patch },
      client: createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] }),
      context,
      isWebchatConnect: () => false,
      respond,
    });
    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringMatching(/authenticated (source|requester authority)/i),
      }),
    );
    const unchanged = expectDefined((await fixture.read())[0], "job after denied manager edit");
    expect(unchanged.name).toBe(stored.name);
    expect(unchanged.payload).toEqual(stored.payload);
    expect(unchanged.operatorSource).toEqual(originalSource);
    expect(unchanged.scheduledToolPolicy).toEqual(stored.scheduledToolPolicy);
    expect(unchanged.toolsAllowProvenance).toEqual(stored.toolsAllowProvenance);
  };
  try {
    const createRun = () =>
      withCreatorAutomations(
        {
          config,
          context,
          runId: "operator-creates-continuation",
          admitted: original ? admission("operator-creates-continuation", client) : undefined,
          operatorAuthority: original?.authority,
          senderIsOwner: !scopedOperator,
          githubPublicationAvailable: true,
          beforeCreate: () => expectDefined(getGatewayToolCallerIdentity(), "creator caller"),
        },
        async (automations) => {
          await automations.execute("schedule-continuation", {
            action: "add",
            job: {
              name: "Finish authorized landing",
              enabled: scenario !== "paused force run",
              schedule:
                recurring || roleRevoked || roleRevokedDuringMerge
                  ? { kind: "every", everyMs: 180_000 }
                  : {
                      kind: "at",
                      // The tool validates against wall time while the scheduler clock is paused.
                      // The test advances directly to nextRunAtMs after creation.
                      at: new Date(
                        Math.max(clock.clock.now(), Date.now()) + 10 * 60_000,
                      ).toISOString(),
                    },
              ...(recurring
                ? { trigger: { script: 'return { fire: true, message: "CI passed" };' } }
                : {}),
              sessionTarget: "session:" + targetKey,
              payload: {
                kind: "agentTurn",
                message: "Inspect and land the reviewed PR",
                toolsAllow:
                  ownerEdit || selfRemoving
                    ? ["github_publish", AUTOMATIONS_TOOL_NAME]
                    : ["github_publish"],
              },
              delivery: { mode: "none" },
              deleteAfterRun: false,
            },
          });
          if (queuedEdit) {
            const created = expectDefined((await fixture.read())[0], "created continuation");
            creatorReady.resolve();
            await updateCreator.promise;
            if (!managerRename) {
              await automations.execute("refresh-continuation", {
                action: "update",
                jobId: created.id,
                job: captureRace
                  ? { description: "Owner metadata refresh" }
                  : {
                      name: "Refreshed authorized landing",
                      payload: {
                        kind: "agentTurn",
                        message: "Land the refreshed reviewed PR",
                      },
                    },
              });
            }
            creatorUpdated.resolve();
            await releaseCreator.promise;
          }
        },
      );
    const create = () => (queuedEdit ? withSessionTurn(target, () => createRun()) : createRun());
    if (original) {
      creation = withPluginRuntimeGatewayRequestScope(
        {
          client,
          context,
          isWebchatConnect: () => false,
        },
        create,
      );
      if (scenario === "guest") {
        await expect(creation).rejects.toThrow("missing scope: operator.admin");
        expect(await fixture.read()).toEqual([]);
        return;
      }
      if (queuedEdit) {
        await Promise.race([creatorReady.promise, creation]);
      } else {
        await creation;
      }
    } else {
      await create();
    }
  } finally {
    if (!queuedEdit) {
      original?.release();
      fixture.context.cron.stop();
      await creatorCron.waitForIdle();
    }
  }
  if (principalSource) {
    if (scenario === "principal access revoked") {
      const registry = expectDefined(
        getPluginRegistryState()?.activeRegistry,
        "live access policy registry",
      );
      const previousPolicies = [...registry.gatewayAccessPolicies];
      releaseAccessPolicy = () => {
        registry.gatewayAccessPolicies = previousPolicies;
      };
      registry.gatewayAccessPolicies.push({
        pluginId: "principal-access",
        source: "test",
        policy: { authorize: () => undefined, resume: () => undefined },
      });
    }
    const recovery = registerScheduledPrincipalFixture({
      context,
      profileId: profile.id,
      scopes: client.connect.scopes ?? [],
      state:
        scenario === "principal owner unavailable"
          ? "owner-unavailable"
          : scenario === "principal store unavailable"
            ? "store-unavailable"
            : scenario === "principal ingress revoked"
              ? "revoked"
              : scenario === "principal ingress replaced"
                ? "replaced"
                : "current",
    });
    restoreIngressOwner = recovery.restore;
    releaseIngressOwner = recovery.release;
  }
  await preparePrincipalPolicyChange(scenario, revokePersonPolicy);
  const job = expectDefined((await fixture.read())[0], "durably stored continuation");
  if (scopedOperator) {
    expect(job.operatorSource?.source.snapshot.scopes).toEqual(client.connect.scopes);
  }
  if (scenario === "foreign target") {
    expect(job.operatorSource).toBeUndefined();
  }
  if (scenario === "current tool deny") {
    config.tools = { ...config.tools, deny: ["github_publish"] };
    setRuntimeConfigSnapshot(config);
  } else if (roleRevoked) {
    await setCanonicalUserProfileRole(profile.id, "blocked");
  } else if (memberForeign) {
    config.gateway!.roles!.definitions.member = {
      scopes: ["operator.read", "operator.write"],
      agents: "*",
      sessions: { others: "none" },
    };
    setRuntimeConfigSnapshot(config);
    await setCanonicalUserProfileRole(profile.id, "member");
  } else if (roleDefinitionEdited) {
    config.gateway!.roles!.definitions.writer!.agents = ["main"];
    setRuntimeConfigSnapshot(config);
  } else if (scenario === "session edited" || scenario === "session replaced") {
    await accessor.replaceSessionEntry(target, {
      ...entry,
      sessionId: "replacement-session",
      ...(scenario === "session replaced" ? { lifecycleRevision: "replacement" } : {}),
    });
  }

  const coordinator = createGitHubPublicationCoordinator({
    placements: createWorkerSessionPlacementStore(),
    getCommittedRuntimeConfig: () => config,
  });
  context.githubPublicationService = coordinator;
  const sharedPublication = vi
    .spyOn(coordinator, "latestShared")
    .mockResolvedValue({ result: publication, confirmation: null });
  vi.spyOn(publicationIdentity, "prepareCurrentGitHubPublicationIdentity").mockResolvedValue({
    source: "agent-override",
    account: { accountId: 42, login: "roboclaw-bot", avatarUrl: null },
    env: {},
  });
  vi.spyOn(publicationIdentity, "matchesCurrentGitHubPublicationIdentity").mockReturnValue(true);
  let merged = false;
  let reads = 0;
  const writes: unknown[] = [];
  vi.spyOn(publicationTransport, "runPublicationCommand").mockImplementation(
    async (argv, options) => {
      options?.beforeRun?.();
      if (selfRemoving) {
        expect(context.cron.getJob(job.id)).toBeUndefined();
      }
      if (argv.includes("PUT") && argv.includes("repos/fixture/repository/pulls/7/merge")) {
        writes.push(JSON.parse(String(options?.input)));
        merged = true;
      } else {
        expect(argv).toContain("GET");
        expect(argv).toContain("repos/fixture/repository/pulls/7");
        reads++;
        if (reads === 2) {
          if (
            scenario === "role revoked during merge" ||
            scenario === "self removal then role revoked during merge"
          ) {
            await setCanonicalUserProfileRole(profile.id, "blocked");
          } else if (scenario === "self removal then session replaced during merge") {
            await accessor.replaceSessionEntry(target, {
              ...expectDefined(accessor.loadSessionEntry(target), "active session"),
              sessionId: "replacement-session",
              lifecycleRevision: "replacement",
            });
          }
        }
      }
      return publicationCommandResult(merged);
    },
  );
  const restartEntered = createDeferredCore();
  const restartContinue = createDeferredCore();
  let entered = 0;
  let modelAdmissions = 0;
  let offered: unknown;
  let admittedOperator = false;
  const results: unknown[] = [];
  let rejected: string | undefined;
  let nextCheckDefinition: string | undefined;
  runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
    entered++;
    if (ownerEdit || recurring || managerRename || captureRace) {
      expect(params.prompt).toContain(
        ownerEdit
          ? "Land the refreshed reviewed PR"
          : recurring
            ? "CI passed"
            : "Inspect and land the reviewed PR",
      );
      if (managerRename || captureRace) {
        expect(params.prompt).not.toContain("Manager-authored instructions");
        expect(params.prompt).not.toContain("Manager replacement payload");
      }
    }
    const admitted = await expectDefined(params.preparedRunAdmission, "scheduled admission").admit(
      "gateway",
      params.runId,
    );
    modelAdmissions++;
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    await params.onExecutionStarted?.({ lifecycleGeneration });
    params.onExecutionPhase?.({ phase: "model_call_started" });
    await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
    if (restarting && entered === 1) {
      expect(params.toolsAllow).toEqual(["github_publish"]);
      const recorder = expectDefined(params.userTurnTranscriptRecorder, "cron transcript owner");
      expect(await recorder.persistApproved()).toBeDefined();
      restartEntered.resolve();
      await restartContinue.promise;
      throw createAgentRunRestartAbortError();
    }
    return withPreparedEmbeddedGatewayTools(
      {
        ...gatewayToolDefaults,
        admittedRunContext: admitted,
        sessionKey: targetKey,
        sessionId: params.sessionId,
      },
      async () => {
        expectDefined(getGatewayToolCallerIdentity(), "scheduled caller");
        const tools = applyEmbeddedToolGrant(
          await createOpenClawCodingToolsAsync({
            ...toolDefaults,
            toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
            config: params.config,
            sessionKey: targetKey,
            sessionId: params.sessionId,
            runId: params.runId,
            operationalRunInstance: admitted.operationalRunInstance,
            workspaceDir: params.workspaceDir,
            cwd: params.cwd,
            abortSignal: params.abortSignal,
            runtimeToolAllowlist: toolGrantNames(params.toolsAllow),
            scheduledToolPolicy: params.scheduledToolPolicy,
            trigger: params.trigger,
            jobId: params.jobId,
          }),
          params.toolsAllow,
          { toolMeta: getPluginToolMeta },
        );
        if (ownerEdit) {
          nextCheckDefinition = resolveCronRequesterExecutionRevision(
            expectDefined(context.cron.getJob(job.id), "before next_check"),
          );
          await expectDefined(
            tools.find((tool) => tool.name === AUTOMATIONS_TOOL_NAME),
            "continuation automations",
          ).execute("next-check", { action: "next_check", in: "3m" });
          expect(
            resolveCronRequesterExecutionRevision(
              expectDefined(context.cron.getJob(job.id), "after next_check"),
            ),
          ).toBe(nextCheckDefinition);
        }
        const scheduledOperator = readAdmittedRunOperatorAuthority(admitted);
        admittedOperator = scheduledOperator !== undefined;
        if (managerRename || captureRace) {
          expect(scheduledOperator?.profileId).toBe(profile.id);
          expect(scheduledOperator?.scopes).toEqual(
            expectDefined(original, "original authority").authority.scopes,
          );
        }
        if (scopedOperator) {
          expect(scheduledOperator?.scopes).toEqual(client.connect.scopes);
        }
        if (selfRemoving) {
          const automations = expectDefined(
            tools.find((tool) => tool.name === AUTOMATIONS_TOOL_NAME),
            "scheduled self-cleanup tool",
          );
          await automations.execute("self-cleanup", { action: "remove", jobId: job.id });
          expect(params.abortSignal?.aborted).toBe(false);
          expect(context.cron.getJob(job.id)).toBeUndefined();
        }
        const publish = tools.find((tool) => tool.name === "github_publish");
        offered = publish?.parameters;
        if (publish) {
          expect(JSON.stringify(offered)).toContain('"inspect"');
          expect(JSON.stringify(offered)).toContain("merge");
          for (const args of [
            { action: "inspect" },
            {
              action: "merge",
              requestId: publication.requestId,
              expectedHeadCommit: publication.headCommit,
              mergeMethod: "merge",
            },
          ]) {
            try {
              results.push(await publish.execute(`scheduled-${args.action}`, args));
            } catch (error) {
              rejected = String(error);
            }
          }
        }
        return { payloads: [{ text: "Continuation complete" }], meta: { agentMeta: {} } };
      },
    );
  });
  const finished = createDeferredCore();
  let finishedEvent: CronEvent | undefined;
  const { cron: execution, state: schedulerState } = createOperatorContinuationService({
    config,
    stateDir,
    clock: clock.clock,
    resolveGatewayContext,
    runIsolated: runCronIsolatedAgentTurn,
    onEvent: (event) => {
      if (event.action === "finished" && event.jobId === job.id) {
        finishedEvent = event;
        finished.resolve();
      }
    },
    ...(recurring
      ? {
          evaluateCronTrigger: async () => ({
            kind: "evaluated" as const,
            fire: true,
            message: "CI passed",
          }),
        }
      : {}),
  });
  context.cron = execution;
  try {
    await execution.start();
    const reloaded = expectDefined(execution.getJob(job.id), "reloaded scheduled job");
    if (recurring) {
      execution.stop();
      await execution.waitForIdle();
      const stored = expectDefined((await fixture.read())[0], "pre-upgrade continuation");
      stored.operatorSource = {
        ...expectDefined(stored.operatorSource, "pre-upgrade source"),
        executionRevision: resolveCronRequesterExecutionRevision(stored),
      };
      await saveCronStore(schedulerState.deps.storePath, { version: 1, jobs: [stored] });
      runOpenClawStateWriteTransaction(({ db }) => {
        updateCronRuntimeRow(
          db,
          cronStoreKey(schedulerState.deps.storePath),
          { ...stored, enabled: false },
          true,
        );
      });
      const disabled = expectDefined((await fixture.read())[0], "runtime-disabled row");
      expect(disabled.enabled).toBe(false);
      expect(disabled.operatorSource).toEqual(stored.operatorSource);
      await execution.start();
      await execution.update(job.id, { enabled: true });
      expect(execution.getJob(job.id)?.operatorSource).toEqual(stored.operatorSource);
    }
    if (scenario === "paused force run") {
      expect(reloaded.enabled).toBe(false);
      await execution.run(job.id, "force");
    } else {
      clock.setTime(expectDefined(execution.getJob(job.id)?.state.nextRunAtMs, "scheduled timer"));
      const tick = onTimer(schedulerState);
      if (queuedEdit) {
        await vi.waitFor(() => {
          expect(execution.getJob(job.id)?.state.queuedAtMs).toEqual(expect.any(Number));
        });
        expect(execution.getJob(job.id)?.state.runningReceiptId).toBeUndefined();
        expect(entered).toBe(0);
        if (managerRename) {
          await managerUpdate({ name: "Manager-authored instructions" });
        } else if (captureRace) {
          const update = execution.updateWithPrecondition.bind(execution);
          vi.spyOn(execution, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
            ownerUpdateIntercepted = true;
            await managerUpdate({
              payload: { kind: "agentTurn", message: "Manager replacement payload" },
            });
            return update(...args);
          });
        }
        updateCreator.resolve();
        await Promise.race([creatorUpdated.promise, expectDefined(creation, "creator turn")]);
        expect(entered).toBe(0);
        if (managerRename || captureRace) {
          expect(managerAttempts).toBe(1);
          if (captureRace) {
            expect(ownerUpdateIntercepted).toBe(true);
          }
          const preserved = expectDefined((await fixture.read())[0], "queued original job");
          expect(preserved.name).toBe(job.name);
          expect(preserved.payload).toEqual(job.payload);
          expect(preserved.operatorSource).toEqual(job.operatorSource);
          expect(preserved.scheduledToolPolicy).toEqual(job.scheduledToolPolicy);
          expect(preserved.toolsAllowProvenance).toEqual(job.toolsAllowProvenance);
          if (captureRace) {
            expect(preserved.description).toBe("Owner metadata refresh");
          }
          expect(execution.getJob(job.id)?.state.queuedAtMs).toEqual(expect.any(Number));
          expect(execution.getJob(job.id)?.state.runningReceiptId).toBeUndefined();
        }
        releaseCreator.resolve();
        await creation;
        original?.release();
        await creatorCron.waitForIdle();
      }
      if (restarting) {
        await Promise.race([
          restartEntered.promise,
          tick.then(() => {
            throw new Error(
              `Continuation failed before restart: ${execution.getJob(job.id)?.state.lastError}`,
            );
          }),
        ]);
        restartContinue.resolve();
      }
      await tick;
    }
    await finished.promise;
    await execution.waitForIdle();
    if (selfRemoving) {
      expect(execution.getJob(job.id)).toBeUndefined();
      expect(entered).toBe(1);
      if (scenario === "self removal then session replaced during merge") {
        expect(finishedEvent).toMatchObject({ status: "error" });
        expect(reads).toBe(2);
        expect(results).toHaveLength(1);
        expect(rejected).toMatch(/abort|authority|source|session/i);
        expect(writes).toEqual([]);
        expect(merged).toBe(false);
        return;
      }
      expect(finishedEvent, finishedEvent?.error).toMatchObject({
        status: "ok",
        completionStatus: "succeeded",
        summary: "Continuation complete",
      });
      expect(rejected).toBeUndefined();
      expect(merged).toBe(true);
      expect(writes).toEqual([{ sha: "a".repeat(40), merge_method: "merge" }]);
      const completed = expectDefined(accessor.loadSessionEntry(target), "completed session");
      expect(completed.status).not.toBe("killed");
      return;
    }
    if (unavailableSource) {
      const pending = expectDefined(execution.getJob(job.id), "same retryable one-shot");
      const next = expectRetryableOriginalOneShot(pending, job.id, clock.clock.now());
      expect(entered).toBe(0);
      expect(writes).toEqual([]);
      expect((await fixture.read()).map((item) => item.id)).toEqual([job.id]);
      expectDefined(restoreIngressOwner, "restored original owner")();
      clock.setTime(next);
      await onTimer(schedulerState);
      await execution.waitForIdle();
      expect((await fixture.read()).map((item) => item.id)).toEqual([job.id]);
    }
    const state = expectDefined(execution.getJob(job.id), "finished scheduled job").state;
    if (personPolicyRemoved) {
      expect(reads, "Current person policy must fence protected RPC reads").toBe(0);
      expect(writes).toEqual([]);
      expect(rejected ?? finishedEvent?.error).toMatch(
        /allow|authority|principal|policy|Person ingress requires trusted-proxy/i,
      );
      expect(modelAdmissions, "Refused authority must not reach model admission").toBe(0);
      return;
    }
    if (managerRename || captureRace) {
      expect(admittedOperator).toBe(true);
      expect(modelAdmissions).toBe(1);
      expect((await fixture.read())[0]?.operatorSource).toEqual(job.operatorSource);
      expect(finishedEvent, finishedEvent?.error).toMatchObject({
        status: "ok",
        completionStatus: "succeeded",
        summary: "Continuation complete",
      });
    }
    if (memberForeign) {
      expect(reads).toBe(0);
      expect(writes).toEqual([]);
      expect(merged).toBe(false);
      return;
    }
    if (scenario === "legacy attribution" || scenario === "foreign target") {
      // #218407 (bc30a9e8): inspect needs session write; merge still needs operator write.
      expect(reads).toBe(1);
      expect(results).toHaveLength(1);
      expect(rejected).toMatch(/did not run the merge action/);
      expect(writes).toEqual([]);
      expect(merged).toBe(false);
      if (scenario === "foreign target") {
        const interactive = { results: [] as unknown[], rejected: undefined as string | undefined };
        const authority = await captureAuthority();
        const foreignSession = { sessionKey: foreignKey, sessionId: "foreign-session" };
        try {
          await withPluginRuntimeGatewayRequestScope(
            { client, context, isWebchatConnect: () => false },
            () =>
              inRun(
                "owner-inspects-foreign-pr",
                undefined,
                async (_identity, admitted) => {
                  bindGatewayContextResolver(admitted, () => context);
                  try {
                    await withPreparedEmbeddedGatewayTools(
                      { ...gatewayToolDefaults, ...foreignSession, admittedRunContext: admitted },
                      async () => {
                        const tools = await createOpenClawCodingToolsAsync({
                          ...toolDefaults,
                          ...foreignSession,
                          toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
                          runId: "owner-inspects-foreign-pr",
                          operationalRunInstance: admitted.operationalRunInstance,
                          senderIsOwner: true,
                        });
                        const publish = expectDefined(
                          tools.find((tool) => tool.name === "github_publish"),
                          "interactive publish",
                        );
                        for (const args of [
                          { action: "inspect" },
                          {
                            action: "merge",
                            requestId: publication.requestId,
                            expectedHeadCommit: publication.headCommit,
                            mergeMethod: "merge",
                          },
                        ]) {
                          try {
                            interactive.results.push(
                              await publish.execute(`interactive-${args.action}`, args),
                            );
                          } catch (error) {
                            interactive.rejected = String(error);
                          }
                        }
                      },
                    );
                  } finally {
                    clearGatewayContextResolver(admitted);
                  }
                },
                authority.authority,
                undefined,
                foreignSession,
              ),
          );
        } finally {
          authority.release();
        }
        expect(interactive.results[0]).toEqual(results[0]);
        expect(interactive.rejected).toBeUndefined();
        expect(writes).toEqual([{ sha: "a".repeat(40), merge_method: "merge" }]);
        expect(merged).toBe(true);
      }
      return;
    }
    if (queuedEdit || recurring) {
      expect(state.autoDisabled).toBeUndefined();
    }
    if (ownerEdit) {
      expect(state.nextRunAtMs).toBe(clock.clock.now() + 180_000);
      expect(
        resolveCronRequesterExecutionRevision(
          expectDefined(execution.getJob(job.id), "settled next_check"),
        ),
      ).toBe(nextCheckDefinition);
    }
    if (restarting) {
      expect(state.lastRunStatus, state.lastError).toBe("error");
      expect(execution.getJob(job.id)?.enabled).toBe(true);
      expect(state.nextRunAtMs).toEqual(expect.any(Number));
      expect(entered).toBe(1);
      expect(writes).toEqual([]);
      expect(job.operatorSource).toBeDefined();
      execution.stop();
      await execution.waitForIdle();
      await execution.start();
      clock.setTime(expectDefined(execution.getJob(job.id)?.state.nextRunAtMs, "restart retry"));
      await onTimer(schedulerState);
      await execution.waitForIdle();
      expect(entered).toBe(2);
      expect(writes).toEqual([{ sha: "a".repeat(40), merge_method: "merge" }]);
      expect(execution.getJob(job.id)?.state.lastRunStatus).toBe("ok");
      execution.stop();
      await execution.waitForIdle();
      await execution.start();
      await onTimer(schedulerState);
      await execution.waitForIdle();
      expect(entered).toBe(2);
      return;
    }
    if (
      roleRevoked ||
      scenario === "principal ingress revoked" ||
      scenario === "principal ingress replaced" ||
      scenario === "principal access revoked"
    ) {
      expect(entered).toBe(0);
      expect(state.lastRunStatus, state.lastError).toBe("error");
      expect(state.lastError).toEqual(expect.any(String));
      if (roleRevoked) {
        expect(execution.getJob(job.id)?.enabled).toBe(false);
        expect(state.nextRunAtMs).toBeUndefined();
        expect(state.consecutiveErrors).toBe(1);
        clock.setTime(clock.clock.now() + 3_600_000);
        await onTimer(schedulerState);
        await execution.waitForIdle();
        expect(execution.getJob(job.id)?.state.consecutiveErrors).toBe(1);
      }
    } else {
      expect(state.lastRunStatus, state.lastError).toBe("ok");
      expect(entered).toBe(1);
      if (
        unavailableSource ||
        scenario === "restart before scheduling" ||
        scenario === "principal allowlist allowed" ||
        scenario.endsWith("before effect") ||
        scenario === "principal reload" ||
        scenario === "operator" ||
        scenario === "write-scoped operator" ||
        scenario === "paused force run" ||
        roleRevokedDuringMerge ||
        roleDefinitionEdited ||
        scenario === "session edited" ||
        scenario === "session replaced" ||
        ownerEdit ||
        managerRename ||
        captureRace ||
        recurring
      ) {
        expect(rejected).toBeUndefined();
        expect(results).toMatchObject([
          {
            details: { state: "open", publishingSessionKey: SESSION, headCommit: "a".repeat(40) },
          },
          { details: { state: "merged", mergeCommit: "b".repeat(40) } },
        ]);
        expect(writes).toEqual([{ sha: "a".repeat(40), merge_method: "merge" }]);
        expect(sharedPublication).toHaveBeenCalled();
        if (scenario === "paused force run") {
          expect(execution.getJob(job.id)).toMatchObject({
            enabled: false,
            schedule: job.schedule,
          });
        }
      } else if (scenario === "current tool deny") {
        expect(offered).toBeUndefined();
      } else {
        expect(admittedOperator).toBe(scenario === "cron-scoped operator");
        expect(rejected).toContain(
          scopedOperator
            ? "missing scope: operator.write"
            : "Your role on this Gateway does not allow it",
        );
      }
      if (scenario === "role revoked during merge") {
        clock.setTime(expectDefined(state.nextRunAtMs, "next occurrence after admitted merge"));
        await onTimer(schedulerState);
        await execution.waitForIdle();
        expect(entered).toBe(1);
        expect(writes).toEqual([{ sha: "a".repeat(40), merge_method: "merge" }]);
        expect(execution.getJob(job.id)).toMatchObject({
          enabled: false,
          state: { lastRunStatus: "error", consecutiveErrors: 1, lastError: expect.any(String) },
        });
        expect(finishedEvent).toMatchObject({ status: "error" });
      }
    }
    if (
      !unavailableSource &&
      scenario !== "restart before scheduling" &&
      scenario !== "principal reload" &&
      scenario !== "principal allowlist allowed" &&
      !scenario.endsWith("before effect") &&
      scenario !== "operator" &&
      scenario !== "write-scoped operator" &&
      scenario !== "paused force run" &&
      scenario !== "session edited" &&
      !roleDefinitionEdited &&
      scenario !== "session replaced" &&
      !ownerEdit &&
      !managerRename &&
      !captureRace &&
      !recurring &&
      scenario !== "role revoked during merge"
    ) {
      expect(writes).toEqual([]);
      if (scenario === "cron-scoped operator") {
        expect(results).toMatchObject([
          {
            details: { state: "open", publishingSessionKey: targetKey, headCommit: "a".repeat(40) },
          },
        ]);
      } else {
        expect(reads).toBe(0);
        expect(results).toEqual([]);
      }
    }
    if (recurring) {
      const valid = expectDefined((await fixture.read())[0], "stored continuation");
      for (const failure of ["definition", "decode", "oversized"] as const) {
        execution.stop();
        await execution.waitForIdle();
        const invalid = structuredClone(valid);
        const source = expectDefined(invalid.operatorSource, "stored operator source");
        if (source.source.kind === "channel") {
          throw new Error("Expected the fixture Gateway source");
        }
        if (failure === "definition") {
          source.executionRevision = "invalid-definition";
        } else if (failure === "decode") {
          source.source.sourceRunId = "";
        } else {
          source.source.snapshot.aliasBindingIds = Array(256).fill("x".repeat(300));
        }
        await saveCronStore(schedulerState.deps.storePath, { version: 1, jobs: [invalid] });
        await execution.start();
        clock.setTime(
          expectDefined(execution.getJob(job.id)?.state.nextRunAtMs, "next occurrence"),
        );
        await onTimer(schedulerState);
        await execution.waitForIdle();
        expect(execution.getJob(job.id)).toMatchObject({
          enabled: false,
          state: { lastRunStatus: "error", consecutiveErrors: 1 },
        });
        expect(execution.getJob(job.id)?.state.lastError).toContain(
          failure === "definition"
            ? "definition"
            : failure === "decode"
              ? "source is invalid"
              : "exceeds its storage bound",
        );
        expect(execution.getJob(job.id)?.state.nextRunAtMs).toBeUndefined();
        clock.setTime(clock.clock.now() + 3_600_000);
        await onTimer(schedulerState);
        await execution.waitForIdle();
        expect(execution.getJob(job.id)?.state.consecutiveErrors).toBe(1);
        expect(entered).toBe(1);
      }
    }
  } finally {
    updateCreator.resolve();
    releaseCreator.resolve();
    await creation?.catch(() => {});
    original?.release();
    restartContinue.resolve();
    execution.stop();
    await execution.waitForIdle();
    releaseAccessPolicy?.();
    releaseIngressOwner?.();
  }
});
