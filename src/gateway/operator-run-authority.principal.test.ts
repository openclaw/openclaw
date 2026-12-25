import "../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
import { readAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import {
  createCatalogCodeModeHarness,
  resetCodeModeTestState,
} from "../agents/code-mode.test-support.js";
import { acceptCompactionSuccessor } from "../agents/embedded-agent-runner/compaction-successor.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import {
  resolveGatewayToolOperatorSelection,
  withGatewayToolCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import * as eventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetOperatorAuthority } from "../auto-reply/reply/session-event-target.js";
import {
  configureEventState,
  openEventToolHost,
  recordWatchEvents,
  runEventFixture,
  startEmbeddedTurn,
} from "../auto-reply/reply/session-event.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { assignSessionOwner, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { cronTestDeps } from "../cron/service.fixture-builders.test-support.js";
import { CronService } from "../cron/service.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import {
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import { owe } from "../sessions/owed.js";
import {
  beginSessionEffect,
  captureSessionTarget,
} from "../sessions/session-controller.lifecycle.js";
import { acknowledgeSessionEffectTransition } from "../sessions/session-controller.owner-context.js";
import { registerSessionStateWatch } from "../sessions/session-state-events.js";
import * as wakeOwner from "../sessions/wake.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { prepareUserProfileRoleAuthority } from "../state/user-channel-identity-operations.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  ensureCanonicalUserProfileForEmail,
  linkCanonicalOpenClawIdUserProfile,
  setCanonicalUserProfileRole,
  unlinkCanonicalOpenClawIdUserProfile,
} from "../state/user-profile-writes.js";
import { linkEmail, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createFixture as createPrFixture } from "./control-ui-session-pr-access.test-support.js";
import { createControlUiSessionPrRead } from "./control-ui-session-pr-read.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "./device-revocation.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { setOpenClawIdMemberAccountLookup } from "./openclaw-id/tunnel-principal.js";
import { operatorRefusalText } from "./operator-refusal.js";
import {
  isNamedOperatorRoleEnforcementEnabled,
  isOperatorRoleEnforcedFor,
  operatorRoleSubject,
} from "./operator-role-enforcement.js";
import {
  resolveOperatorRolePolicyForAssignment,
  resolveOperatorRolePolicyForProfile,
} from "./operator-role-policy.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { pairedOperator, recoveryFixture } from "./operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import { createGatewayCronTargetResolver } from "./server-cron-targets.js";
import { cronWakeHandler } from "./server-methods/cron-wake.js";
import { dispatchGatewayMethodInProcess } from "./server-plugin-in-process-dispatch.js";
import { createOperatorClient } from "./server-plugin-in-process-dispatch.test-support.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import {
  bindSessionRowProjection,
  getSessionRowProjection,
} from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { prepareSessionPrincipalRunAuthority } from "./session-sharing-authorization-async.js";
// mock-isolation: Only model execution and the final child launch are synthetic.
vi.mock("../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const spawn = vi.hoisted(() => vi.fn());
vi.mock("../agents/subagents/spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagents/spawn/subagent-spawn.js")>()),
  spawnSubagentDirect: spawn,
}));
await import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
  runtime.prewarmConfigDrivenReplyRuntime(),
);
const scope = { agentId: "main", sessionKey: "agent:main:resume-principal" };
const sessionId = "resume-principal-session";
const writerScopes: GatewayOperatorRoleDefinition["scopes"] = ["operator.read", "operator.write"];
const config = {
  gateway: {
    roles: {
      default: "writer",
      definitions: {
        writer: {
          scopes: writerScopes,
          agents: "*",
          sessions: { others: "none" },
        },
        reader: {
          scopes: ["operator.read"],
          agents: "*",
          sessions: { others: "none" },
        },
      },
    },
  },
} satisfies OpenClawConfig;

function principalContext(cfg: OpenClawConfig) {
  const context = createGatewayRequestContext(makeContextParams());
  context.getRuntimeConfig = () => cfg;
  context.getCommittedRuntimeConfig = () => cfg;
  return context;
}

async function admitPrincipal(params: Parameters<typeof prepareSessionPrincipalRunAuthority>[0]) {
  const admitted = await prepareSessionPrincipalRunAuthority(params);
  return { ...admitted, [Symbol.dispose]: admitted.release };
}

function fixture(cfg: OpenClawConfig = config) {
  setRuntimeConfigSnapshot(cfg);
  const profile = ensureProfileForEmail("resume-principal@example.test");
  const entry: SessionEntry = {
    sessionId,
    lifecycleRevision: "principal-incarnation",
    updatedAt: 1,
    visibility: "draft",
    createdActor: { type: "human", source: "profile", id: profile.id },
  };
  replaceSessionEntrySync(scope, entry);
  return {
    profile,
    entry,
    admit: (storePath = resolveOpenClawAgentSqlitePath({ agentId: scope.agentId })) =>
      admitPrincipal({
        ...scope,
        profileId: profile.id,
        sessionId,
        storePath,
        context: principalContext(cfg),
      }),
  };
}

it("admits a recorded person's current role and refuses revoked, demoted, archived and foreign targets", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { profile, entry, admit } = fixture();
    const accepted = await admit();
    expect(accepted.authority.profileId).toBe(profile.id);
    expect(accepted.authority.scopes).toEqual(["operator.read", "operator.write"]);
    accepted.release();

    const logical = await admit(resolveSessionStorePathCore(undefined, { agentId: scope.agentId }));
    logical.release();
    await expect(
      admit(resolveOpenClawAgentSqlitePath({ agentId: "foreign-principal-store" })),
    ).rejects.toThrow("Session is unavailable");

    setUserProfileRole(profile.id, "reader");
    await expect(admit()).rejects.toThrow("no current run authority");
    setUserProfileRole(profile.id, "writer");

    replaceSessionEntrySync(scope, { ...entry, archivedAt: 1 });
    await expect(admit()).rejects.toThrow("Session is unavailable");
    const foreign = { ...scope, sessionKey: "agent:main:foreign-principal" };
    const other = ensureProfileForEmail("foreign-principal@example.test");
    replaceSessionEntrySync(foreign, {
      ...entry,
      sessionId: "foreign-session",
      createdActor: { type: "human", source: "profile", id: other.id },
    });
    await expect(
      prepareSessionPrincipalRunAuthority({
        ...foreign,
        profileId: profile.id,
        sessionId: "foreign-session",
        context: principalContext(config),
      }),
    ).rejects.toThrow();
    replaceSessionEntrySync(scope, entry);

    const replacement = ensureProfileForEmail("replacement-principal@example.test");
    linkEmail("resume-principal@example.test", replacement.id);
    await expect(admit()).rejects.toThrow();
  }));

it("retains admitted session access across row progress and later role edits", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { profile, admit } = fixture();
    const accepted = await admit();
    const releaseRun = accepted.authority.retain?.();
    try {
      accepted.release();
      await patchSessionEntryCore(scope, () => ({ sessionId: "compacted-transcript" }), {
        skipMaintenance: true,
      });
      setUserProfileRole(profile.id, "reader");
      expect(accepted.authority.signal?.aborted).not.toBe(true);
    } finally {
      releaseRun?.();
      accepted.release();
    }
  }));

it.each([
  { change: "own sharing", patch: { visibility: "shared" as const }, allowed: true },
  {
    change: "run bookkeeping",
    patch: { lifecycleRunId: "resumed-run", activeWriterRunId: "resumed-run" },
    allowed: true,
  },
  { change: "archive", patch: { archivedAt: 1 }, allowed: false },
])("commits $change under the admitted principal and checks fresh starts", ({ patch, allowed }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { admit } = fixture();
    using accepted = await admit();
    expect(accepted.authority.profileId).toBeDefined();
    const committed = await patchSessionEntryCore(scope, () => patch, {
      skipMaintenance: true,
    });
    expect(committed).toMatchObject(patch);
    if (!allowed) {
      await expect(admit()).rejects.toThrow("Session is unavailable");
    }
  }),
);

it("admits the recorded Gateway owner without roles and never substitutes it for another person", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const owner = ensureGatewayOwnerProfile("Gateway owner");
    replaceSessionEntrySync(scope, {
      sessionId,
      updatedAt: 1,
      createdActor: { type: "human", source: "profile", id: owner.id },
    });
    const params = {
      ...scope,
      sessionId,
      storePath: resolveOpenClawAgentSqlitePath({ agentId: scope.agentId }),
      context: principalContext({}),
    };
    using accepted = await admitPrincipal({ ...params, profileId: owner.id });
    expect(accepted.authority.profileId).toBe(owner.id);
    expect(accepted.authority.scopes).toEqual(["operator.admin"]);
    expect(accepted.authority.recoverySnapshot).toBeUndefined();
    const target = captureSessionTarget({
      storeScope: resolveSessionStorePathCore(undefined, { agentId: scope.agentId }),
      physicalStorePath: params.storePath,
      ...scope,
      incarnation: sessionId,
    });
    const effect = await beginSessionEffect({ target });
    try {
      await effect.run(async () => {
        const compacted = await acceptCompactionSuccessor({
          currentTarget: params,
          expectedEntry: {
            sessionId,
            lifecycleRevision: undefined,
            activeWriterRunId: undefined,
          },
          assertActive: () => accepted.authority.signal?.throwIfAborted(),
          result: {
            ok: true,
            compacted: true,
            result: { sessionId: "legacy-compacted-transcript", tokensBefore: 0 },
          },
          onCommitted: ({ admissionTransition }) => {
            if (admissionTransition) {
              acknowledgeSessionEffectTransition(target, admissionTransition);
            }
          },
        });
        expect(compacted.entry.sessionId).toBe("legacy-compacted-transcript");
        const preparation = await beginSessionEffect({ target });
        try {
          await preparation.run(() => {
            acknowledgeSessionEffectTransition(target, {
              previous: compacted.entry,
              current: compacted.entry,
            });
            return Promise.resolve();
          });
        } finally {
          preparation.release();
          await preparation.released;
        }
      });
    } finally {
      effect.release();
      await effect.released;
    }
    const other = ensureProfileForEmail("roleless@example.test");
    await expect(
      prepareSessionPrincipalRunAuthority({ ...params, profileId: other.id }),
    ).rejects.toThrow("Your role on this Gateway does not allow it");
  }));

it.for([
  { caller: "principal", scopes: ["operator.admin"], owner: true },
  { caller: "principal", scopes: ["operator.read", "operator.write"], owner: false },
  { caller: "principal", scopes: ["operator.sessions.write"], owner: false },
  { caller: "guest", scopes: ["operator.read", "operator.write"], owner: false },
] as const)(
  "exec completion retains $caller $scopes across later role edits",
  async ({ caller, scopes, owner }, { signal, onTestFinished }) => {
    await runEventFixture("event-principal", onTestFinished, async (state) => {
      const policy = structuredClone(config);
      policy.gateway.roles.definitions.writer.scopes = [...scopes];
      const cfg = await configureEventState(state, {
        ...policy,
        tools: { profile: "coding", codeMode: false, toolSearch: false },
      });
      const { profile: principal, admit } = fixture(cfg);
      assignSessionOwner(scope, {
        owner: {
          type: "human",
          id: caller === "guest" ? ensureGatewayOwnerProfile("Gateway owner").id : principal.id,
        },
        assignedBy: { type: "system", id: "exec-completion-fixture" },
      });
      const effects: string[] = [];
      spawn.mockReset().mockImplementation(async (_request, context) => {
        expect(resolveGatewayToolOperatorSelection().operatorAuthority).toMatchObject({
          profileId: principal.id,
          scopes,
        });
        if (effects.length) {
          setUserProfileRole(principal.id, "reader");
        }
        context.assertActive();
        effects.push("spawned");
        return { status: "accepted", runId: "event-child" };
      });
      vi.mocked(runEmbeddedAgent)
        .mockReset()
        .mockImplementation(async (params) => {
          expect(params.senderIsOwner).toBe(owner);
          expect(params.inputProvenance).toMatchObject({
            kind: "internal_system",
            sourceTool: "exec",
          });
          const { tools, close } = await openEventToolHost(params, "exec completion admission", {
            includeOpenClawTools: true,
          });
          try {
            const tool = tools.find((candidate) => candidate.name === "sessions_spawn")!;
            await expect(
              tool.execute("event-spawn", { task: "Continue requested work" }),
            ).resolves.toMatchObject({ details: { status: "accepted" } });
            await expect(
              tool.execute("later-spawn", { task: "Continue requested work" }),
            ).resolves.toMatchObject({ details: { status: "accepted" } });
          } finally {
            close();
          }
          return { payloads: [{ text: "Completion processed" }], meta: { durationMs: 1 } };
        });
      const context = principalContext(cfg);
      using origin = caller === "guest" ? await admit() : undefined;
      const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey, {
        operatorAuthority: origin?.authority,
      });
      const receipt = withPluginRuntimeGatewayContextResolver(
        () => context,
        () =>
          enqueueSessionEventForHost("Process completed; continue requested work.", {
            ...scope,
            source: "exec",
            expectedTarget: target,
            abortSignal: signal,
            deliver: false,
          }),
      );
      const outcome = await receipt.settled;
      expect(outcome, outcome.error).toMatchObject({
        status: "completed",
        executionStarted: true,
      });
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(effects).toEqual(["spawned", "spawned"]);
    });
  },
);

it.for([false, true])(
  "admits delayed plugin replies after their request ends without restoring revoked access: %s",
  async (revoked, { signal, onTestFinished }) => {
    await runEventFixture("delayed-plugin-requester", onTestFinished, async (state) => {
      const cfg = await configureEventState(state, {
        ...config,
        tools: { profile: "coding", codeMode: false, toolSearch: false },
      });
      const profile = ensureProfileForEmail("delayed-plugin@example.test");
      const source = await recoveryFixture(state.stateDir, profile.id, {
        config: cfg,
        device: pairedOperator(),
        scopes: writerScopes,
      });
      const request = captureGatewayDeviceRevocation(
        source.context,
        { deviceId: pairedOperator().deviceId, role: "operator" },
        () => true,
      );
      spawn.mockReset().mockImplementation(async (_input, context) => {
        context.assertActive();
        expect(resolveGatewayToolOperatorSelection().operatorAuthority).toMatchObject({
          profileId: profile.id,
          scopes: writerScopes,
        });
        return { status: "accepted", runId: "delayed-plugin-child" };
      });
      vi.mocked(runEmbeddedAgent)
        .mockReset()
        .mockImplementation(async (params) => {
          const { tools, close } = await openEventToolHost(params, "delayed plugin reply", {
            includeOpenClawTools: true,
          });
          try {
            await expect(
              tools
                .find((tool) => tool.name === "sessions_spawn")!
                .execute("delayed-spawn", {
                  task: "Continue the original requested work",
                }),
            ).resolves.toMatchObject({ details: { status: "accepted" } });
          } finally {
            close();
          }
          return { payloads: [{ text: "Delayed event replied" }], meta: { durationMs: 1 } };
        });
      try {
        await withPluginRuntimeGatewayRequestScope(
          {
            context: source.context,
            resolveGatewayContext: source.context.resolveGatewayContext,
            client: source.client,
            hasCurrentClientAuthority: request.isCurrent,
            isWebchatConnect: () => false,
          },
          () =>
            withGatewayToolCallerIdentity(
              {
                agentId: source.target.agentId,
                sessionKey: source.target.sessionKey,
                operatorAuthority: source.sourceAuthority,
                gatewayContextResolver: source.context.resolveGatewayContext,
                requesterOrigin: {
                  operatorProfileId: profile.id,
                  sessionKey: source.target.sessionKey,
                },
              },
              async () => {
                const target = await captureSessionEventTargetForHost(
                  source.target.agentId,
                  source.target.sessionKey,
                );
                request.release();
                expect(request.isCurrent()).toBe(false);
                if (revoked) {
                  setUserProfileRole(profile.id, "reader");
                }
                for (const text of ["First delayed event", "Second delayed event"]) {
                  const receipt = enqueueSessionEventForHost(text, {
                    ...source.target,
                    source: "plugin",
                    expectedTarget: target,
                    abortSignal: signal,
                    deliver: false,
                  });
                  const outcome = await withinTest(receipt.settled, signal);
                  expect(outcome, outcome.terminalOutcome?.error ?? outcome.error).toMatchObject(
                    revoked
                      ? { status: "failed", executionStarted: false }
                      : {
                          status: "completed",
                          executionStarted: true,
                          summary: "Delayed event replied",
                        },
                  );
                  if (revoked) {
                    expect(outcome.error).toContain(
                      operatorRefusalText("role-denies", "run your queued request"),
                    );
                  }
                }
              },
            ),
        );
        expect(spawn).toHaveBeenCalledTimes(revoked ? 0 : 2);
      } finally {
        request.release();
      }
    });
  },
);

it("lets a watched-session notice read the session its requester spawned", async ({
  signal,
  onTestFinished,
}) => {
  await runEventFixture("notice-requester", onTestFinished, async (state) => {
    const cfg = await configureEventState(state, {
      ...config,
      tools: { profile: "coding", codeMode: false, toolSearch: false },
    });
    const profile = ensureProfileForEmail("notice-requester@example.test");
    const context = principalContext(cfg);
    const { createRequestGatewayMethodRegistry } = await import("./server-methods.js");
    const methodRegistry = createRequestGatewayMethodRegistry();
    context.getGatewayMethodRegistry = () => methodRegistry;
    const source = await recoveryFixture(state.stateDir, profile.id, {
      config: cfg,
      context,
      device: pairedOperator(),
      scopes: writerScopes,
    });
    await using sdk = {
      host: new LegacyPluginSdkResourceHost(),
      scheduler: createTestGatewayScheduler(),
      async [Symbol.asyncDispose]() {
        try {
          await this.host.close();
        } finally {
          await this.scheduler.stop();
        }
      },
    };
    sdk.host.bindScheduler(sdk.scheduler);
    bindLegacyPluginSdkResourceHost(source.context.resolveGatewayContext!, sdk.host);
    const child = "agent:main:notice-child";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: child },
      {
        sessionId: "notice-child",
        updatedAt: 1,
        spawnedBy: source.target.sessionKey,
        createdActor: source.entry.createdActor,
      },
    );
    await using rows = {
      projection: await createSessionRowProjection({ cfg, context, modelCatalog: [] }),
      async [Symbol.asyncDispose]() {
        this.projection.dispose();
        await this.projection.ensureMaterialized();
      },
    };
    bindSessionRowProjection(context, () => rows.projection);
    await rows.projection.ensureMaterialized();
    await registerSessionStateWatch({
      watcherSessionKey: source.target.sessionKey,
      targetSessionKey: child,
    });
    const reads: unknown[] = [];
    vi.mocked(runEmbeddedAgent)
      .mockReset()
      .mockImplementation(async (params) => {
        const { admittedRunContext, tools, close } = await openEventToolHost(
          params,
          "watched-session notice",
          { includeOpenClawTools: true },
        );
        try {
          expect(readAdmittedRunOperatorAuthority(admittedRunContext)?.profileId).toBe(profile.id);
          const history = tools.find((tool) => tool.name === "sessions_history")!;
          reads.push((await history.execute("notice-history", { sessionKey: child })).details);
          const codeMode = await createCatalogCodeModeHarness([history]).complete(
            `return await sessions_history(${JSON.stringify({ sessionKey: child })});`,
          );
          reads.push(codeMode.value ?? codeMode);
        } finally {
          await resetCodeModeTestState();
          close();
        }
        return { payloads: [{ text: "Notice handled" }], meta: { durationMs: 1 } };
      });
    using capture = vi.spyOn(eventHandoff, "captureSessionEventTargetForHost");
    using enqueue = vi.spyOn(eventHandoff, "enqueueSessionEventForHost");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await withGatewayToolCallerIdentity(
        {
          agentId: source.target.agentId,
          sessionKey: source.target.sessionKey,
          operatorAuthority: source.sourceAuthority,
          gatewayContextResolver: source.context.resolveGatewayContext,
          requesterOrigin: {
            operatorProfileId: profile.id,
            sessionKey: source.target.sessionKey,
          },
        },
        () => recordWatchEvents(child, "notice-child"),
      );
      await vi.waitUntil(() => capture.mock.settledResults[0]?.type === "fulfilled", 10_000);
      await vi.advanceTimersByTimeAsync(20_000);
    } finally {
      vi.useRealTimers();
    }
    const receipt: ReturnType<typeof enqueueSessionEventForHost> = enqueue.mock.results[0]!.value;
    const outcome = await withinTest(receipt.settled, signal);
    expect(outcome, outcome.error).toMatchObject({ status: "completed", executionStarted: true });
    const history = expect.objectContaining({ sessionKey: child, messages: [] });
    expect(reads).toEqual([history, history]);
  });
});

it.for([
  "disconnected",
  "revoked",
  "opaque",
  "narrowed",
  "sdk-expired",
  "sdk-revoked",
  "sdk-refused",
  "sdk-stopped",
  "sdk-gateway-closed",
  "sdk-narrowed",
] as const)(
  "retains only the manual wake writer’s authority: %s",
  async (scenario, { onTestFinished, signal }) => {
    await runEventFixture("manual-wake-writer", onTestFinished, async (state) => {
      const cfg = await configureEventState(state, {
        gateway: {
          roles: {
            default: "writer",
            definitions: {
              writer: { scopes: writerScopes, agents: "*", sessions: { others: "write" } },
              reader: config.gateway.roles.definitions.reader,
              chatOnly: {
                scopes: ["operator.sessions.write"],
                agents: "*",
                sessions: { others: "write" },
              },
            },
          },
        },
        tools: { profile: "coding", codeMode: false, toolSearch: false },
      });
      const { profile } = fixture(cfg);
      const owner = ensureGatewayOwnerProfile("Gateway owner");
      assignSessionOwner(scope, {
        owner: { type: "human", id: owner.id },
        assignedBy: { type: "system", id: "fixture" },
      });
      await prepareUserProfileCatalog();
      const client = createOperatorClient({ profileId: profile.id, scopes: ["operator.write"] });
      client.internal = { authenticatedOperator: true };
      const contextParams = makeContextParams();
      const context = createGatewayRequestContext(contextParams);
      context.getRuntimeConfig = context.getCommittedRuntimeConfig = () => cfg;
      const { createRequestGatewayMethodRegistry } = await import("./server-methods.js");
      const methodRegistry = createRequestGatewayMethodRegistry();
      context.getGatewayMethodRegistry = () => methodRegistry;
      let gatewayCurrent = true;
      const resolveGatewayContext = () => (gatewayCurrent ? context : undefined);
      const adapter = createGatewayCronTargetResolver(
        state.env,
        { warn: vi.fn() },
        resolveGatewayContext,
      );
      contextParams.runtime.runtimeState.cronState.cron = new CronService(
        cronTestDeps({
          storePath: state.stateDir + "/jobs.json",
          ...adapter,
          resolveSessionEventTarget: adapter.resolveCronTarget,
        }),
      );
      const connection = new AbortController();
      const sdkInvocation = new AbortController();
      const sdkStop = new AbortController();
      const request = captureGatewayDeviceRevocation(
        context,
        { deviceId: "wake-writer", role: "operator" },
        () => !connection.signal.aborted,
        connection.signal,
        scenario === "opaque" ? undefined : { isCurrent: () => true, subscribe: () => () => {} },
      );
      const firstStarted = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const observed: unknown[] = [];
      vi.mocked(runEmbeddedAgent)
        .mockReset()
        .mockImplementationOnce(async (params) => {
          await startEmbeddedTurn(params, "hold destination");
          firstStarted.resolve();
          await releaseFirst.promise;
          return { payloads: [{ text: "Handled first" }], meta: { durationMs: 1 } };
        })
        .mockImplementation(async (params) => {
          const { admittedRunContext, tools, close } = await openEventToolHost(
            params,
            "manual wake",
            { includeOpenClawTools: true },
          );
          try {
            const auth = readAdmittedRunOperatorAuthority(admittedRunContext);
            observed.push({
              profileId: auth?.profileId,
              scopes: auth?.scopes,
              owner: params.senderIsOwner,
            });
            const roleChange = await tools
              .find((t) => t.name === "gateway")!
              .execute("restricted-wake-role", {
                action: "users.setRole",
                profileId: profile.id,
                role: "reader",
              });
            expect(roleChange).toMatchObject({ details: { gated: true } });
          } finally {
            close();
          }
          return { payloads: [{ text: "Handled" }], meta: { durationMs: 1 } };
        });
      const first = enqueueSessionEventForHost("Hold this lane", {
        ...scope,
        source: "task",
        abortSignal: signal,
        deliver: false,
      });
      const params = { mode: "now", text: "inspect access", sessionKey: scope.sessionKey };
      const respond = vi.fn();
      const rpcScope = {
        context,
        client,
        resolveGatewayContext,
        hasCurrentClientAuthority: request.isCurrent,
        isWebchatConnect: () => false,
      };
      using handoff = vi.spyOn(eventHandoff, "enqueueSessionEventForHost");
      try {
        await expect(first.accepted).resolves.toEqual({ ok: true });
        await withinTest(firstStarted.promise, signal);
        if (scenario.startsWith("sdk-")) {
          if (scenario === "sdk-refused") {
            sdkInvocation.abort(new Error("SDK invocation ended"));
          }
          const dispatched = withPluginRuntimeGatewayRequestScope(rpcScope, () =>
            dispatchGatewayMethodInProcess("wake", params, {
              signal: sdkStop.signal,
              sessionMutationCommitGuard: () => sdkInvocation.signal.throwIfAborted(),
            }),
          );
          if (scenario === "sdk-refused") {
            await expect(dispatched).rejects.toThrow("SDK invocation ended");
          } else {
            await expect(dispatched).resolves.toEqual({ ok: true });
          }
        } else {
          await withPluginRuntimeGatewayRequestScope(rpcScope, () =>
            cronWakeHandler({
              ...rpcScope,
              req: { type: "req", id: "manual", method: "wake", params },
              respond,
              params,
            }),
          );
          expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
        }
      } finally {
        request.release();
        connection.abort();
        sdkInvocation.abort(new Error("SDK invocation ended"));
        if (scenario === "sdk-stopped") {
          sdkStop.abort(new Error("SDK wake stopped"));
        }
        if (scenario === "sdk-gateway-closed") {
          gatewayCurrent = false;
        }
        if (scenario === "revoked" || scenario === "sdk-revoked") {
          invalidateGatewayDeviceRevocation(context, "wake-writer", "operator");
        } else if (scenario === "narrowed" || scenario === "sdk-narrowed") {
          setUserProfileRole(profile.id, "chatOnly");
        }
        releaseFirst.resolve();
      }
      await expect(withinTest(first.settled, signal)).resolves.toMatchObject({
        status: "completed",
      });
      if (scenario === "sdk-refused") {
        expect(handoff).not.toHaveBeenCalled();
        expect(observed).toEqual([]);
        return;
      }
      const handedOff = handoff.mock.results[0];
      expect.assert(handedOff?.type === "return");
      const receipt = handedOff.value;
      const outcome = await withinTest(receipt.settled, signal);
      if (scenario !== "disconnected" && scenario !== "sdk-expired") {
        expect(outcome).toMatchObject({
          status: scenario === "sdk-stopped" ? "cancelled" : "failed",
          executionStarted: false,
        });
        expect(runEmbeddedAgent).toHaveBeenCalledTimes(1);
        expect(observed).toEqual([]);
        return;
      }
      expect(observed).toEqual([
        { profileId: profile.id, scopes: ["operator.write"], owner: false },
      ]);
      expect(outcome).toMatchObject({ status: "completed", executionStarted: true });
      expect(ensureProfileForEmail("resume-principal@example.test").role).not.toBe("reader");
    });
  },
);

describe("canonical membership role admission", () => {
  const reader: GatewayOperatorRoleDefinition = {
    scopes: ["operator.read"],
    agents: ["main"],
    sessions: { others: "none" as const },
  };
  const memberConfig: OpenClawConfig = {
    gateway: { openclawId: { enabled: true }, roles: { definitions: { reader } } },
  };
  afterEach(() => setOpenClawIdMemberAccountLookup(undefined));

  it("keeps the global default switch separate from per-person catalog enforcement", () => {
    for (const member of [false, true]) {
      const subject = { profileId: "person", openclawIdMember: member };
      expect(isOperatorRoleEnforcedFor({}, subject)).toBe(false);
      expect(isNamedOperatorRoleEnforcementEnabled(memberConfig)).toBe(false);
      expect(isOperatorRoleEnforcedFor(memberConfig, subject)).toBe(member);
      expect(
        isOperatorRoleEnforcedFor({ gateway: { roles: { default: "reader" } } }, subject),
      ).toBe(true);
    }
  });

  it("joins prepared canonical links with current membership without socket or hot-path SQL", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const profile = await ensureCanonicalUserProfileForEmail("member@example.test");
      await setCanonicalUserProfileRole(profile.id, "reader");
      expect(
        await linkCanonicalOpenClawIdUserProfile({
          profileId: profile.id,
          accountId: "member",
          email: null,
        }),
      ).toMatchObject({ ok: true });
      const catalog = await prepareUserProfileCatalog();
      using _ = { [Symbol.dispose]: catalog.release };
      const prepared = await prepareUserProfileRoleAuthority(profile.id);
      expect(prepared?.openclawIdAccountIds).toEqual(["member"]);
      const members = new Set<string>();
      setOpenClawIdMemberAccountLookup((accountId) => members.has(accountId));
      const sql = observeMainThreadSql();
      try {
        expect(operatorRoleSubject(prepared)).toEqual({
          profileId: profile.id,
          openclawIdMember: false,
        });
        expect(resolveOperatorRolePolicyForProfile(profile.id, memberConfig)).toBeUndefined();
        members.add("member");
        expect(operatorRoleSubject(prepared)).toEqual({
          profileId: profile.id,
          openclawIdMember: true,
        });
        expect(resolveOperatorRolePolicyForProfile(profile.id, memberConfig)).toEqual(reader);
        expect(
          resolveOperatorRolePolicyForProfile(profile.id, {
            gateway: { openclawId: { enabled: true } },
          })?.scopes,
        ).toEqual([]);
        expect(
          resolveOperatorRolePolicyForAssignment(
            profile.id,
            null,
            memberConfig,
            null,
            operatorRoleSubject(prepared),
          )?.scopes,
        ).toEqual([]);
        members.delete("member");
        expect(resolveOperatorRolePolicyForProfile(profile.id, memberConfig)).toBeUndefined();
        sql.expectIdle();
      } finally {
        sql.restore();
      }
      members.add("member");
      expect(await unlinkCanonicalOpenClawIdUserProfile({ profileId: profile.id })).toEqual({
        unlinked: true,
      });
      expect(prepared?.isCurrent()).toBe(false);
      const unlinked = await prepareUserProfileRoleAuthority(profile.id);
      expect(operatorRoleSubject(unlinked).openclawIdMember).toBe(false);
      expect(resolveOperatorRolePolicyForProfile(profile.id, memberConfig)).toBeUndefined();
    });
  });

  for (const initiallyMember of [true, false]) {
    it(`keeps recovery policy tied to its admitted member subject (${initiallyMember})`, async () => {
      await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const profile = await ensureCanonicalUserProfileForEmail("recovery-member@example.test");
        await setCanonicalUserProfileRole(profile.id, "reader");
        await linkCanonicalOpenClawIdUserProfile({
          profileId: profile.id,
          accountId: "recovery-member",
          email: null,
        });
        const catalog = await prepareUserProfileCatalog();
        using _ = { [Symbol.dispose]: catalog.release };
        let member = initiallyMember;
        setOpenClawIdMemberAccountLookup((accountId) => member && accountId === "recovery-member");
        const role = {
          ...reader,
          scopes: ["operator.read", "operator.write"],
          sandbox: "required" as const,
        } satisfies GatewayOperatorRoleDefinition;
        const cfg: OpenClawConfig = {
          gateway: { openclawId: { enabled: true }, roles: { definitions: { reader: role } } },
        };
        setRuntimeConfigSnapshot(cfg);
        const recovery = await recoveryFixture(stateDir, profile.id, {
          config: cfg,
          scopes: ["operator.read", "operator.write"],
        });
        const recovered = await recovery.restore();
        try {
          if (initiallyMember) {
            expect(recovered.authority.rolePolicy).toMatchObject({
              sessionAccessCap: "none",
              sandboxRequired: true,
              agents: ["main"],
            });
            expect(recovered.authority.readCurrentRoleFacts?.().policy).toEqual(role);
            member = false;
            expect(recovered.authority.readCurrentRoleFacts?.().policy).toEqual(role);
          } else {
            expect(recovered.authority.rolePolicy).toBeUndefined();
            member = true;
            expect(recovered.authority.rolePolicy).toBeUndefined();
            const next = await recovery.restore();
            try {
              expect(next.authority.rolePolicy).toMatchObject({
                sessionAccessCap: "none",
                sandboxRequired: true,
                agents: ["main"],
              });
              expect(next.authority.readCurrentRoleFacts?.().policy).toEqual(role);
            } finally {
              next.release();
            }
          }
        } finally {
          recovered.release();
        }
      });
    });
  }

  it("rechecks a retained PR audience after membership-only admission", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const audience = await createPrFixture("operator.read");
      try {
        await linkCanonicalOpenClawIdUserProfile({
          profileId: audience.profile.id,
          accountId: "pr-reader",
          email: null,
        });
        const cfg = structuredClone(audience.cfg);
        cfg.gateway!.openclawId = { enabled: true };
        delete cfg.gateway!.roles!.default;
        cfg.gateway!.roles!.definitions.reader!.sessions.others = "none";
        setRuntimeConfigSnapshot(cfg);
        prepareGatewayRecipientProfile(audience.client);
        let member = false;
        setOpenClawIdMemberAccountLookup((accountId) => member && accountId === "pr-reader");
        const sessionKey = "agent:main:member-audience";
        await audience.seed(sessionKey, audience.other.id, { visibility: "shared" });
        await audience.subscribe([sessionKey]);
        const read = createControlUiSessionPrRead({
          client: audience.client,
          sessionKey,
          getRuntimeConfig: audience.context.getRuntimeConfig,
          getSessionRowProjection: () => getSessionRowProjection(audience.context),
          isCurrentClient: () => !audience.client.invalidated,
        });
        expect(read).toBeDefined();
        const target = await read?.();
        expect(target).toBeDefined();
        expect(await read?.()).toBe(target);
        member = true;
        expect(await read?.()).toBeUndefined();
      } finally {
        await audience.close();
      }
    });
  });
});

it.each([
  { requester: "admin", scopes: ["operator.admin"], owner: true },
  { requester: "writer", scopes: ["operator.read", "operator.write"], owner: false },
  { requester: "member", scopes: ["operator.sessions.write"], owner: false },
  { requester: "guest", scopes: ["operator.read"], owner: undefined },
])("wakes a durable exec result after a restart as its $requester requester", (cell) =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const owner = ensureProfileForEmail("session-owner@example.test");
    const requester = ensureProfileForEmail("exec-requester@example.test");
    const exec = await recoveryFixture(stateDir, requester.id, {
      device: pairedOperator(),
      scopes: cell.scopes,
    });
    await patchSessionEntryCore(
      exec.target,
      () => ({ createdActor: { type: "human", source: "profile", id: owner.id } }),
      { skipMaintenance: true },
    );
    await owe({
      id: "exec:durable-requester",
      to: chatRef(exec.target),
      kind: "exec",
      text: "Exec completed (durable, code 0)",
      originFacts: {
        operatorSource: captureQueuedOperatorRecoverySource(exec.sourceAuthority),
      },
    });
    // The real wake owner checks permission; the turn stops before a model would run.
    using turn = vi.spyOn(eventHandoff, "enqueueSessionEventForHost").mockReturnValue({
      id: "stopped-turn",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "cancelled", executionStarted: false, delivered: false }),
    });
    using waiting = vi.spyOn(wakeOwner, "wakeForOwed");
    await continueSessionQueuedInputs(exec.context, exec.target, {
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });
    expect(waiting).toHaveBeenCalledTimes(1);
    await waiting.mock.results[0]?.value.settled;
    const target = turn.mock.calls[0]?.[1].expectedTarget;
    const authority = target && readSessionEventTargetOperatorAuthority(target);
    expect(authority && { profileId: authority.profileId, owner: authority.grant.owner }).toEqual(
      cell.owner === undefined ? undefined : { profileId: requester.id, owner: cell.owner },
    );
    expect(turn).toHaveBeenCalledTimes(cell.owner === undefined ? 0 : 1);
  }),
);

it.for([
  { source: "device", owner: false },
  { source: "node", owner: true },
] as const)(
  "a source-less $source event turn runs as owner: $owner",
  async ({ source, owner }, { signal, onTestFinished }) => {
    await runEventFixture("event-device-authority", onTestFinished, async (state) => {
      const policy = structuredClone(config);
      policy.gateway.roles.definitions.writer.scopes = ["operator.admin"];
      const cfg = await configureEventState(state, {
        ...policy,
        tools: { profile: "coding", codeMode: false, toolSearch: false },
      });
      const { profile: principal } = fixture(cfg);
      assignSessionOwner(scope, {
        owner: { type: "human", id: principal.id },
        assignedBy: { type: "system", id: "device-authority-fixture" },
      });
      const observed: Array<{ senderIsOwner?: boolean; gated?: unknown }> = [];
      vi.mocked(runEmbeddedAgent)
        .mockReset()
        .mockImplementation(async (params) => {
          const { tools, close } = await openEventToolHost(params, "device authority", {
            includeOpenClawTools: true,
          });
          try {
            const gateway = tools.find((tool) => tool.name === "gateway")!;
            const result = owner
              ? undefined
              : await gateway.execute("owner-only-read", {
                  action: "config.get",
                  path: "gateway.auth.mode",
                });
            observed.push({
              senderIsOwner: params.senderIsOwner,
              gated: (result?.details as { gated?: unknown } | undefined)?.gated,
            });
          } finally {
            close();
          }
          return { payloads: [{ text: "Notification handled" }], meta: { durationMs: 1 } };
        });
      const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
      const context = principalContext(cfg);
      const receipt = withPluginRuntimeGatewayContextResolver(
        () => context,
        () =>
          enqueueSessionEventForHost("Notification posted: third-party text", {
            ...scope,
            source,
            expectedTarget: target,
            abortSignal: signal,
            deliver: false,
          }),
      );
      await expect(receipt.settled).resolves.toMatchObject({
        status: "completed",
        executionStarted: true,
      });
      expect(observed).toEqual([{ senderIsOwner: owner, gated: owner ? undefined : true }]);
    });
  },
);

it.for([
  ["paired-token", "unchanged"],
  ["trusted-proxy", "unchanged"],
  ["tailscale", "unchanged"],
  ["shared-token", "unchanged"],
  ["shared-password", "unchanged"],
  ["local-none", "unchanged"],
  ["trusted-proxy", "restart"],
  ["trusted-proxy", "pending"],
  ["trusted-proxy", "pending-disabled"],
  ["trusted-proxy", "pending-removed"],
  ["trusted-proxy", "pending-rescheduled"],
  ["trusted-proxy", "pending-one-shot"],
  ["trusted-proxy", "failed-one-shot"],
  ["trusted-proxy", "demoted"],
  ["paired-token", "revoked"],
  ["local-none", "restart"],
] as const)(
  "keeps deferred manual wakes separate from the receiving job: %s, %s",
  async ([kind, lifecycle], { onTestFinished, signal }) => {
    const { cronTestInput } = await import("../cron/service.fixture-builders.test-support.js");
    const { resolveCronOperatorExecutionRevision } =
      await import("../cron/service/jobs-tool-policy.js");
    const { applyJobPatch } = await import("../cron/service/jobs.js");
    const { admitGatewayCronOccurrence, runGatewayCronSessionEvent } =
      await import("./server-cron-event-dispatch.js");
    const { setOpenClawIdTunnelPrincipalLookup } =
      await import("./openclaw-id/tunnel-principal.js");
    const { captureScheduledOperatorSource } =
      await import("../agents/operator-run-recovery-source.js");
    const { captureGatewayAuthPolicy } = await import("./auth-policy.js");
    const { prepareGatewayOperatorRunAuthority } = await import("./operator-run-authority.js");
    const { createRequestGatewayMethodRegistry } = await import("./server-methods.js");
    const { persistDevices } = await import("./operator-run-recovery.test-support.js");
    const { resolveAuthenticatedDeviceTokenIdentity } =
      await import("../infra/device-pairing-identity.js");
    const { loadPairedDevicePairingStoreRecordReadOnly } =
      await import("../infra/device-pairing-store-readonly.js");
    const { SharedGatewaySessionGenerationState } =
      await import("./server-shared-auth-generation.js");
    const proxyUser = "wake-writer@example.test";
    const shared = kind === "shared-token" || kind === "shared-password";
    const authMethod =
      kind === "paired-token" || kind === "shared-token"
        ? "token"
        : kind === "shared-password"
          ? "password"
          : kind === "local-none"
            ? "none"
            : kind;
    const auth =
      kind === "trusted-proxy"
        ? {
            mode: "trusted-proxy" as const,
            trustedProxy: { userHeader: "x-wake-user", allowUsers: [proxyUser] },
            identityScopes: { [proxyUser]: ["operator.write" as const] },
          }
        : kind === "local-none"
          ? { mode: "none" as const }
          : kind === "shared-password"
            ? { mode: "password" as const, password: "synthetic-wake-password" }
            : {
                mode: "token" as const,
                token: "synthetic-wake-token",
                allowTailscale: kind === "tailscale",
                identityScopes: { [proxyUser]: ["operator.write" as const] },
              };
    await runEventFixture(`deferred-${kind}-wake`, onTestFinished, async (state) => {
      const cfg = await configureEventState(state, {
        session: { mainKey: "resume-principal" },
        gateway: {
          mode: "local",
          auth,
          roles: {
            default: "writer",
            definitions: {
              writer: { scopes: writerScopes, agents: "*", sessions: { others: "write" } },
              reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
            },
          },
        },
        tools: { profile: "full", codeMode: false, toolSearch: false },
      });
      const { profile } = fixture(cfg);
      await setCanonicalUserProfileRole(profile.id, "writer");
      const owner = ensureGatewayOwnerProfile("Gateway owner");
      const deferredTarget = ensureProfileForEmail("deferred-target@example.test");
      const controlTarget = ensureProfileForEmail("owner-control@example.test");
      await setCanonicalUserProfileRole(deferredTarget.id, "writer");
      await setCanonicalUserProfileRole(controlTarget.id, "writer");
      assignSessionOwner(scope, {
        owner: { type: "human", id: owner.id },
        assignedBy: { type: "system", id: "fixture" },
      });
      await prepareUserProfileCatalog();
      const client = createOperatorClient({
        profileId: shared || kind === "local-none" ? owner.id : profile.id,
        scopes: ["operator.write"],
      });
      client.connect.client.id = "cli";
      client.connect.client.mode = "cli";
      client.internal = {
        authenticatedOperator: true,
        operatorAccessAuthority: null,
        ...(kind === "local-none" ? { isLocalClient: true } : {}),
      };
      client.authPolicy = captureGatewayAuthPolicy(cfg, {
        role: "operator",
        authMethod,
        verifiedIdentity: kind === "trusted-proxy" || kind === "tailscale" ? proxyUser : undefined,
      });
      if (shared) {
        client.usesSharedGatewayAuth = true;
        client.sharedGatewaySessionGeneration = "wake-shared-generation";
      }
      const ownerDevice = pairedOperator();
      const writerDevice = {
        ...pairedOperator(),
        deviceId: "wake-writer-device",
        approvedScopes: ["operator.write"],
        tokens: {
          operator: {
            token: "synthetic-writer-device-token",
            role: "operator",
            scopes: ["operator.write"],
            createdAtMs: 1,
          },
        },
      };
      persistDevices(
        state.stateDir,
        kind === "paired-token" ? [ownerDevice, writerDevice] : [ownerDevice],
        "both",
      );
      const attachDevice = async (
        target: typeof client,
        device: typeof ownerDevice,
        scopes: string[],
      ) => {
        target.connect.device = {
          id: device.deviceId,
          publicKey: device.publicKey,
          signature: "fixture-signature",
          signedAt: 1,
          nonce: "fixture-nonce",
        };
        target.internal!.operatorDeviceScopeCeiling = scopes;
        target.internal!.operatorDeviceTokenIdentity = resolveAuthenticatedDeviceTokenIdentity(
          await loadPairedDevicePairingStoreRecordReadOnly(device.deviceId),
          {
            role: "operator",
            publicKey: device.publicKey,
            token: device.tokens!.operator!.token,
            scopes,
          },
        )!;
        expect(target.internal!.operatorDeviceTokenIdentity).toBeDefined();
      };
      if (kind === "paired-token") {
        await attachDevice(client, writerDevice, ["operator.write"]);
      }
      const contextParams = makeContextParams();
      if (shared) {
        contextParams.runtime.sharedGatewaySessionGenerationState =
          new SharedGatewaySessionGenerationState({
            current: "wake-shared-generation",
            required: null,
          });
      }
      contextParams.runtime.getAttachedGatewayMethodRegistry = () =>
        createRequestGatewayMethodRegistry();
      const context = createGatewayRequestContext(contextParams);
      context.getRuntimeConfig = context.getCommittedRuntimeConfig = () => cfg;
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const warnings = vi.fn();
      let adapter = createGatewayCronTargetResolver(
        state.env,
        { warn: warnings },
        resolveGatewayContext,
      );
      const storePath = state.stateDir + "/jobs.json";
      let now = Date.now();
      const occurrenceSettling = Promise.withResolvers<void>();
      const createCron = () =>
        new CronService(
          cronTestDeps({
            storePath,
            defaultAgentId: "main",
            nowMs: () => now,
            ...adapter,
            restoreDeferredSessionEvents: async (job) => {
              const settle = await adapter.restoreDeferredSessionEvents(job);
              return (
                settle &&
                (async () => {
                  if (
                    lifecycle === "pending-one-shot" &&
                    job.payload.kind === "agentTurn" &&
                    job.payload.skipIfScratchEmpty
                  ) {
                    occurrenceSettling.resolve();
                  }
                  await settle();
                })
              );
            },
            resolveSessionEventTarget: adapter.resolveCronTarget,
            admitScheduledOccurrence: ({ job }) =>
              admitGatewayCronOccurrence(job, adapter.resolveCronAgent),
            runSessionEvent: (request) =>
              runGatewayCronSessionEvent(request, adapter.resolveCronTarget, storePath),
          }),
        );
      let cron = createCron();
      contextParams.runtime.runtimeState.cronState.cron = cron;
      const connection = new AbortController();
      const request = captureGatewayDeviceRevocation(
        context,
        { deviceId: "deferred-wake-writer", role: "operator" },
        () => !connection.signal.aborted,
        connection.signal,
        { isCurrent: () => true, subscribe: () => () => {} },
      );
      const rpcScope = {
        context,
        client,
        resolveGatewayContext,
        hasCurrentClientAuthority: request.isCurrent,
        isWebchatConnect: () => false,
      };
      const ownerClient = createOperatorClient({ profileId: owner.id, scopes: ["operator.admin"] });
      ownerClient.internal = {
        authenticatedOperator: true,
        operatorAccessAuthority: null,
        controlUiAdmin: true,
      };
      await attachDevice(ownerClient, ownerDevice, ["operator.admin"]);
      ownerClient.authPolicy = captureGatewayAuthPolicy(cfg, {
        role: "operator",
        authMethod: "token",
      });
      const writerAdmission = (await prepareGatewayOperatorRunAuthority({
        client,
        context,
        sourceAuthority: null,
      }))!;
      expect(writerAdmission.authority.grant.owner).toBe(false);
      expect(writerAdmission.authority.scopes).toEqual(["operator.write"]);
      if (kind === "local-none") {
        expect(writerAdmission.authority.recoverySnapshot).toBeUndefined();
      } else {
        expect(writerAdmission.authority.recoverySnapshot).toBeDefined();
      }
      const ownerAdmission = (await prepareGatewayOperatorRunAuthority({
        client: ownerClient,
        context,
        sourceAuthority: null,
      }))!;
      const ownerSource = captureScheduledOperatorSource({
        authority: ownerAdmission.authority,
        agentId: "main",
        sourceRunId: "wake-owner-source",
        independent: true,
      });
      expect(ownerAdmission.authority.grant.owner).toBe(true);
      expect(ownerSource).toBeDefined();
      const holdStarted = Promise.withResolvers<void>();
      const releaseHold = Promise.withResolvers<void>();
      const deferredReceipt =
        Promise.withResolvers<ReturnType<typeof enqueueSessionEventForHost>>();
      const deferredStarted = Promise.withResolvers<void>();
      const observed: Array<{
        marker: string;
        owner: boolean | undefined;
        profileId: string | undefined;
        result: unknown;
      }> = [];
      vi.mocked(runEmbeddedAgent)
        .mockReset()
        .mockImplementation(async (params) => {
          if (params.prompt.includes("WAKE-HOLD")) {
            await startEmbeddedTurn(params, "hold destination");
            holdStarted.resolve();
            await releaseHold.promise;
            return { payloads: [{ text: "Handled first" }], meta: { durationMs: 1 } };
          }
          const marker = ["WAKE-IMMEDIATE", "WAKE-DEFERRED", "WAKE-OWNER", "WAKE-OTHER"].find(
            (value) => params.prompt.includes(value),
          );
          if (marker === "WAKE-DEFERRED") {
            deferredStarted.resolve();
          }
          const { admittedRunContext, tools, close } = await openEventToolHost(
            params,
            "deferred wake",
            { includeOpenClawTools: true },
          );
          try {
            const authority = readAdmittedRunOperatorAuthority(admittedRunContext);
            const tool = tools.find((candidate) => candidate.name === "gateway");
            const result = tool
              ? await tool.execute("wake-role-change", {
                  action: "users.setRole",
                  profileId:
                    marker === "WAKE-OWNER" || marker === "WAKE-OTHER"
                      ? controlTarget.id
                      : deferredTarget.id,
                  role: "reader",
                })
              : { absent: true };
            observed.push({
              marker: marker ?? "missing",
              owner: params.senderIsOwner,
              profileId: authority?.profileId,
              result,
            });
          } finally {
            close();
          }
          return { payloads: [{ text: "Handled" }], meta: { durationMs: 1 } };
        });
      try {
        const job = await cron.add(
          cronTestInput({
            name: "Owner receiver",
            agentId: "main",
            sessionTarget: "main",
            payload: { kind: "agentTurn", message: "WAKE-OWNER" },
            delivery: { mode: "none" },
          }),
          {
            createdActor: { type: "human", source: "profile", id: owner.id },
            scheduledToolPolicy: { version: 1, mode: "trusted" },
            operatorSource: ownerSource,
          },
        );
        expect(adapter.resolveCronTarget()).toMatchObject(scope);
        const ownerControl = await withPluginRuntimeGatewayContextResolver(
          resolveGatewayContext,
          () => cron.run(job.id, "force"),
          { inheritRequestScope: false },
        );
        expect(ownerControl).toMatchObject({ ok: true, ran: true });
        expect(ensureProfileForEmail("owner-control@example.test").role).toBe("reader");
        if (lifecycle === "pending-one-shot" || lifecycle === "failed-one-shot") {
          const patch = {
            schedule: { kind: "at" as const, at: new Date(now + 60_000).toISOString() },
            payload: {
              kind: "agentTurn" as const,
              message: "WAKE-OWNER",
              skipIfScratchEmpty: true,
            },
            deleteAfterRun: true,
          };
          const nextJob = structuredClone(job);
          applyJobPatch(nextJob, patch, { defaultAgentId: "main", scheduleValidationNowMs: now });
          await cron.update(job.id, patch, {
            operatorSource: ownerSource,
            operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(nextJob),
          });
          await cron.writeScratch(job.id, { content: "" });
        }
        const wake = async (mode: "now" | "next-heartbeat", text: string, requester = client) => {
          const params = { mode, text };
          const respond = vi.fn();
          const source = { ...rpcScope, client: requester };
          await withPluginRuntimeGatewayRequestScope(source, () =>
            cronWakeHandler({
              ...source,
              req: { type: "req", id: text, method: "wake", params },
              respond,
              params,
            }),
          );
          expect(respond).toHaveBeenCalledWith(true, { ok: true }, undefined);
        };
        const enqueue = eventHandoff.enqueueSessionEventForHost;
        using handoff = vi
          .spyOn(eventHandoff, "enqueueSessionEventForHost")
          .mockImplementation((text, options, retry) => {
            const receipt = enqueue(text, options, retry);
            if (text === "WAKE-DEFERRED") {
              deferredReceipt.resolve(receipt);
            }
            return receipt;
          });
        await wake("now", "WAKE-IMMEDIATE");
        const immediate = handoff.mock.results.at(-1);
        expect.assert(immediate?.type === "return");
        await withinTest(immediate.value.settled, signal);
        await wake("next-heartbeat", "WAKE-DEFERRED");
        if (kind === "trusted-proxy" && lifecycle === "unchanged") {
          await wake("next-heartbeat", "WAKE-OTHER", ownerClient);
        }
        if (lifecycle === "restart") {
          cron.stop();
          await cron.waitForIdle();
          const { resetSystemEventsForTest } = await import("../infra/system-events.js");
          resetSystemEventsForTest();
          adapter = createGatewayCronTargetResolver(
            state.env,
            { warn: warnings },
            resolveGatewayContext,
          );
          cron = createCron();
          contextParams.runtime.runtimeState.cronState.cron = cron;
          await cron.readJob(job.id);
        } else if (lifecycle === "demoted") {
          await setCanonicalUserProfileRole(profile.id, "reader");
        } else if (lifecycle === "revoked") {
          const { revokeDeviceToken } = await import("../infra/device-pairing-tokens.js");
          await revokeDeviceToken({
            deviceId: writerDevice.deviceId,
            role: "operator",
            baseDir: state.stateDir,
          });
        }
        const held = lifecycle.startsWith("pending")
          ? withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
              enqueueSessionEventForHost("WAKE-HOLD", {
                ...scope,
                source: "task",
                abortSignal: signal,
                deliver: false,
              }),
            )
          : undefined;
        if (held) {
          await withinTest(holdStarted.promise, signal);
        }
        now = (cron.getJob(job.id)?.state.nextRunAtMs ?? now + 60_000) + 1;
        const openInbox = async () => {
          const { sha256Hex } = await import("@openclaw/normalization-core/node-crypto");
          const { resolveDefaultCronStorePath } = await import("../cron/store/paths.js");
          const { createCorePluginStateKeyedStore } =
            await import("../plugin-state/plugin-state-store.js");
          return createCorePluginStateKeyedStore<{ text: string }>({
            ownerId: "core:cron-deferred-notices",
            namespace: sha256Hex(JSON.stringify([resolveDefaultCronStorePath(state.env), job.id])),
            retention: "retained",
            env: state.env,
          });
        };
        if (lifecycle === "failed-one-shot") {
          const worker = await import("../plugin-state/plugin-state-worker-client.js");
          using read = vi
            .spyOn(worker, "listPluginStateInWorker")
            .mockRejectedValueOnce(new Error("Invalid input"));
          await withPluginRuntimeGatewayContextResolver(
            resolveGatewayContext,
            () => cron.run(job.id, "due"),
            { inheritRequestScope: false },
          );
          expect(read).toHaveBeenCalledOnce();
          const failed = cron.getJob(job.id);
          expect.assert(failed);
          expect(failed).toMatchObject({
            enabled: false,
            state: { lastRunStatus: "error" },
          });
          expect(observed.some((entry) => entry.marker === "WAKE-DEFERRED")).toBe(false);
          const store = await openInbox();
          const before = await store.entries();
          expect(before).toHaveLength(1);
          const schedule = { kind: "every" as const, everyMs: 120_000 };
          const edited = structuredClone(failed);
          applyJobPatch(
            edited,
            { schedule },
            { defaultAgentId: "main", scheduleValidationNowMs: now },
          );
          const mutation = await import("../cron/service/runtime-mutation.js");
          using _ = vi
            .spyOn(mutation, "runCronRuntimeMutation")
            .mockRejectedValueOnce(new Error("edit rejected"));
          await expect(
            cron.update(
              job.id,
              { schedule },
              {
                operatorSource: ownerSource,
                operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(edited),
              },
            ),
          ).rejects.toThrow("edit rejected");
          expect(await store.entries()).toEqual(before);
        }
        const running = withPluginRuntimeGatewayContextResolver(
          resolveGatewayContext,
          () => cron.run(job.id, "force"),
          { inheritRequestScope: false },
        );
        if (held) {
          const receipt = await withinTest(deferredReceipt.promise, signal);
          await expect(withinTest(receipt.accepted, signal)).resolves.toEqual({ ok: true });
          const store = await openInbox();
          expect((await store.entries()).map(({ value }) => value.text)).toEqual(["WAKE-DEFERRED"]);
          await adapter.restoreDeferredSessionEvents({
            ...job,
            state: { ...job.state, runningAtMs: now },
          });
          expect(handoff.mock.calls.filter(([text]) => text === "WAKE-DEFERRED")).toHaveLength(1);
          if (lifecycle === "pending-disabled") {
            await cron.update(job.id, { enabled: false });
          } else if (lifecycle === "pending-removed") {
            await cron.remove(job.id);
          } else if (lifecycle === "pending-rescheduled") {
            const schedule = { kind: "every" as const, everyMs: 120_000 };
            await cron.update(
              job.id,
              { schedule },
              {
                operatorSource: ownerSource,
                operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision({
                  ...job,
                  schedule,
                }),
              },
            );
          } else if (lifecycle === "pending-one-shot") {
            await withinTest(occurrenceSettling.promise, signal);
          }
          const beforeRetirement =
            lifecycle === "pending-one-shot"
              ? awaitGateBeforeSettlement(
                  deferredStarted.promise,
                  running,
                  "The one-shot retired before its accepted manual event started",
                )
              : undefined;
          releaseHold.resolve();
          await withinTest(Promise.all([held.settled, beforeRetirement]), signal);
        }
        const runResult = await withinTest(running, signal);
        if (lifecycle === "failed-one-shot") {
          expect(handoff.mock.calls.filter(([text]) => text === "WAKE-DEFERRED")).toHaveLength(1);
          const receipt = await withinTest(deferredReceipt.promise, signal);
          await withinTest(receipt.settled, signal);
        }
        if (lifecycle === "pending-rescheduled") {
          expect(observed.find((entry) => entry.marker === "WAKE-DEFERRED")).toBeUndefined();
          now = (cron.getJob(job.id)?.state.nextRunAtMs ?? now + 120_000) + 1;
          await withPluginRuntimeGatewayContextResolver(
            resolveGatewayContext,
            () => cron.run(job.id, "force"),
            { inheritRequestScope: false },
          );
        }
        expect(observed.find((entry) => entry.marker === "WAKE-IMMEDIATE")?.result).toMatchObject({
          details: { gated: true },
        });
        expect(runResult).toMatchObject({ ok: true, ran: true });
        if (lifecycle === "pending-one-shot") {
          expect(cron.getJob(job.id)).toBeUndefined();
        }
        const deferred = observed.find((entry) => entry.marker === "WAKE-DEFERRED");
        if (
          lifecycle === "demoted" ||
          lifecycle === "revoked" ||
          lifecycle === "pending-disabled" ||
          lifecycle === "pending-removed"
        ) {
          expect(deferred).toBeUndefined();
        } else {
          expect(deferred, JSON.stringify(warnings.mock.calls)).toMatchObject({
            owner: false,
            profileId: client.authenticatedUserProfile!.profileId,
            result: { details: { gated: true } },
          });
        }
        const { readVisibleSessionTranscriptMessageEntries } =
          await import("../plugin-sdk/session-transcript-runtime.js");
        const { projectChatDisplayMessages } = await import("./chat-display-projection.core.js");
        const entries = await readVisibleSessionTranscriptMessageEntries({ ...scope, sessionId });
        expect(
          projectChatDisplayMessages(entries.map(({ message }) => message)).filter((message) =>
            JSON.stringify(message).includes("original sign-in could not be authorized"),
          ),
        ).toHaveLength(
          !deferred && lifecycle !== "pending-disabled" && lifecycle !== "pending-removed" ? 1 : 0,
        );
        expect(ensureProfileForEmail("deferred-target@example.test").role).toBe("writer");
        if (kind === "trusted-proxy" && lifecycle === "unchanged") {
          expect(observed.find((entry) => entry.marker === "WAKE-OTHER")).toMatchObject({
            owner: true,
            profileId: owner.id,
          });
        }
      } finally {
        releaseHold.resolve();
        cron.stop();
        await cron.waitForIdle();
        request.release();
        connection.abort();
        ownerAdmission.release();
        writerAdmission.release();
        setOpenClawIdTunnelPrincipalLookup(undefined);
        setOpenClawIdMemberAccountLookup(undefined);
      }
    });
  },
);
