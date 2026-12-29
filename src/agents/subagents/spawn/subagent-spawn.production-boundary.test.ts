// oxfmt-ignore
import { installSpawnBoundaryFixture } from "./subagent-spawn.production-boundary.fixture.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { readAgentRuntimeExecutionLineage } from "../../../gateway/agent-runtime-execution-lineage.js";
import { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "../../../gateway/server-plugin-runtime-client.js";
import {
  claimAgentRunContext,
  claimAgentRunDelegatedAuthority,
  hasLiveAgentRunContext,
  releaseAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../../infra/agent-run-registry.js";
import { withTimeout } from "../../../infra/fs-safe.js";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import {
  getRpcSource,
  getRpcSourceIdentity,
} from "../../../sessions/session-controller.rpc-sources.js";
import { normalizeAcceptedSessionSpawnResult } from "../../accepted-session-spawn.js";
import {
  createOperationalRunInstanceRef,
  getAdmittedRunDelegatedAuthority,
  resolveAdmittedRunActiveAssertion,
  resolvePreparedRunAdmission,
} from "../../admitted-run-context.js";
import { assertAgentHarnessExecutionEnvironment } from "../../harness/execution-environment.js";
import type { AgentHarness } from "../../harness/types.js";
import { registerNativePluginListCases } from "../../plugin-native-subagent.list.test-support.js";
import { getPreparedModelRuntimeMocks } from "../../prepared-model-runtime.test-harness.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../tools/gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  callInProcessGatewayTool,
} from "../../tools/in-process-gateway.js";
import { createSessionsSpawnTool } from "../../tools/sessions-spawn-tool.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { resolveSubagentSessionStatus } from "../registry/subagent-session-metrics.js";
import {
  activateSwarmRun,
  closeSwarmScheduler,
  holdQueuedSwarmRun,
  releaseSwarmRun,
  reserveSwarmRun,
} from "../swarm/swarm-scheduler.js";
import { cleanupProvisionalSession } from "./subagent-spawn-cleanup.js";
import { callSubagentGateway } from "./subagent-spawn-gateway.js";
import { registerAccessRequestSpawnCases } from "./subagent-spawn.access-request.test-support.js";
import { registerAccessStateSpawnCases } from "./subagent-spawn.access-state.test-support.js";
import { registerCollectorResultSpawnCases } from "./subagent-spawn.collector-results.test-support.js";
import { registerGuestSpawnCases } from "./subagent-spawn.guest.test-support.js";
import { registerParticipantSpawnCases } from "./subagent-spawn.participants.test-support.js";
import { registerNativePluginSpawnCases } from "./subagent-spawn.plugin-native.test-support.js";
import { readBoundExecutionState } from "./subagent-spawn.production-boundary.diagnostics.test-support.js";
import {
  createBoundSpawnInvocation,
  createSpawnBoundaryParent,
  createSpawnOperatorSource,
  holdSpawnCapacity,
  prepareIsolatedChildAdmissionProof,
} from "./subagent-spawn.production-boundary.test-support.js";
import { registerRequestCustodySpawnCases } from "./subagent-spawn.request-custody.test-support.js";
import { registerYieldedRequesterBatchCase } from "./subagent-spawn.requester-yield.test-support.js";
import { registerOperatorSpawnRollbackCases } from "./subagent-spawn.rollback.test-support.js";
import { registerTalkSpawnCases } from "./subagent-spawn.talk.test-support.js";
import { throwBoundFailures } from "./subagent-spawn.test-helpers.js";
import { registerToolUsageRankingSpawnCase } from "./subagent-spawn.tool-usage-ranking.test-support.js";
import { registerManagedWorktreeSpawnCases } from "./subagent-spawn.worktree.test-support.js";

async function collectFailures(failures: unknown[], ...actions: (() => unknown)[]) {
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      failures.push(error);
    }
  }
}

registerNativePluginListCases();

describe("recursive spawn production boundary", () => {
  const boundSpawnFixture = installSpawnBoundaryFixture();
  const {
    createBoundParent,
    createBoundGateway,
    closeBoundGateway,
    runEmbeddedAgent,
    waitForEmbeddedRun,
    holdModelRun,
    readSession,
    parentSessionKey,
    parentRunId,
  } = boundSpawnFixture;

  it.each([
    ["owner", "456", true],
    ["guest", "789", false],
  ] as const)(
    "fences remembered native consent for a child spawned by a channel %s",
    async (_sender, senderId, owner) => {
      const runtimeConfig = boundSpawnFixture.config();
      await boundSpawnFixture.configure(
        {
          ...runtimeConfig,
          commands: { ownerAllowFrom: ["telegram:456"] },
          agents: {
            ...runtimeConfig.agents,
            entries: { main: { nativeRuntimeConsent: ["native-fixture"] } },
          },
        },
        false,
      );
      const bound = await createSpawnBoundaryParent({
        stateDir: boundSpawnFixture.stateDir(),
        parentSessionKey,
        parentRunId,
        requesterOrigin: { sessionKey: parentSessionKey, messageProvider: "telegram", senderId },
      });
      const { runtime } = await createBoundGateway(bound);
      const harness: AgentHarness = {
        id: "native-fixture",
        label: "Native fixture",
        executionEnvironment: "host-only",
        supports: () => ({ supported: true }),
        runAttempt: async () => {
          throw new Error("unused");
        },
      };
      let consented: boolean | undefined;
      const modelRun = holdModelRun(bound, "child complete", async (params) => {
        consented = (await assertAgentHarnessExecutionEnvironment(harness, params)).consented;
        const admitted = await resolvePreparedRunAdmission({
          runId: params.runId,
          runtimeKind: "embedded",
          admittedRunContext: params.admittedRunContext,
          preparedRunAdmission: params.preparedRunAdmission,
        });
        const active = expectDefined(resolveAdmittedRunActiveAssertion(admitted), "active child");
        active();
      });
      let childRunId: string | undefined;
      const failures: unknown[] = [];
      try {
        const result = await createBoundSpawnInvocation(
          bound,
          { context: "isolated" },
          undefined,
          true,
        )();
        const details = result.details as { childSessionKey: string; runId: string };
        childRunId = details.runId;
        await waitForEmbeddedRun(bound, details.runId, modelRun.started);
        expect(runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({ senderIsOwner: owner });
        expect(consented).toBe(owner);
      } catch (error) {
        failures.push(error);
      } finally {
        modelRun.finish();
        failures.push(...(await closeBoundGateway(bound, runtime, childRunId)));
        throwBoundFailures(failures);
      }
    },
  );

  async function childLauncher(
    bound: Awaited<ReturnType<typeof createSpawnBoundaryParent>>,
    params: Pick<
      Parameters<typeof runEmbeddedAgent>[0],
      "runId" | "sessionKey" | "sessionId" | "admittedRunContext" | "preparedRunAdmission"
    >,
  ) {
    const admitted = await resolvePreparedRunAdmission({
      runId: params.runId,
      runtimeKind: "embedded",
      admittedRunContext: params.admittedRunContext,
      preparedRunAdmission: params.preparedRunAdmission,
    });
    const sessionKey = expectDefined(params.sessionKey, "admitted child key");
    const caller = createAdmittedGatewayToolCallerIdentity({
      admittedRunContext: admitted,
      agentId: "main",
      sessionKey,
    });
    const tool = createSessionsSpawnTool({
      config: bound.cfg,
      agentSessionKey: sessionKey,
      expectedParentSessionId: params.sessionId,
      requesterTurnRunId: params.runId,
      requesterRunId: params.runId,
    });
    return (id: string, visible = false) =>
      withPluginRuntimeGatewayRequestScope(
        {
          context: bound.resolveGatewayContext(),
          resolveGatewayContext: bound.resolveGatewayContext,
          isWebchatConnect: () => false,
        },
        () =>
          withGatewayToolCallerIdentity(caller, () =>
            tool.execute(id, {
              task: "inspect",
              ...(visible ? { visible } : {}),
              context: "isolated",
              expectsCompletionMessage: false,
            }),
          ),
      );
  }

  it("shares two launch receipts across actual native Gateway descendants", async () => {
    await boundSpawnFixture.configure((cfg) => ({
      ...cfg,
      agents: {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          subagents: { maxLaunchesPerTask: 2, maxSpawnDepth: 5 },
        },
      },
    }));
    const bound = await createBoundParent();
    const { runtime } = await createBoundGateway(bound);
    const failures: unknown[] = [];
    let parentChildId: string | undefined;
    let leafId: string | undefined;
    const branch = holdModelRun(bound, "branch complete", async (params) => {
      const invoke = await childLauncher(bound, params);
      const accepted = await invoke("second");
      expect(accepted.details).toMatchObject({ status: "accepted" });
      leafId = expectDefined(normalizeAcceptedSessionSpawnResult(accepted), "nested receipt").runId;
      const refused = await invoke("third");
      expect(refused.details).toMatchObject({
        status: "forbidden",
        error: expect.stringContaining("maxLaunchesPerTask (2/2)"),
      });
    });
    const leaf = holdModelRun(bound, "leaf complete");
    try {
      const first = await createBoundSpawnInvocation(bound, {
        context: "isolated",
        expectsCompletionMessage: false,
      })("first");
      expect(first.details).toMatchObject({ status: "accepted" });
      parentChildId = expectDefined(
        normalizeAcceptedSessionSpawnResult(first),
        "branch receipt",
      ).runId;
      await withTimeout(branch.started, 15_000, { message: "branch not admitted" });
      const nestedId = expectDefined(leafId, "leaf");
      await waitForEmbeddedRun(bound, nestedId, leaf.started, 2);
      expect(subagentRuns.get(parentChildId)?.launchOrigin).toMatchObject({ taskId: parentRunId });
      expect(subagentRuns.get(nestedId)?.launchOrigin).toEqual(
        subagentRuns.get(parentChildId)?.launchOrigin,
      );
    } catch (error) {
      failures.push(error);
    } finally {
      leaf.finish();
      branch.finish();
      failures.push(...(await closeBoundGateway(bound, runtime, parentChildId)));
      throwBoundFailures(failures);
    }
    await expectFreshUserLaunch(parentSessionKey, 2, 3);
  });

  async function expectFreshUserLaunch(sessionKey: string, spent: number, calls: number) {
    const failures: unknown[] = [];
    const next = await createSpawnBoundaryParent({
      stateDir: boundSpawnFixture.stateDir(),
      parentSessionKey: sessionKey,
      parentRunId: "next-user-turn",
      requesterOrigin: {
        sessionKey,
        messageProvider: "telegram",
        senderId: "456",
      },
    });
    const fresh = await createBoundGateway(next);
    const child = holdModelRun(next, "fresh task complete");
    let freshRunId: string | undefined;
    try {
      const result = await createBoundSpawnInvocation(next, {
        context: "isolated",
        expectsCompletionMessage: false,
      })("first");
      expect(result.details).toMatchObject({ status: "accepted" });
      freshRunId = expectDefined(
        normalizeAcceptedSessionSpawnResult(result),
        "fresh receipt",
      ).runId;
      await waitForEmbeddedRun(next, freshRunId, child.started, calls);
      expect(
        readSession(next, sessionKey)?.$subagentTaskLaunches?.map((row) => [
          row.taskId,
          row.requests.length,
        ]),
      ).toEqual([
        [parentRunId, spent],
        [next.parentRunId, 1],
      ]);
    } catch (error) {
      failures.push(error);
    } finally {
      child.finish();
      failures.push(...(await closeBoundGateway(next, fresh.runtime, freshRunId)));
      throwBoundFailures(failures);
    }
  }

  async function createFollowupParent(limit = 3) {
    await boundSpawnFixture.configure((cfg) => ({
      ...cfg,
      tools: { ...cfg.tools, sessions: { visibility: "agent" } },
      agents: {
        ...cfg.agents,
        defaults: { ...cfg.agents?.defaults, subagents: { maxLaunchesPerTask: limit } },
      },
    }));
    return createSpawnBoundaryParent({
      stateDir: boundSpawnFixture.stateDir(),
      parentSessionKey: "agent:main:dashboard:sender",
      parentRunId,
    });
  }

  async function sendFollowup(
    bound: Awaited<ReturnType<typeof createSpawnBoundaryParent>>,
    sessionKey: string,
    input: string,
    source?: Pick<
      Parameters<typeof runEmbeddedAgent>[0],
      "runId" | "sessionKey" | "sessionId" | "admittedRunContext" | "preparedRunAdmission"
    >,
    callerOwnsCompletion = true,
  ) {
    const { createSessionsSendTool } = await import("../../tools/sessions-send-tool.js");
    const requester = source
      ? expectDefined(source.sessionKey, "relay source")
      : bound.parentSessionKey;
    const caller = createAdmittedGatewayToolCallerIdentity({
      agentId: "main",
      sessionKey: requester,
      admittedRunContext: source
        ? await resolvePreparedRunAdmission({
            runId: source.runId,
            runtimeKind: "embedded",
            admittedRunContext: source.admittedRunContext,
            preparedRunAdmission: source.preparedRunAdmission,
          })
        : bound.admitted,
    });
    return withPluginRuntimeGatewayRequestScope(
      {
        context: bound.resolveGatewayContext(),
        resolveGatewayContext: bound.resolveGatewayContext,
        isWebchatConnect: () => false,
      },
      () =>
        withGatewayToolCallerIdentity(caller, () =>
          createSessionsSendTool({
            config: bound.cfg,
            agentId: "main",
            agentSessionKey: requester,
            agentSessionId: source ? source.sessionId : "parent-session",
            requesterTurnRunId: source ? source.runId : bound.parentRunId,
            completionOwner: callerOwnsCompletion ? "caller" : undefined,
            idempotencyKey: input,
            callGateway: callAgentToolGatewayRequest,
          }).execute("send", {
            sessionKey,
            message: "work",
            mode: "followup",
            timeoutSeconds: 0,
          }),
        ),
    );
  }

  it.each([
    ["owned", "recipient"],
    ["sibling", "recipient"],
    ["owned", "sender"],
    ["sibling", "sender"],
    ["resumed sibling", "sender"],
    ["sibling", "both"],
    ["resumed sibling", "both"],
  ] as const)(
    "delivers an idle %s follow-up once with replayable %s history",
    async (kind, saturated) => {
      const { DEDUPE_MAX, DEDUPE_TTL_MS } = await import("../../../gateway/server-constants.js");
      const { createSessionRowProjection } =
        await import("../../../gateway/session-row-projection.js");
      const { bindSessionRowProjection } =
        await import("../../../gateway/session-row-projection-access.js");
      const bound = await createFollowupParent();
      const { runtime, context } = await createBoundGateway(bound);
      const sender = {
        agentId: "main",
        sessionKey: bound.parentSessionKey,
        sessionId: "parent-session",
      };
      const owner =
        kind === "owned"
          ? sender
          : { ...sender, sessionKey: "agent:main:dashboard:root", sessionId: "root" };
      const target = { ...sender, sessionKey: "agent:main:dashboard:idle", sessionId: "idle" };
      const origin = {
        ...owner,
        taskId: kind === "owned" && saturated === "recipient" ? parentRunId : "root-task",
      };
      const lineage = {
        parentSessionKey: owner.sessionKey,
        parentSessionId: owner.sessionId,
        spawnedBy: owner.sessionKey,
        spawnDepth: 1,
      };
      const updatedAt = Date.now();
      const launches = [
        {
          taskId: origin.taskId,
          updatedAt,
          requests: kind === "owned" ? ["target"] : ["sender", "target"],
        },
      ];
      const links = Array.from({ length: DEDUPE_MAX }, (_, index) => ({
        runId: "prior-" + index,
        origin,
        updatedAt,
      }));
      const input = "idle-followup";
      const held = holdModelRun(bound, "received");
      const failures: unknown[] = [];
      try {
        await upsertSessionEntryCore(owner, {
          sessionId: owner.sessionId,
          updatedAt,
          $subagentTaskLaunches: launches,
        });
        if (kind !== "owned") {
          await upsertSessionEntryCore(sender, {
            sessionId: sender.sessionId,
            updatedAt,
            ...lineage,
            $subagentLaunchTurns: [{ runId: parentRunId, origin, updatedAt }],
          });
        }
        const { prepareLaunchTurn, reserveTaskLaunch } =
          await import("./subagent-launch-budget.js");
        using clock =
          kind === "resumed sibling" ? vi.spyOn(Date, "now").mockReturnValue(updatedAt) : undefined;
        const predecessor = links[1]!.runId;
        if (kind === "resumed sibling") {
          links[0]!.updatedAt -= DEDUPE_TTL_MS;
          const claim = expectDefined(
            claimAgentRunContext(
              parentRunId,
              { ...sender, resumesRunId: predecessor },
              { trackOwner: true },
            ),
            "resumed sender",
          );
          onTestFinished(() => releaseAgentRunContext(parentRunId, claim));
        }
        if (saturated !== "recipient") {
          await upsertSessionEntryCore(sender, { $subagentLaunchTurns: links });
          expect(
            await prepareLaunchTurn({ ...sender, runId: parentRunId }, predecessor),
          ).toBeUndefined();
          expect(readSession(bound, sender.sessionKey)?.$subagentLaunchHistoryPruned).toBe(
            "untracked-turn",
          );
        }
        const targetLinks = saturated === "sender" ? [links[0]!] : links;
        await upsertSessionEntryCore(target, {
          sessionId: target.sessionId,
          updatedAt,
          ...lineage,
          $subagentLaunchTurns: targetLinks,
        });
        const projection = await createSessionRowProjection({ cfg: bound.cfg, modelCatalog: [] });
        onTestFinished(() => projection.dispose());
        bindSessionRowProjection(context, () => projection);
        const send = () => sendFollowup(bound, target.sessionKey, input);
        const sent = await send();
        expect(sent.details).not.toHaveProperty("error");
        expect(sent.details).toMatchObject({ status: "accepted", runId: input });
        await waitForEmbeddedRun(bound, input, held.started);
        const live = expectDefined(getRpcSource(input), "accepted follow-up");
        if (kind === "owned") {
          expect(subagentRuns.get(input)).toMatchObject({
            requesterSessionKey: sender.sessionKey,
            requesterTurnRunId: parentRunId,
          });
          if (saturated === "recipient") {
            expect(subagentRuns.get(input)?.launchOrigin).toMatchObject(origin);
          } else {
            expect(subagentRuns.get(input)?.launchOrigin).toBeUndefined();
          }
        } else {
          expect(subagentRuns.has(input)).toBe(false);
        }
        const params = expectDefined(runEmbeddedAgent.mock.calls[0]?.[0], "follow-up input");
        expect(params).toMatchObject({
          runId: input,
          sessionKey: target.sessionKey,
          sessionId: target.sessionId,
        });
        const invoke = await childLauncher(bound, params);
        expect((await invoke("untracked")).details).toMatchObject({
          status: "forbidden",
          error: expect.stringContaining("cannot safely track this continuation"),
        });
        if (kind === "resumed sibling" && saturated === "both") {
          const full = readSession(bound, target.sessionKey);
          expect(full?.$subagentLaunchHistoryPruned).toBe("untracked-turn");
          expect(full?.$subagentLaunchTurns).toEqual(targetLinks);
        }
        held.finish();
        await live.input.settlement.promise;
        clock?.mockReturnValue(updatedAt + 1);
        using dedupe = vi.spyOn(context.dedupe, "get");
        expect((await send()).details).toMatchObject({ status: "accepted", runId: input });
        expect(dedupe).toHaveBeenCalledWith(`agent:${input}`);
        expect(runEmbeddedAgent).toHaveBeenCalledOnce();
        const entry = readSession(bound, target.sessionKey);
        if (kind === "resumed sibling") {
          const senderLinks = readSession(bound, sender.sessionKey)?.$subagentLaunchTurns;
          expect(senderLinks?.find((link) => link.runId === parentRunId)?.origin).toEqual(origin);
          if (saturated === "sender") {
            expect(
              entry?.$subagentLaunchTurns?.find((link) => link.runId === input)?.origin,
            ).toBeNull();
          }
          expect(
            await reserveTaskLaunch({
              ...target,
              entry,
              limit: 3,
              turnId: input,
              requestId: "after-replay",
            }),
          ).toEqual({
            error: expect.stringContaining("cannot safely track this continuation"),
          });
        }
        expect(entry?.$subagentLaunchTurns?.filter((link) => link.origin)).toEqual(targetLinks);
        if (saturated === "sender") {
          expect(entry?.$subagentLaunchHistoryPruned).toBeUndefined();
          expect(entry?.$subagentLaunchTurns).toHaveLength(2);
        } else {
          expect(entry?.$subagentLaunchHistoryPruned).toBe("untracked-turn");
          expect(entry?.$subagentLaunchTurns).toHaveLength(DEDUPE_MAX);
        }
        expect(entry?.$subagentTaskLaunches).toBeUndefined();
        expect(await prepareLaunchTurn({ ...target, runId: links[0]!.runId })).toEqual(origin);
        expect(readSession(bound, owner.sessionKey)?.$subagentTaskLaunches).toEqual(launches);
        if (kind === "resumed sibling" && saturated === "both") {
          const fresh = holdModelRun(bound, "new follow-up");
          try {
            expect(
              (await sendFollowup(bound, target.sessionKey, "fresh-key")).details,
            ).toMatchObject({
              status: "accepted",
              runId: "fresh-key",
            });
            await waitForEmbeddedRun(bound, "fresh-key", fresh.started, 2);
            expect(
              await reserveTaskLaunch({
                ...target,
                entry: readSession(bound, target.sessionKey),
                limit: 3,
                turnId: "fresh-key",
                requestId: "first",
              }),
            ).toMatchObject({ origin: expect.objectContaining(origin) });
          } finally {
            fresh.finish();
          }
        }
      } catch (error) {
        failures.push(error);
      } finally {
        held.finish();
        failures.push(...(await closeBoundGateway(bound, runtime, input)));
        throwBoundFailures(failures);
      }
    },
  );

  it.each([
    ["live", false],
    ["live", true],
    ["idle return", false],
    ["host resume", true],
  ] as const)(
    "keeps only the resumed task restricted when an older child relays after overflow (%s, full child=%s)",
    async (path, fullChild) => {
      const { DEDUPE_MAX } = await import("../../../gateway/server-constants.js");
      const { createSessionRowProjection } =
        await import("../../../gateway/session-row-projection.js");
      const { bindSessionRowProjection } =
        await import("../../../gateway/session-row-projection-access.js");
      const { prepareLaunchTurn, reserveTaskLaunch } = await import("./subagent-launch-budget.js");
      const limit = 2;
      const bound = await createFollowupParent(limit);
      const { runtime, context } = await createBoundGateway(bound);
      const parent = {
        agentId: "main",
        sessionKey: bound.parentSessionKey,
        sessionId: "parent-session",
      };
      const reserve = (target: typeof parent, turnId: string, requestId: string) =>
        reserveTaskLaunch({
          ...target,
          entry: readSession(bound, target.sessionKey),
          limit,
          turnId,
          requestId,
        });
      const retain = async (task: string, id: string) => {
        const target = { ...parent, sessionKey: `agent:main:dashboard:${id}`, sessionId: id };
        const slot = await reserve(parent, task, id);
        if ("error" in slot) {
          throw new Error(slot.error);
        }
        await upsertSessionEntryCore(target, {
          sessionId: id,
          updatedAt: Date.now(),
          parentSessionKey: parent.sessionKey,
          parentSessionId: parent.sessionId,
          spawnedBy: parent.sessionKey,
          spawnDepth: 1,
        });
        await slot.bindTurn({ ...target, runId: id });
        slot.dispatch();
        return { target, origin: slot.origin };
      };
      const failures: unknown[] = [];
      const relay = holdModelRun(bound, "relayed");
      const related = holdModelRun(bound, "same task");
      const separate = holdModelRun(bound, "other task");
      try {
        const child = await retain("older", "child");
        const other = await retain("older", "other");
        const peer = await retain("current", "peer");
        await retain("current", "last");
        const charges = readSession(bound, parent.sessionKey)?.$subagentTaskLaunches;
        expect(charges?.map((row) => [row.taskId, row.requests.length])).toEqual([
          ["older", 2],
          ["current", 2],
        ]);
        const links = (origin: typeof peer.origin) =>
          Array.from({ length: DEDUPE_MAX }, (_, index) => ({
            runId: "prior-" + index,
            origin,
            updatedAt: Date.now(),
          }));
        await upsertSessionEntryCore(parent, { $subagentLaunchTurns: links(peer.origin) });
        if (fullChild) {
          await upsertSessionEntryCore(child.target, { $subagentLaunchTurns: links(child.origin) });
        }
        const claim = expectDefined(
          claimAgentRunContext(
            parentRunId,
            { ...parent, resumesRunId: "current" },
            { trackOwner: true },
          ),
          "resume",
        );
        onTestFinished(() => releaseAgentRunContext(parentRunId, claim));
        expect(await prepareLaunchTurn({ ...parent, runId: parentRunId })).toBeUndefined();
        expect(readSession(bound, parent.sessionKey)?.$subagentLaunchHistoryPruned).toBe(
          "untracked-turn",
        );
        const projection = await createSessionRowProjection({ cfg: bound.cfg, modelCatalog: [] });
        onTestFinished(() => projection.dispose());
        bindSessionRowProjection(context, () => projection);
        expect((await sendFollowup(bound, child.target.sessionKey, "relay")).details).toMatchObject(
          {
            status: "accepted",
            runId: "relay",
          },
        );
        await waitForEmbeddedRun(bound, "relay", relay.started);
        let source: NonNullable<Parameters<typeof sendFollowup>[3]> = expectDefined(
          runEmbeddedAgent.mock.calls[0]?.[0],
          "older child input",
        );
        expect(source).toMatchObject({ sessionKey: child.target.sessionKey, runId: "relay" });
        const denied = { error: expect.stringContaining("cannot safely track this continuation") };
        expect(await reserve(child.target, "relay", "helper")).toEqual(denied);
        const relayEntry = readSession(bound, child.target.sessionKey);
        if (fullChild) {
          expect(relayEntry?.$subagentLaunchHistoryPruned).toBe("untracked-turn");
          expect(relayEntry?.$subagentLaunchTurns).toHaveLength(DEDUPE_MAX);
        } else {
          expect(relayEntry?.$subagentLaunchHistoryPruned).toBeUndefined();
          expect(relayEntry?.$subagentLaunchTurns).toContainEqual(
            expect.objectContaining({
              runId: "relay",
              origin: null,
              restrictedOrigin: peer.origin,
            }),
          );
        }
        const idleRelay = async () => {
          const live = expectDefined(getRpcSource("relay"), "active relay");
          relay.finish();
          await live.input.settlement.promise;
          expect(getRpcSource("relay")).toBeUndefined();
        };
        if (path === "host resume") {
          const { emitAgentEvent } = await import("../../../infra/agent-events.js");
          const resumed = "relay-resumed";
          expect(subagentRuns.get("relay")).toMatchObject({
            childSessionKey: child.target.sessionKey,
            requesterTurnRunId: parentRunId,
          });
          emitAgentEvent({
            runId: "relay",
            sessionKey: child.target.sessionKey,
            stream: "lifecycle",
            data: { phase: "end", yielded: true, endedAt: Date.now() },
          });
          await vi.waitFor(() =>
            expect(subagentRuns.get("relay")?.pauseReason).toBe("sessions_yield"),
          );
          await idleRelay();
          source = await resumeCommand(bound, child.target, "relay", resumed);
          expect(subagentRuns.has("relay")).toBe(false);
          expect(subagentRuns.get(resumed)).toMatchObject({
            taskRunId: "relay",
            childSessionKey: child.target.sessionKey,
            requesterTurnRunId: parentRunId,
          });
          expect(await reserve(child.target, resumed, "after-resume")).toEqual(denied);
          expect(readSession(bound, child.target.sessionKey)?.$subagentLaunchTurns).toHaveLength(
            DEDUPE_MAX,
          );
        }
        for (const [recipient, id, held, calls] of [
          [peer, "to-current", related, 2],
          [other, "to-older", separate, 3],
        ] as const) {
          const sent = await sendFollowup(bound, recipient.target.sessionKey, id, source);
          expect(sent.details).toMatchObject({ status: "accepted", runId: id });
          await waitForEmbeddedRun(bound, id, held.started, calls);
        }
        expect([
          await reserve(peer.target, "to-current", "helper"),
          await reserve(other.target, "to-older", "helper"),
        ]).toMatchObject([denied, { origin: { ...other.target, taskId: "to-older" } }]);
        expect(readSession(bound, peer.target.sessionKey)?.$subagentTaskLaunches).toBeUndefined();
        if (path === "host resume") {
          const { prepareLaunchContinuation } = await import("./subagent-launch-budget.js");
          const entry = expectDefined(readSession(bound, child.target.sessionKey), "resumed child");
          const match = (sessionId: string) =>
            prepareLaunchContinuation({
              ...peer.target,
              runId: "to-current",
              sharedWith: { ...child.target, entry: { ...entry, sessionId } },
            });
          expect(await match(entry.sessionId)).toEqual({
            origin: null,
            restrictedOrigin: peer.origin,
          });
          expect(await match("replacement")).toBeUndefined();
          expect(subagentRuns.get("relay-resumed")?.launchOrigin).toBeUndefined();
        }
        if (path === "idle return") {
          await idleRelay();
          const turns = readSession(bound, child.target.sessionKey)?.$subagentLaunchTurns;
          expect(
            turns?.map(({ runId, origin, restrictedOrigin }) => [runId, origin, restrictedOrigin]),
          ).toEqual([
            ["child", child.origin, undefined],
            ["relay", null, peer.origin],
          ]);
          const back = holdModelRun(bound, "returned");
          try {
            const peerRun = expectDefined(runEmbeddedAgent.mock.calls[1]?.[0], "T peer");
            expect(peerRun.runId).toBe("to-current");
            const returned = await sendFollowup(
              bound,
              child.target.sessionKey,
              "back-to-child",
              peerRun,
            );
            expect(returned.details).toMatchObject({ status: "accepted", runId: "back-to-child" });
            await waitForEmbeddedRun(bound, "back-to-child", back.started, 4);
            expect(await reserve(child.target, "back-to-child", "helper")).toEqual(denied);
            expect(
              readSession(bound, child.target.sessionKey)?.$subagentTaskLaunches,
            ).toBeUndefined();
          } finally {
            back.finish();
          }
        }
        expect(readSession(bound, parent.sessionKey)?.$subagentTaskLaunches).toEqual(charges);
      } catch (error) {
        failures.push(error);
      } finally {
        separate.finish();
        related.finish();
        relay.finish();
        failures.push(...(await closeBoundGateway(bound, runtime, "relay")));
        throwBoundFailures(failures);
      }
    },
  );

  it.each(["spent", "unspent"] as const)(
    "keeps the task on a no-wait native self-send (%s)",
    async (budget) => {
      const { reserveTaskLaunch } = await import("./subagent-launch-budget.js");
      const { createSessionRowProjection } =
        await import("../../../gateway/session-row-projection.js");
      const { bindSessionRowProjection } =
        await import("../../../gateway/session-row-projection-access.js");
      const bound = await createFollowupParent(1);
      const { runtime, context } = await createBoundGateway(bound);
      const sessionKey = bound.parentSessionKey;
      const input = `self-${budget}`;
      const held = holdModelRun(bound, "received");
      const failures: unknown[] = [];
      const child = budget === "unspent" ? holdModelRun(bound, "child complete") : undefined;
      try {
        const projection = await createSessionRowProjection({ cfg: bound.cfg, modelCatalog: [] });
        onTestFinished(() => projection.dispose());
        bindSessionRowProjection(context, () => projection);
        if (budget === "spent") {
          const first = await reserveTaskLaunch({
            agentId: "main",
            sessionKey,
            storePath: bound.storePath,
            entry: readSession(bound, sessionKey),
            turnId: parentRunId,
            requestId: "first",
            limit: 1,
          });
          if ("error" in first) {
            throw new Error(first.error);
          }
          first.dispatch();
          expect(first.origin.taskId).toBe(parentRunId);
        }
        const send = () => sendFollowup(bound, sessionKey, input, undefined, budget === "unspent");
        const sent = await send();
        if (budget === "unspent") {
          expect((await send()).details).toMatchObject({ status: "accepted", runId: input });
        }
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        bound.admission.close();
        bound.parent.cleanup();
        expect(sent.details).not.toHaveProperty("error");
        expect(sent.details).toMatchObject({
          status: "accepted",
          runId: input,
          targetDisposition: "queued",
          delivery: { status: budget === "spent" ? "pending" : "skipped" },
        });
        await waitForEmbeddedRun(bound, input, held.started);
        const live = expectDefined(getRpcSource(input), "admitted self-send");
        const params = expectDefined(runEmbeddedAgent.mock.calls[0]?.[0], "self input");
        expect(params).toMatchObject({ runId: input, sessionKey, sessionId: "parent-session" });
        expect(live.adapter.questionRequester).toBeUndefined();
        expect(subagentRuns.has(input)).toBe(false);
        expect(live.adapter.subagentLaunchOrigin?.taskId).toBe(parentRunId);
        const invoke = await childLauncher(bound, params);
        if (child) {
          const first = await invoke("first");
          expect(first.details).toMatchObject({ status: "accepted" });
          const { runId } = expectDefined(
            normalizeAcceptedSessionSpawnResult(first),
            "first launch",
          );
          await waitForEmbeddedRun(bound, runId, child.started, 2);
          expect(subagentRuns.get(runId)?.launchOrigin?.taskId).toBe(parentRunId);
          const launched = expectDefined(getRpcSource(runId), "launched child");
          child.finish();
          await launched.input.settlement.promise;
        }
        expect((await invoke("extra")).details).toMatchObject({
          status: "forbidden",
          error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
        });
        held.finish();
        await live.input.settlement.promise;
        expect(runEmbeddedAgent).toHaveBeenCalledTimes(child ? 2 : 1);
        const saved = readSession(bound, sessionKey);
        expect(saved?.$subagentLaunchTurns).toMatchObject([
          { runId: input, origin: { taskId: parentRunId } },
        ]);
        expect(saved?.$subagentTaskLaunches).toMatchObject([
          { taskId: parentRunId, requests: [expect.any(String)] },
        ]);
      } catch (error) {
        failures.push(error);
      } finally {
        child?.finish();
        held.finish();
        failures.push(...(await closeBoundGateway(bound, runtime, input)));
        throwBoundFailures(failures);
      }
      if (budget === "spent") {
        await expectFreshUserLaunch(sessionKey, 1, 2);
      }
    },
  );

  it("funds a fresh peer input before an exec resume after unrelated launch history pruning", async () => {
    const { prepareLaunchTurn, bindLaunchTurn, reserveTaskLaunch } =
      await import("./subagent-launch-budget.js");
    const { createSessionRowProjection } =
      await import("../../../gateway/session-row-projection.js");
    const { bindSessionRowProjection } =
      await import("../../../gateway/session-row-projection-access.js");
    await boundSpawnFixture.configure((cfg) => ({
      ...cfg,
      tools: { ...cfg.tools, sessions: { visibility: "agent" } },
      agents: {
        ...cfg.agents,
        defaults: { ...cfg.agents?.defaults, subagents: { maxLaunchesPerTask: 1 } },
      },
    }));
    const bound = await createSpawnBoundaryParent({
      stateDir: boundSpawnFixture.stateDir(),
      parentSessionKey: "agent:main:dashboard:peer",
      parentRunId,
    });
    const { runtime, context } = await createBoundGateway(bound);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:receiver",
      sessionId: "receiver",
      storePath: bound.storePath,
    };
    const child = { ...target, sessionKey: "agent:main:subagent:kept", sessionId: "kept" };
    const input = "peer-initial";
    const held = holdModelRun(bound, "received");
    const failures: unknown[] = [];
    const receipts = () =>
      readSession(bound, target.sessionKey)?.$subagentTaskLaunches?.map((row) => [
        row.taskId,
        row.requests.length,
      ]);
    try {
      await upsertSessionEntryCore(target, {
        sessionId: target.sessionId,
        updatedAt: Date.now(),
        $subagentLaunchHistoryPruned: true,
        $subagentTaskLaunches: [{ taskId: "earlier", updatedAt: Date.now(), requests: ["spent"] }],
      });
      await upsertSessionEntryCore(child, {
        sessionId: child.sessionId,
        updatedAt: Date.now(),
        parentSessionKey: target.sessionKey,
        parentSessionId: target.sessionId,
        spawnedBy: target.sessionKey,
        spawnDepth: 1,
      });
      const projection = await createSessionRowProjection({ cfg: bound.cfg, modelCatalog: [] });
      onTestFinished(() => projection.dispose());
      bindSessionRowProjection(context, () => projection);
      const send = () => sendFollowup(bound, target.sessionKey, input);
      const paths = await import("../../../config/sessions/session-store-path.js");
      using prepare = vi.spyOn(paths, "preparePhysicalSessionStorePath");
      const first = await send();
      expect(first.details).not.toHaveProperty("error");
      expect(first.details).toMatchObject({ status: "accepted", runId: input });
      await waitForEmbeddedRun(bound, input, held.started);
      const live = expectDefined(getRpcSource(input), "peer input");
      expect(live.input.target?.physicalStorePath).toBeTruthy();
      expect(
        prepare.mock.calls.filter(([scope]) => scope.sessionKey === target.sessionKey),
      ).toHaveLength(0);
      expect(receipts()).toEqual([
        ["earlier", 1],
        [input, 0],
      ]);
      held.finish();
      await live.input.settlement.promise;
      const origin = expectDefined(
        await prepareLaunchTurn({ ...target, runId: "exec-wake" }, input),
        "exec resume",
      );
      await bindLaunchTurn(origin, { ...child, runId: "delegated" });
      const launch = (requestId: string) =>
        reserveTaskLaunch({
          ...child,
          turnId: "delegated",
          entry: readSession(bound, child.sessionKey),
          requestId,
          limit: 1,
        });
      const leaf = await launch("one");
      if ("error" in leaf) {
        throw new Error(leaf.error);
      }
      expect(leaf.origin.taskId).toBe(input);
      leaf.dispatch();
      expect((await send()).details).toMatchObject({ status: "accepted", runId: input });
      expect(await launch("two")).toEqual({
        error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
      });
      expect(receipts()).toEqual([
        ["earlier", 1],
        [input, 1],
      ]);
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    } catch (error) {
      failures.push(error);
    } finally {
      held.finish();
      failures.push(...(await closeBoundGateway(bound, runtime, input)));
      throwBoundFailures(failures);
    }
  });

  type LaunchTarget = { agentId: string; sessionKey: string; sessionId: string };
  type BoundParent = Awaited<ReturnType<typeof createSpawnBoundaryParent>>;

  async function resumeCommand(
    bound: BoundParent,
    child: LaunchTarget,
    previous: string,
    resumed: string,
  ) {
    const { prepareSystemAgentRunAdmission } = await import("../../admitted-run-context.js");
    const { createTestFollowupRun } =
      await import("../../../auto-reply/reply/agent-runner.test-fixtures.js");
    const { prepareReplySubagentContinuation } =
      await import("../../../auto-reply/reply/agent-runner-subagent.js");
    const { bindGatewayContextResolver } =
      await import("../../../plugins/runtime/gateway-request-scope.js");
    const turn: import("../../../auto-reply/reply/agent-runner-execution.types.js").AgentTurnParams =
      {
        commandBody: "fix it",
        followupRun: createTestFollowupRun(),
        sessionCtx: { Provider: "whatsapp", MessageSid: "msg" },
        opts: {},
        typingSignals: {
          mode: "message",
          shouldStartImmediately: false,
          shouldStartOnMessageStart: true,
          shouldStartOnText: true,
          shouldStartOnReasoning: false,
          signalRunStart: vi.fn(async () => {}),
          signalMessageStart: vi.fn(async () => {}),
          signalTextDelta: vi.fn(async () => {}),
          signalReasoningDelta: vi.fn(async () => {}),
          signalToolStart: vi.fn(async () => {}),
          signalExecutionActivity: vi.fn(async () => {}),
        },
        blockReplyPipeline: null,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        applyReplyToMode: (payload) => payload,
        shouldEmitToolResult: () => true,
        shouldEmitToolOutput: () => false,
        pendingToolTasks: new Set<Promise<void>>(),
        sessionKey: "main",
        getActiveSessionEntry: () => undefined,
        resolvedVerboseLevel: "off",
      };
    turn.sessionKey = child.sessionKey;
    turn.storePath = bound.storePath;
    turn.getActiveSessionEntry = () => readSession(bound, child.sessionKey);
    const run = turn.followupRun.run;
    run.agentId = child.agentId;
    run.sessionId = child.sessionId;
    run.inputProvenance = { kind: "internal_system", sourceTool: "exec" };
    run.internalEventExecution = {
      resumesRunId: previous,
      onStarted: vi.fn(),
      onTerminal: vi.fn(),
    };
    const admission = prepareSystemAgentRunAdmission(bound.cfg, resumed, run.agentId, "exec");
    const resumedClaim = expectDefined(
      claimAgentRunContext(resumed, { ...child, resumesRunId: previous }, { trackOwner: true }),
      "exec wake",
    );
    const close = () => {
      admission.close();
      releaseAgentRunContext(resumed, resumedClaim);
    };
    onTestFinished(close);
    await withPluginRuntimeGatewayRequestScope(
      {
        context: bound.resolveGatewayContext(),
        resolveGatewayContext: bound.resolveGatewayContext,
        isWebchatConnect: () => false,
      },
      () => prepareReplySubagentContinuation(turn, resumed, bound.cfg, admission),
    );
    const admittedRunContext = await admission.admit("embedded");
    bindGatewayContextResolver(admittedRunContext, bound.resolveGatewayContext);
    return { ...child, runId: resumed, admittedRunContext, close };
  }

  async function armCommand(
    bound: BoundParent,
    owner: LaunchTarget,
    runId: string,
    admittedRunContext: BoundParent["admitted"],
  ) {
    const { createProcessSessionFixture } =
      await import("../../bash-process-registry.test-helpers.js");
    const {
      addSession,
      deleteSession,
      getOwnedExecYieldWait,
      listOwnedYieldWaits,
      settleNotifyOnExit,
    } = await import("../../bash-process-registry.js");
    const { preparePhysicalSessionStorePath } =
      await import("../../../config/sessions/session-store-path.js");
    const { prepareExecExitNotification, maybeNotifyOnExit } =
      await import("../../bash-tools.exec-notify.js");
    const { settleExecProcessExit } = await import("../../bash-tools.exec-settlement.js");
    const { createRequesterYieldCallback } =
      await import("../../openclaw-tools.requester-yield.js");
    const handoff = await import("../../../auto-reply/reply/session-event-handoff.js");
    const { createDeferred } = await import("../../../../test/helpers/promise.js");
    const settled = createDeferred<{
      status: "completed";
      executionStarted: true;
      delivered: true;
    }>();
    const finish = () =>
      settled.resolve({ status: "completed", executionStarted: true, delivered: true });
    const child = owner.sessionKey !== bound.parentSessionKey;
    const proc = createProcessSessionFixture({ id: "wait-" + runId, backgrounded: true });
    Object.assign(proc, {
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      startedByRunId: runId,
      requiredSubagentHandoff: child,
    });
    const waits = () => listOwnedYieldWaits(runId);
    onTestFinished(() => {
      finish();
      settleNotifyOnExit(proc);
      deleteSession(proc.id);
    });
    const caller = createAdmittedGatewayToolCallerIdentity({
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      admittedRunContext,
    });
    await withPluginRuntimeGatewayRequestScope(
      {
        context: bound.resolveGatewayContext(),
        resolveGatewayContext: bound.resolveGatewayContext,
        isWebchatConnect: () => false,
      },
      () =>
        withGatewayToolCallerIdentity(caller, async () => {
          await prepareExecExitNotification(proc, child, true);
          expect(proc.notifySessionTarget).toMatchObject({
            agentId: owner.agentId,
            sessionKey: owner.sessionKey,
            sessionId: owner.sessionId,
          });
          addSession(proc);
          const claim = createRequesterYieldCallback({
            requesterTurnRunId: runId,
            requesterSessionKey: owner.sessionKey,
            requesterAgentId: owner.agentId,
            sessionId: owner.sessionId,
          });
          expect(await claim?.()).toEqual({ execWakeArmed: true });
        }),
    );
    expect(waits()).toContain(proc);
    const storePath = await preparePhysicalSessionStorePath({
      ...owner,
      storePath: bound.storePath,
    });
    const target = { ...owner, storePath };
    const waiter = () => getOwnedExecYieldWait(runId, target);
    expect(waiter()).toMatchObject(target);
    for (const field of ["agentId", "sessionKey", "sessionId", "storePath"] as const) {
      expect(getOwnedExecYieldWait(runId, { ...target, [field]: "other" })).toBeUndefined();
    }
    return {
      waiter,
      async exit() {
        using enqueue = vi.spyOn(handoff, "enqueueSessionEventForHost").mockReturnValue({
          id: "wake-" + runId,
          cancel: () => true,
          accepted: Promise.resolve({ ok: true }),
          settled: settled.promise,
        });
        proc.finalizing = true;
        await settleExecProcessExit({
          session: proc,
          outcome: {
            status: "completed",
            exitCode: 0,
            exitSignal: null,
            durationMs: Date.now() - proc.startedAt,
            aggregated: "",
            timedOut: false,
          },
          notifyOnExit: (session, status) =>
            maybeNotifyOnExit(session, status, child, bound.resolveGatewayContext),
          failureOutcome: (error) => {
            throw error;
          },
        });
        await vi.waitFor(() => expect(enqueue).toHaveBeenCalledOnce(), { timeout: 5000 });
        const wake = expectDefined(enqueue.mock.calls[0]?.[1], "exec handoff");
        expect(wake).toMatchObject({
          source: "exec",
          sessionKey: owner.sessionKey,
          resumesRunId: runId,
        });
        expect(proc.notifySessionTarget).toBeUndefined();
        expect(waits()).toContain(proc);
        expect(waiter()).toMatchObject(target);
        return expectDefined(wake.resumesRunId, "wake owner");
      },
      async settle() {
        finish();
        await vi.waitFor(() => expect(waits()).toHaveLength(0), { timeout: 5000 });
        expect(waiter()).toBeUndefined();
      },
    };
  }

  async function nextCommand(
    bound: BoundParent,
    owner: LaunchTarget,
    wake: Awaited<ReturnType<typeof resumeCommand>>,
    prior: Awaited<ReturnType<typeof armCommand>>,
  ) {
    const next = await armCommand(bound, owner, wake.runId, wake.admittedRunContext);
    wake.close();
    await prior.settle();
    expect(hasLiveAgentRunContext(wake.runId)).toBe(false);
    expect(getRpcSource(wake.runId)).toBeUndefined();
    return next;
  }

  it("retains an unspent task only while a command owes its exec wake", async () => {
    const { prepareLaunchTurn, reserveTaskLaunch } = await import("./subagent-launch-budget.js");
    const bound = await createFollowupParent(1);
    const { runtime } = await createBoundGateway(bound);
    const root = {
      agentId: "main",
      sessionKey: bound.parentSessionKey,
      sessionId: "parent-session",
      storePath: bound.storePath,
    };
    const read = () => readSession(bound, root.sessionKey);
    const rows = () => read()?.$subagentTaskLaunches;
    const receipt = () => rows()?.find((row) => row.taskId === parentRunId);
    const fresh = (runId: string) => prepareLaunchTurn({ ...root, runId, userTurn: true });
    const pressure = async (batch: number) => {
      for (let i = 0; i < 32; i++) {
        const runId = `later-${batch}-${i}`;
        await fresh(runId);
        await prepareLaunchTurn({ ...root, runId: `resume-${runId}` }, runId);
      }
    };
    const failures: unknown[] = [];
    try {
      await fresh("unrelated");
      const original = expectDefined(await fresh(parentRunId), "unspent root");
      expect(receipt()?.requests).toEqual([]);
      const cmd = await armCommand(bound, root, parentRunId, bound.admitted);
      bound.admission.close();
      bound.parent.cleanup();
      expect(getRpcSource(parentRunId)).toBeUndefined();
      expect(hasLiveAgentRunContext(parentRunId)).toBe(false);
      const now = Date.now;
      using clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 360_000);
      await pressure(1);
      expect(rows()?.some((row) => row.taskId === "unrelated")).toBe(false);
      expect.soft(receipt()?.requests).toEqual([]);
      const previous = await cmd.exit();
      await fresh("pending-handoff");
      expect(receipt()?.requests).toEqual([]);
      const resumed = await resumeCommand(bound, root, previous, "resumed-root");
      const next = await nextCommand(bound, root, resumed, cmd);
      clock.mockImplementation(() => now() + 720_000);
      await pressure(2);
      expect.soft(receipt()?.requests).toEqual([]);
      expect(read()?.$subagentLaunchTurns).toContainEqual(
        expect.objectContaining({ runId: resumed.runId, origin: original }),
      );
      const predecessor = await next.exit();
      await fresh("second-handoff");
      expect.soft(receipt()?.requests).toEqual([]);
      const wake = await resumeCommand(bound, root, predecessor, "final-root");
      const launch = (requestId: string) =>
        reserveTaskLaunch({ ...root, entry: read(), turnId: wake.runId, limit: 1, requestId });
      const first = await launch("first");
      expect(first).toMatchObject({ origin: original });
      if ("error" in first) {
        throw new Error(first.error);
      }
      first.dispatch();
      expect(await launch("extra")).toEqual({
        error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
      });
      expect(receipt()?.requests).toHaveLength(1);
      wake.close();
      expect(hasLiveAgentRunContext(wake.runId)).toBe(false);
      await next.settle();
      clock.mockImplementation(() => now() + 1_080_000);
      await pressure(3);
      expect(receipt()).toBeUndefined();
      expect(rows()).toHaveLength(32);
      expect(read()?.$subagentLaunchTurns).toHaveLength(32);
      const newTurn = "next-user-turn";
      await fresh(newTurn);
      expect(
        await reserveTaskLaunch({
          ...root,
          entry: read(),
          turnId: newTurn,
          limit: 1,
          requestId: "new",
        }),
      ).toMatchObject({ origin: { ...original, taskId: newTurn } });
    } catch (error) {
      failures.push(error);
    } finally {
      failures.push(...(await closeBoundGateway(bound, runtime)));
      throwBoundFailures(failures);
    }
  });

  it.each([
    { yielded: true, known: true, full: false, waits: false },
    { yielded: false, known: true, full: false, waits: false },
    { yielded: true, known: false, full: false, waits: false },
    { yielded: true, known: true, full: true, waits: false },
    { yielded: false, known: true, full: true, waits: false },
    { yielded: true, known: true, full: false, waits: true },
    { yielded: false, known: true, full: false, waits: true },
    { yielded: true, known: true, full: true, waits: true },
    { yielded: false, known: true, full: true, waits: true },
  ])(
    "preserves a restricted follow-up on its supervised child's completion (yielded=$yielded, known=$known, full=$full, waits=$waits)",
    async ({ yielded, known, full, waits }) => {
      const { DEDUPE_MAX } = await import("../../../gateway/server-constants.js");
      const { bindContinuationTurn, prepareLaunchTurn, reserveTaskLaunch } =
        await import("./subagent-launch-budget.js");
      const { mergeAcceptedSessionSpawnsForRun } = await import("../../accepted-session-spawn.js");
      const { materializeSessionProjection } =
        await import("./subagent-spawn.boundary-run.test-support.js");
      const registry = await import("../registry/subagent-registry.js");
      const announce = await import("../announce/subagent-announce.js");
      const actual = await vi.importActual<typeof announce>("../announce/subagent-announce.js");
      vi.mocked(announce.runSubagentAnnounceFlow).mockImplementation(
        actual.runSubagentAnnounceFlow,
      );
      const delivery = await import("../announce/subagent-announce-delivery.js");
      using delivered = vi.spyOn(delivery, "deliverSubagentAnnouncement");
      const bound = await createFollowupParent(1);
      const { context, runtime } = await createBoundGateway(bound);
      vi.mocked(runtime.lifecycle.waitForAgent).mockRestore();
      const requester = {
        agentId: "main",
        sessionKey: bound.parentSessionKey,
        sessionId: "parent-session",
        storePath: bound.storePath,
      };
      const related = known
        ? {
            agentId: "main",
            sessionKey: "agent:main:dashboard:root",
            sessionId: "root",
            taskId: "task",
          }
        : undefined;
      const childKey = "agent:main:dashboard:idle-child";
      const followup = "supervised-followup";
      const child = holdModelRun(bound, "Supervised result");
      const returned = holdModelRun(bound, "Handled result");
      const read = () => readSession(bound, requester.sessionKey);
      const launch = (turnId: string) =>
        reserveTaskLaunch({ ...requester, entry: read(), limit: 1, turnId, requestId: "helper" });
      const failures: unknown[] = [];
      let command: Awaited<ReturnType<typeof armCommand>> | undefined;
      let resumed: Awaited<ReturnType<typeof resumeCommand>> | undefined;
      const peerKey = (name: string) => `agent:main:dashboard:${name}`;
      try {
        if (full || waits) {
          const task = expectDefined(related, "restricted task");
          const other = { ...task, taskId: "other" };
          const updatedAt = Date.now();
          await upsertSessionEntryCore(requester, {
            $subagentLaunchTurns: Array.from({ length: DEDUPE_MAX - (full ? 1 : 2) }, (_, i) => ({
              runId: "older-" + i,
              origin: other,
              updatedAt,
            })),
          });
          for (const origin of [task, other]) {
            await upsertSessionEntryCore(
              { ...requester, sessionKey: peerKey(origin.taskId) },
              {
                sessionId: origin.taskId,
                updatedAt,
                $subagentLaunchTurns: [{ runId: "initial", origin, updatedAt }],
              },
            );
          }
        }
        await bindContinuationTurn(null, {
          ...requester,
          runId: parentRunId,
          restrictedOrigin: related,
        });
        expect(read()?.$subagentLaunchHistoryPruned).toBeUndefined();
        const denial = { error: expect.stringContaining("cannot safely track this continuation") };
        expect(await launch(parentRunId)).toEqual(denial);
        await upsertSessionEntryCore(
          { ...requester, sessionKey: childKey },
          {
            sessionId: "idle-child",
            updatedAt: Date.now(),
            parentSessionKey: requester.sessionKey,
            parentSessionId: requester.sessionId,
            spawnedBy: requester.sessionKey,
            spawnDepth: 1,
          },
        );
        await materializeSessionProjection(bound, context);
        const sent = await sendFollowup(bound, childKey, followup);
        expect(sent.details).toMatchObject({ status: "accepted", runId: followup });
        await waitForEmbeddedRun(bound, followup, child.started);
        const binding = readSession(bound, childKey)?.$subagentLaunchTurns?.find(
          (row) => row.runId === followup,
        );
        expect(binding?.origin).toBeNull();
        expect(binding?.restrictedOrigin).toEqual(related);
        const registered = subagentRuns.get(followup);
        expect(registered).toMatchObject({
          requesterTurnRunId: parentRunId,
          expectsCompletionMessage: true,
          restrictedLaunchOrigin: related ?? null,
        });
        expect(registered).not.toHaveProperty("launchOrigin");
        const turn = {
          requesterSessionKey: requester.sessionKey,
          requesterAgentId: "main",
          requesterTurnRunId: parentRunId,
        };
        if (yielded) {
          expect(await registry.markRequesterTurnYielded(turn)).toBe(1);
        }
        expect(
          await registry.settleRequesterAfterSessionSpawns({
            ...turn,
            requesterYielded: yielded,
            acceptedSessionSpawns: mergeAcceptedSessionSpawnsForRun(
              bound.admission.operationalRunInstance,
            ),
          }),
        ).toBe(true);
        bound.admission.close();
        bound.parent.cleanup();
        child.finish();
        await waitForEmbeddedRun(bound, followup, returned.started, 2);
        const wake = expectDefined(runEmbeddedAgent.mock.calls[1]?.[0], "requester completion");
        expect(wake.sessionKey).toBe(requester.sessionKey);
        expect(wake.runId).not.toBe(parentRunId);
        expect(
          delivered.mock.calls.find(([call]) => call.directIdempotencyKey === wake.runId)?.[0]
            .sourceTool,
        ).toBe(yielded ? "subagent_settle" : "subagent_announce");
        expect(await launch(wake.runId)).toEqual(denial);
        const continuation = read()?.$subagentLaunchTurns?.find((row) => row.runId === wake.runId);
        if (full) {
          expect(continuation).toBeUndefined();
          expect(read()?.$subagentLaunchHistoryPruned).toBe("untracked-turn");
          expect(read()?.$subagentLaunchTurns).toHaveLength(DEDUPE_MAX);
        } else {
          expect(continuation?.origin).toBeNull();
          expect(continuation?.restrictedOrigin).toEqual(related);
        }
        let source: NonNullable<Parameters<typeof sendFollowup>[3]> = wake;
        if (waits) {
          const links = read()?.$subagentLaunchTurns;
          expect(links).toHaveLength(DEDUPE_MAX);
          expect(subagentRuns.has(wake.runId)).toBe(false);
          const live = expectDefined(getRpcSource(wake.runId), "live completion");
          const admitted = await resolvePreparedRunAdmission({
            runId: wake.runId,
            runtimeKind: "embedded",
            admittedRunContext: wake.admittedRunContext,
            preparedRunAdmission: wake.preparedRunAdmission,
          });
          command = await armCommand(bound, requester, wake.runId, admitted);
          expect.soft(command.waiter()?.restrictedOrigin).toEqual(related);
          returned.finish();
          await live.input.settlement.promise;
          expect(getRpcSource(wake.runId)).toBeUndefined();
          const first = await resumeCommand(
            bound,
            requester,
            await command.exit(),
            "completion-first-wake",
          );
          command = await nextCommand(bound, requester, first, command);
          expect.soft(command.waiter()?.restrictedOrigin).toEqual(related);
          resumed = await resumeCommand(
            bound,
            requester,
            await command.exit(),
            "completion-final-wake",
          );
          source = resumed;
          expect(subagentRuns.has(first.runId)).toBe(false);
          expect(subagentRuns.has(resumed.runId)).toBe(false);
          expect(read()?.$subagentLaunchTurns).toEqual(links);
          expect(read()?.$subagentLaunchHistoryPruned).toBe("untracked-turn");
          expect(await launch(resumed.runId)).toEqual(denial);
        }
        if (full || waits) {
          const attempts = [];
          for (const [name, calls] of [
            ["task", 3],
            ["other", 4],
          ] as const) {
            const sessionKey = peerKey(name);
            const turnId = "return-to-" + name;
            const recipient = holdModelRun(bound, "peer result");
            const send = () => sendFollowup(bound, sessionKey, turnId, source);
            try {
              expect((await send()).details).toMatchObject({ status: "accepted", runId: turnId });
              await waitForEmbeddedRun(bound, turnId, recipient.started, calls);
              const live = expectDefined(getRpcSource(turnId), "admitted peer");
              recipient.finish();
              await live.input.settlement.promise;
              expect((await send()).details).toMatchObject({ status: "accepted", runId: turnId });
              expect(runEmbeddedAgent).toHaveBeenCalledTimes(calls);
            } finally {
              recipient.finish();
            }
            attempts.push(
              await reserveTaskLaunch({
                ...requester,
                sessionKey,
                turnId,
                entry: readSession(bound, sessionKey),
                limit: 1,
                requestId: "helper",
              }),
            );
          }
          expect(attempts).toMatchObject([
            denial,
            { origin: { sessionKey: peerKey("other"), taskId: "return-to-other" } },
          ]);
          expect(readSession(bound, peerKey("task"))?.$subagentLaunchTurns).toContainEqual(
            expect.objectContaining({
              runId: "return-to-task",
              origin: null,
              restrictedOrigin: related,
            }),
          );
        }
        if (resumed && command) {
          resumed.close();
          await command.settle();
          expect(hasLiveAgentRunContext(resumed.runId)).toBe(false);
          expect(getRpcSource(resumed.runId)).toBeUndefined();
          command = undefined;
          resumed = undefined;
        }
        expect(read()?.$subagentTaskLaunches).toBeUndefined();
        await prepareLaunchTurn({ ...requester, runId: "independent", userTurn: true });
        expect(await launch("independent")).toMatchObject({ origin: { taskId: "independent" } });
      } catch (error) {
        failures.push(error);
      } finally {
        child.finish();
        returned.finish();
        await collectFailures(
          failures,
          () => resumed?.close(),
          async () => command?.settle(),
        );
        failures.push(...(await closeBoundGateway(bound, runtime, followup)));
        throwBoundFailures(failures);
      }
    },
  );

  it("retains a pinned worker follow-up only while its accepted child is live", () =>
    pinnedFollowup("live"));
  it("retains an unspent root while a pinned child owes its exec wake", () =>
    pinnedFollowup("wait"));
  it("keeps a full pinned worker child on its task across an exec wake and replay", () =>
    pinnedFollowup("overflow"));

  const prunablePaths = ["native", "visible", "omitted", "logical"] as const;
  it.each(prunablePaths)(
    "keeps pinned task membership when a denied spawn can save a pruned binding (%s)",
    (store) => pinnedFollowup("overflow", store),
  );

  async function pinnedFollowup(
    mode: "live" | "wait" | "overflow",
    store?: (typeof prunablePaths)[number],
  ) {
    const overflow = mode === "overflow";
    const limit = mode === "wait" ? 1 : 2;
    const { DEDUPE_TTL_MS } = await import("../../../gateway/server-constants.js");
    const { executeWorkerSessionSend } =
      await import("../../../gateway/worker-environments/worker-session-tool-send.js");
    const { resolveWorkerSessionToolTarget, resolveWorkerSessionToolSource } =
      await import("../../../gateway/worker-environments/worker-session-tool-topology.js");
    const { createWorkerConnectionIdentity } =
      await import("../../../gateway/worker-environments/connection-identity.test-support.js");
    const { advancePlacementFixtureToActive } =
      await import("../../../gateway/worker-environments/placement-test-fixtures.js");
    const { createWorkerSessionPlacementStore } =
      await import("../../../gateway/worker-environments/placement-store.js");
    const { openOpenClawStateDatabase } = await import("../../../state/openclaw-state-db.js");
    const { reserveTaskLaunch, prepareLaunchTurn } = await import("./subagent-launch-budget.js");
    await boundSpawnFixture.configure((cfg) => ({
      ...cfg,
      ...(overflow ? { tools: { ...cfg.tools, sessions: { visibility: "agent" as const } } } : {}),
      agents: {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          subagents: { maxLaunchesPerTask: limit, maxSpawnDepth: 5 },
        },
      },
    }));
    const parentKey = "agent:main:dashboard:placed-parent";
    const childKey = "agent:main:dashboard:placed-child";
    const bound = await createSpawnBoundaryParent({
      stateDir: boundSpawnFixture.stateDir(),
      parentSessionKey: parentKey,
      parentRunId,
    });
    const { runtime, context } = await createBoundGateway(bound);
    const parent = {
      agentId: "main",
      storePath: bound.storePath,
      sessionKey: parentKey,
      sessionId: "parent-session",
    };
    const child = { ...parent, sessionKey: childKey, sessionId: "placed-child" };
    const followup = "worker-session-send:followup";
    const held = holdModelRun(bound, "child result");
    const failures: unknown[] = [];
    const readParent = () => readSession(bound, parentKey);
    const task = () =>
      readParent()?.$subagentTaskLaunches?.find((row) => row.taskId === parentRunId);
    const pressure = async (batch: number, owner = parent) => {
      for (let i = 0; i < 32; i++) {
        await prepareLaunchTurn({ ...owner, runId: `new-${batch}-${i}`, userTurn: true });
      }
    };
    const nested = (requestId: string, turnId = followup) =>
      reserveTaskLaunch({
        ...child,
        entry: readSession(bound, childKey),
        limit,
        turnId,
        requestId,
      });
    const startTask = async () => {
      if (mode === "wait") {
        await prepareLaunchTurn({ ...parent, runId: "unrelated", userTurn: true });
        const origin = await prepareLaunchTurn({ ...parent, runId: parentRunId, userTurn: true });
        return { origin: expectDefined(origin, "unspent task") };
      }
      const first = await reserveTaskLaunch({
        ...parent,
        entry: readParent(),
        limit,
        turnId: parentRunId,
        requestId: "initial",
      });
      if ("error" in first) {
        throw new Error(first.error);
      }
      first.dispatch();
      return first;
    };
    try {
      const first = await startTask();
      await upsertSessionEntryCore(child, {
        sessionId: child.sessionId,
        updatedAt: Date.now(),
        parentSessionKey: parentKey,
        parentSessionId: parent.sessionId,
        spawnedBy: parentKey,
        spawnDepth: 1,
      });
      const peer = {
        ...parent,
        sessionKey: "agent:main:dashboard:current-peer",
        sessionId: "current-peer",
      };
      const other = {
        ...parent,
        sessionKey: "agent:main:dashboard:older-peer",
        sessionId: "older-peer",
      };
      if (overflow) {
        const { DEDUPE_MAX } = await import("../../../gateway/server-constants.js");
        const earlier = await reserveTaskLaunch({
          ...parent,
          entry: readParent(),
          limit: 2,
          turnId: "older",
          requestId: "older-child",
        });
        if ("error" in earlier) {
          throw new Error(earlier.error);
        }
        earlier.dispatch();
        const updatedAt = Date.now();
        await upsertSessionEntryCore(child, {
          $subagentLaunchTurns: Array.from({ length: DEDUPE_MAX }, (_, i) => ({
            runId: "older-" + i,
            origin: earlier.origin,
            updatedAt,
          })),
        });
        for (const [target, origin] of [
          [peer, first.origin],
          [other, earlier.origin],
        ] as const) {
          await upsertSessionEntryCore(target, {
            sessionId: target.sessionId,
            updatedAt,
            parentSessionKey: parentKey,
            parentSessionId: parent.sessionId,
            spawnedBy: parentKey,
            spawnDepth: 1,
            $subagentLaunchTurns: [{ runId: target.sessionId, origin, updatedAt }],
          });
        }
      }
      const { createSessionRowProjection } =
        await import("../../../gateway/session-row-projection.js");
      const { bindSessionRowProjection } =
        await import("../../../gateway/session-row-projection-access.js");
      const projection = await createSessionRowProjection({ cfg: bound.cfg, modelCatalog: [] });
      onTestFinished(() => projection.dispose());
      bindSessionRowProjection(context, () => projection);
      const database = openOpenClawStateDatabase();
      const placements = createWorkerSessionPlacementStore({ database });
      const identity = {
        agentId: parent.agentId,
        sessionId: parent.sessionId,
        sessionKey: parentKey,
      };
      const active = await advancePlacementFixtureToActive(placements, database, {
        ...identity,
        executionMode: "worker-turn",
      });
      const claim = await placements.claimTurn({
        ...identity,
        claimId: "send-claim",
        runId: parentRunId,
        owner: {
          kind: "worker",
          environmentId: active.environmentId,
          ownerEpoch: active.activeOwnerEpoch,
        },
      });
      try {
        await placements.authorizeWorkerTurnTools(claim, ["sessions_send"]);
        const source = await resolveWorkerSessionToolSource({
          identity: createWorkerConnectionIdentity(claim),
          placements,
        });
        const target = await resolveWorkerSessionToolTarget({
          source,
          requestedSessionKey: childKey,
        });
        const caller = createAdmittedGatewayToolCallerIdentity({
          ...identity,
          admittedRunContext: bound.admitted,
        });
        const sent = await withPluginRuntimeGatewayRequestScope(
          {
            context,
            resolveGatewayContext: bound.resolveGatewayContext,
            isWebchatConnect: () => false,
          },
          () =>
            withGatewayToolCallerIdentity(caller, () =>
              executeWorkerSessionSend({
                source,
                target,
                request: {
                  sessionKey: childKey,
                  toolCallId: "send",
                  message: "continue",
                  timeoutSeconds: 0,
                },
                idempotencyKey: followup,
                assertSource: () => {
                  bound.admission.assertSourceCurrent();
                  if (!placements.isWorkerTurnToolAuthorized(claim, "sessions_send")) {
                    throw new Error("worker turn ended");
                  }
                },
                callGateway: callAgentToolGatewayRequest,
              }),
            ),
        );
        expect(sent.details).not.toHaveProperty("error");
        expect(sent.details).toMatchObject({
          status: "accepted",
          runId: followup,
          delivery: { status: "skipped" },
        });
        await waitForEmbeddedRun(bound, followup, held.started);
      } finally {
        await placements.closeWorkerTurnToolState(claim);
        await placements.releaseTurn(claim);
      }
      bound.admission.close();
      bound.parent.cleanup();
      expect(getRpcSource(parentRunId)).toBeUndefined();
      expect(hasLiveAgentRunContext(parentRunId)).toBe(false);
      const live = expectDefined(getRpcSource(followup), "admitted worker follow-up");
      expect(subagentRuns.has(followup)).toBe(false);
      if (mode !== "live") {
        const { DEDUPE_MAX } = await import("../../../gateway/server-constants.js");
        const current = () => readSession(bound, childKey);
        if (overflow) {
          expect(current()?.$subagentLaunchHistoryPruned).toBe("untracked-turn");
          expect(current()?.$subagentLaunchTurns).toHaveLength(DEDUPE_MAX);
        } else {
          expect(current()?.$subagentLaunchTurns).toContainEqual(
            expect.objectContaining({ runId: followup, origin: first.origin }),
          );
          expect(task()?.requests).toEqual([]);
        }
        expect(live.adapter.subagentLaunchOrigin).toEqual(first.origin);
        const params = expectDefined(runEmbeddedAgent.mock.calls[0]?.[0], "pinned child");
        const admitted = await resolvePreparedRunAdmission({
          runId: params.runId,
          runtimeKind: "embedded",
          admittedRunContext: params.admittedRunContext,
          preparedRunAdmission: params.preparedRunAdmission,
        });
        let cmd = await armCommand(bound, child, followup, admitted);
        held.finish();
        await live.input.settlement.promise;
        expect(getRpcSource(followup)).toBeUndefined();
        if (mode === "wait") {
          expect(hasLiveAgentRunContext(followup)).toBe(false);
          expect(subagentRuns.has(followup)).toBe(false);
          const { join } = await import("node:path");
          const foreign = {
            ...parent,
            storePath: join(
              boundSpawnFixture.stateDir(),
              "other",
              "agents",
              "main",
              "agent",
              "openclaw-agent.sqlite",
            ),
          };
          await upsertSessionEntryCore(foreign, {
            sessionId: parent.sessionId,
            updatedAt: Date.now(),
          });
          const foreignOrigin = await prepareLaunchTurn({
            ...foreign,
            runId: parentRunId,
            userTurn: true,
          });
          expect(expectDefined(foreignOrigin, "foreign task").storeId).not.toBe(
            first.origin.storeId,
          );
          const now = Date.now();
          using clock = vi.spyOn(Date, "now").mockReturnValue(now + DEDUPE_TTL_MS + 1);
          await pressure(1, foreign);
          expect(
            loadSessionEntry(foreign)?.$subagentTaskLaunches?.some(
              (row) => row.taskId === parentRunId,
            ),
          ).toBe(false);
          await pressure(1);
          expect(
            readParent()?.$subagentTaskLaunches?.some((row) => row.taskId === "unrelated"),
          ).toBe(false);
          expect.soft(task()?.requests).toEqual([]);
          const resumed = await resumeCommand(bound, child, await cmd.exit(), "first-wake");
          cmd = await nextCommand(bound, child, resumed, cmd);
          clock.mockReturnValue(now + 2 * (DEDUPE_TTL_MS + 1));
          await pressure(2);
          const predecessor = await cmd.exit();
          await prepareLaunchTurn({ ...parent, runId: "handoff", userTurn: true });
          expect.soft(task()?.requests).toEqual([]);
          const wake = await resumeCommand(bound, child, predecessor, "final-wake");
          expect(subagentRuns.has(wake.runId)).toBe(false);
          const launch = await nested("grandchild", wake.runId);
          expect(launch).toMatchObject({ origin: first.origin });
          if ("error" in launch) {
            throw new Error(launch.error);
          }
          launch.dispatch();
          expect(await nested("over", wake.runId)).toEqual({
            error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
          });
          expect(task()?.requests).toHaveLength(1);
          wake.close();
          await cmd.settle();
          clock.mockReturnValue(now + 3 * (DEDUPE_TTL_MS + 1));
          await pressure(3);
          expect(task()).toBeUndefined();
          expect(readParent()?.$subagentTaskLaunches).toHaveLength(32);
          return;
        }
        let source = await resumeCommand(bound, child, await cmd.exit(), "pinned-exec-resume");
        for (const id of ["second-exec-resume", "third-exec-resume"]) {
          expect(subagentRuns.has(source.runId)).toBe(false);
          cmd = await nextCommand(bound, child, source, cmd);
          expect(cmd.waiter()?.restrictedOrigin).toEqual(first.origin);
          source = await resumeCommand(bound, child, await cmd.exit(), id);
        }
        expect(subagentRuns.has(source.runId)).toBe(false);
        expect(current()?.$subagentLaunchTurns).toHaveLength(DEDUPE_MAX);
        const denied = { error: expect.stringContaining("cannot safely track this continuation") };
        if (store) {
          const links = expectDefined(current()?.$subagentLaunchTurns, "full at wake");
          const updatedAt = Date.now() - DEDUPE_TTL_MS - 1;
          await upsertSessionEntryCore(child, {
            $subagentLaunchTurns: links.map(({ runId, origin }) => ({ runId, origin, updatedAt })),
          });
        }
        if (store === "visible" || store === "native") {
          const agentScope = await import("../../agent-scope.js");
          const actual = await vi.importActual<typeof agentScope>("../../agent-scope.js");
          const resolver = vi
            .spyOn(agentScope, "resolveSessionAgentIds")
            .mockImplementation(actual.resolveSessionAgentIds);
          onTestFinished(() => resolver.mockRestore());
          const { resolveGatewaySessionStoreTargetInWorker } =
            await import("../../../gateway/session-utils-store-worker.js");
          const selected = await resolveGatewaySessionStoreTargetInWorker({
            cfg: bound.cfg,
            key: childKey,
            ...(store === "native" ? { projection: "full" as const } : {}),
          });
          expect(selected.store[selected.canonicalKey]?.sessionId).toBe(child.sessionId);
          expect(selected.readSource?.path).toBe(cmd.waiter()?.storePath);
          expect(selected.readSource?.path).not.toBe(bound.storePath);
          const launch = await childLauncher(bound, source);
          const result = await launch("blocked", store === "visible");
          expect(result.details).toMatchObject({ status: "forbidden", ...denied });
        } else {
          expect(
            await reserveTaskLaunch({
              ...child,
              storePath: store === "omitted" ? undefined : child.storePath,
              entry: current(),
              turnId: source.runId,
              requestId: "blocked",
              limit: 2,
            }),
          ).toEqual(denied);
        }
        if (store) {
          const saved = current()?.$subagentLaunchTurns?.find((row) => row.runId === source.runId);
          expect.soft(saved).toMatchObject({ origin: null, restrictedOrigin: first.origin });
        }
        for (const [target, id, calls] of [
          [peer, "same-task", 2],
          [other, "different-task", 3],
        ] as const) {
          const recipient = holdModelRun(bound, "received");
          const send = () => sendFollowup(bound, target.sessionKey, id, source);
          try {
            expect((await send()).details).toMatchObject({ status: "accepted", runId: id });
            await waitForEmbeddedRun(bound, id, recipient.started, calls);
            const recipientRun = expectDefined(getRpcSource(id), "relay recipient");
            recipient.finish();
            await recipientRun.input.settlement.promise;
            expect((await send()).details).toMatchObject({ status: "accepted", runId: id });
            expect(runEmbeddedAgent).toHaveBeenCalledTimes(calls);
          } finally {
            recipient.finish();
          }
        }
        const attempt = (target: typeof child, turnId: string) =>
          reserveTaskLaunch({
            ...target,
            turnId,
            requestId: "helper",
            limit: 2,
            entry: readSession(bound, target.sessionKey),
          });
        expect([
          await attempt(peer, "same-task"),
          await attempt(other, "different-task"),
        ]).toMatchObject([
          denied,
          { origin: { taskId: "different-task", sessionKey: other.sessionKey } },
        ]);
        expect(task()?.requests).toHaveLength(1);
        expect(subagentRuns.has(followup)).toBe(false);
        if (store === "logical") {
          const { join } = await import("node:path");
          const foreign = {
            ...child,
            storePath: join(
              boundSpawnFixture.stateDir(),
              "other",
              "agents",
              "main",
              "agent",
              "openclaw-agent.sqlite",
            ),
          };
          await upsertSessionEntryCore(foreign, {
            sessionId: child.sessionId,
            $subagentLaunchHistoryPruned: "untracked-turn",
            updatedAt: Date.now(),
          });
          expect(
            await reserveTaskLaunch({
              ...foreign,
              entry: loadSessionEntry(foreign),
              limit: 2,
              turnId: source.runId,
              requestId: "other-store",
            }),
          ).toEqual(denied);
          const saved = loadSessionEntry(foreign)?.$subagentLaunchTurns?.find(
            (row) => row.runId === source.runId,
          );
          expect(saved?.origin).toBeNull();
          expect(saved?.restrictedOrigin).toBeUndefined();
        }
        await cmd.settle();
        return;
      }
      expect(readSession(bound, childKey)?.$subagentLaunchTurns).toContainEqual(
        expect.objectContaining({ runId: followup, origin: first.origin }),
      );
      expect(task()?.requests).toHaveLength(1);
      using clock = vi.spyOn(Date, "now");
      const afterExpiry = Date.now() + DEDUPE_TTL_MS + 1;
      clock.mockReturnValue(afterExpiry);
      await pressure(1);
      expect(getRpcSource(followup)).toBe(live);
      const next = await nested("grandchild");
      if ("error" in next) {
        throw new Error(next.error);
      }
      expect(next.origin).toEqual(first.origin);
      next.dispatch();
      expect(task()?.requests).toHaveLength(2);
      expect(await nested("over")).toEqual({
        error: expect.stringContaining("maxLaunchesPerTask (2/2)"),
      });
      held.finish();
      await live.input.settlement.promise;
      expect(getRpcSource(followup)).toBeUndefined();
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
      expect(subagentRuns.has(followup)).toBe(false);
      clock.mockReturnValue(afterExpiry + DEDUPE_TTL_MS + 1);
      await pressure(2);
      expect(readParent()?.$subagentTaskLaunches).toHaveLength(32);
      expect(task()).toBeUndefined();
      expect(await nested("late")).toEqual({ error: expect.stringContaining("could not verify") });
    } catch (error) {
      failures.push(error);
    } finally {
      held.finish();
      failures.push(...(await closeBoundGateway(bound, runtime, followup)));
      throwBoundFailures(failures);
    }
  }

  registerNativePluginSpawnCases(boundSpawnFixture);
  registerCollectorResultSpawnCases(boundSpawnFixture);
  registerRequestCustodySpawnCases(boundSpawnFixture);
  registerGuestSpawnCases(boundSpawnFixture);
  registerManagedWorktreeSpawnCases({
    ...boundSpawnFixture,
    settleRegistry: () => boundSpawnFixture.settleRootWork(true),
  });
  registerParticipantSpawnCases(boundSpawnFixture);
  registerYieldedRequesterBatchCase(boundSpawnFixture);
  registerOperatorSpawnRollbackCases(boundSpawnFixture);
  registerToolUsageRankingSpawnCase(boundSpawnFixture);

  registerAccessStateSpawnCases(boundSpawnFixture);
  registerAccessRequestSpawnCases(boundSpawnFixture);
  registerTalkSpawnCases(boundSpawnFixture);

  it("admits an isolated descendant with current policy, saved thinking, and the active parent turn model", async () => {
    const runtimeConfig = boundSpawnFixture.config();
    const customProvider = expectDefined(
      runtimeConfig.models?.providers?.custom,
      "custom provider fixture",
    );
    const primaryModel = expectDefined(customProvider.models[0], "primary model fixture");
    const childModel = { ...primaryModel, id: "child-model", name: "Child model", reasoning: true };
    const nextConfig = {
      ...runtimeConfig,
      agents: {
        ...runtimeConfig.agents,
        defaults: {
          ...runtimeConfig.agents?.defaults,
          modelPolicy: { allow: ["custom/manual-only"] },
        },
      },
      models: {
        ...runtimeConfig.models,
        providers: {
          ...runtimeConfig.models?.providers,
          custom: { ...customProvider, models: [primaryModel, childModel] },
        },
      },
    };
    const catalog = [primaryModel, childModel].map((model) =>
      Object.assign({}, model, {
        provider: "custom",
        api: "openai-completions" as const,
        baseUrl: customProvider.baseUrl,
        contextWindow: 4_096,
      }),
    );
    getPreparedModelRuntimeMocks().buildPreparedModelCatalogSnapshot.mockResolvedValue({
      entries: catalog,
      routeVariants: catalog,
    });
    await boundSpawnFixture.configure(nextConfig, false);
    const bound = await createBoundParent();
    await upsertSessionEntryCore(
      { storePath: bound.storePath, sessionKey: parentSessionKey },
      {
        providerOverride: "custom",
        modelOverride: "test-model",
        modelOverrideSource: "user",
      },
    );
    const { runtime, identities } = await createBoundGateway(bound);
    const childProof = await prepareIsolatedChildAdmissionProof(bound);
    const modelRun = holdModelRun(bound, "descendant complete");
    let childRunId: string | undefined;
    const failures: unknown[] = [];
    try {
      const request = {
        context: "isolated" as const,
        thinking: "low",
        senderIsOwner: false,
        spawnedBySenderIsOwner: false,
      };
      const result = await createBoundSpawnInvocation(
        bound,
        request,
        { provider: "custom", model: "child-model" },
        true,
      )();
      expect(result.details, JSON.stringify(result)).toMatchObject({
        status: "accepted",
        childSessionKey: expect.any(String),
        runId: expect.any(String),
      });
      const details = result.details as { childSessionKey: string; runId: string };
      childRunId = details.runId;
      await waitForEmbeddedRun(bound, details.runId, modelRun.started);
      const embeddedRun = runEmbeddedAgent.mock.calls[0]?.[0];
      expect(embeddedRun).toMatchObject({
        runId: details.runId,
        sessionKey: details.childSessionKey,
        provider: "custom",
        model: "child-model",
      });
      const source = expectDefined(getRpcSource(details.runId), "accepted child source");
      expect(getRpcSourceIdentity(source)).toMatchObject({
        agentId: "main",
        sessionKey: details.childSessionKey,
      });
      expect(source.adapter).toMatchObject({
        operationalRunInstance: { runId: details.runId },
      });
      const observedRuntimeIdentity = identities.at(-1);
      expect(observedRuntimeIdentity).toMatchObject({
        kind: "agentRuntime",
        agentId: "main",
        sessionKey: parentSessionKey,
      });
      expect(
        readAgentRuntimeExecutionLineage(observedRuntimeIdentity?.sessionSpawnContext),
      ).toMatchObject({
        relation: "sessions_spawn",
        requesterRef: parentSessionKey,
        controllerRef: parentSessionKey,
        depth: 2,
        applicableGrantRefs: ["tool:sessions_spawn"],
        runtimeAssuranceRefs: ["spawn-runtime:subagent"],
      });
      const admittedChild = childProof.assertAdmitted(details.childSessionKey, embeddedRun);
      expect(admittedChild).toMatchObject({
        spawnedBy: parentSessionKey,
        spawnedBySessionId: "parent-session",
        spawnedBySenderIsOwner: true,
        spawnDepth: 2,
        providerOverride: "custom",
        modelOverride: "child-model",
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "custom",
        modelOverrideFallbackOriginModel: "child-model",
      });
      expect(admittedChild.parentSessionId).toBeUndefined();
      expect(admittedChild.groupId).toBeUndefined();
      expect(subagentRuns.get(details.runId)).toMatchObject({
        childSessionKey: details.childSessionKey,
        requesterSessionKey: parentSessionKey,
      });
    } catch (error) {
      failures.push(error);
    } finally {
      childProof.restore();
      modelRun.finish();
      failures.push(...(await closeBoundGateway(bound, runtime, childRunId)));
      throwBoundFailures(failures);
    }
  });

  it.each([
    "completed",
    "stopped",
    "operator-completed",
    "operator-revoked",
    "operator-stopped",
  ] as const)(
    "keeps queued collector effects with their original parent when it is %s",
    async (parentState) => {
      const source = parentState.startsWith("operator-") ? createSpawnOperatorSource() : undefined;
      const operatorAuthority = source?.authority;
      if (operatorAuthority) {
        await boundSpawnFixture.configure(
          (config) => ({ ...config, logging: { audit: { enabled: false } } }),
          false,
        );
      }
      const bound = await createBoundParent(operatorAuthority);
      const { context, runtime, identities } = await createBoundGateway(bound);
      const groupId = "production-boundary-queued";
      await holdSpawnCapacity(
        JSON.stringify(["main", parentSessionKey, groupId]),
        "production-boundary-capacity",
      );
      const releaserInstance = createOperationalRunInstanceRef("capacity-releasing-run");
      const releaserAuthority = claimAgentRunDelegatedAuthority(releaserInstance);
      const modelRun = holdModelRun(bound, "collector complete", async (runParams) => {
        if (!operatorAuthority) {
          return;
        }
        const admitted = await resolvePreparedRunAdmission({
          runId: runParams.runId,
          runtimeKind: "embedded",
          admittedRunContext: runParams.admittedRunContext,
          preparedRunAdmission: runParams.preparedRunAdmission,
        });
        expect(admitted.executionIdentityToken).toBeUndefined();
        const caller = createAdmittedGatewayToolCallerIdentity({
          admittedRunContext: admitted,
          agentId: "main",
          sessionKey: runParams.sessionKey,
        });
        await expect(
          withGatewayToolCallerIdentity(caller, () =>
            callInProcessGatewayTool("sessions.delete", { key: parentSessionKey }),
          ),
        ).rejects.toThrow("missing scope: operator.admin");
        expect(readSession(bound)).toMatchObject({ sessionId: "parent-session" });
      });
      let childRunId: string | undefined;
      const failures: unknown[] = [];
      const abortParent = () =>
        withPluginRuntimeGatewayRequestScope(
          {
            context,
            client: {
              ...createSyntheticPluginRuntimeClient({
                scopes: ["operator.read", "operator.write"],
              }),
              connId: "owner-connection",
            },
            isWebchatConnect: () => false,
          },
          () =>
            dispatchGatewayMethodInProcess(
              "chat.abort",
              { sessionKey: parentSessionKey, runId: parentRunId },
              { resolveGatewayContext: bound.resolveGatewayContext },
            ),
        );
      try {
        const result = await createBoundSpawnInvocation(bound, {
          collect: true,
          groupId,
          context: "isolated",
        })();
        expect(result.details, JSON.stringify(result)).toMatchObject({
          status: "accepted",
          runId: expect.any(String),
          childSessionKey: expect.any(String),
        });
        const details = result.details as { runId: string; childSessionKey: string };
        childRunId = details.runId;
        expect(subagentRuns.get(childRunId)).toMatchObject({
          requesterTurnRunId: parentRunId,
          execution: { status: "queued" },
        });
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        if (
          parentState === "completed" ||
          parentState === "operator-completed" ||
          parentState === "operator-revoked"
        ) {
          bound.admission.close();
          bound.parent.cleanup();
          source?.closeRequest();
          expect(bound.parent.controller.signal.aborted).toBe(false);
          expect(getAdmittedRunDelegatedAuthority(bound.admitted)).toBeUndefined();
          if (operatorAuthority) {
            expect(source?.holds ?? 0).toBeGreaterThan(0);
          }
        } else if (parentState === "stopped" || parentState === "operator-stopped") {
          await expect(abortParent()).resolves.toMatchObject({
            aborted: true,
            runIds: [parentRunId],
          });
          expect(resolveSubagentSessionStatus(subagentRuns.get(childRunId))).toBe("killed");
        }
        if (parentState === "operator-revoked") {
          const queued = expectDefined(holdQueuedSwarmRun(childRunId), "queued collector");
          expectDefined(source, "operator source").revoke();
          try {
            await queued.release();
            const collector = subagentRuns.get(childRunId);
            if (collector) {
              expect(collector.execution.status).toBe("terminal");
              expect(collector.collectorLaunchCleanupPending).toBe(false);
            }
            expect(readSession(bound, details.childSessionKey)).toBeUndefined();
            expect(source?.holds ?? 0).toBe(0);
          } catch (cause) {
            throw new Error(
              `Revoked collector cleanup did not settle: ${JSON.stringify({
                ...readBoundExecutionState(bound, childRunId),
                sourceHolds: source?.holds,
              })}`,
              { cause },
            );
          }
          expect(runEmbeddedAgent).not.toHaveBeenCalled();
          expect(getRpcSource(childRunId)).toBeUndefined();
          expect(readSession(bound)).toMatchObject({ sessionId: "parent-session" });
        }
        identities.length = 0;
        await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: "agent:main:subagent:capacity-releaser",
            operationalRunInstance: releaserInstance,
            gatewayContextResolver: () => context,
          },
          () => expect(releaseSwarmRun("production-boundary-capacity")).toBe(true),
        );
        if (parentState === "stopped" || parentState === "operator-stopped") {
          await Promise.resolve();
          expect(runEmbeddedAgent).not.toHaveBeenCalled();
          expect(getRpcSource(childRunId)).toBeUndefined();
          expect(subagentRuns.get(childRunId)).toMatchObject({
            collectorCompletion: { status: "killed" },
          });
        } else if (parentState !== "operator-revoked") {
          await waitForEmbeddedRun(bound, childRunId, modelRun.started);
          expect(runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({
            runId: childRunId,
            sessionKey: details.childSessionKey,
          });
          const childSource = expectDefined(getRpcSource(childRunId), "started child source");
          expect(getRpcSourceIdentity(childSource)).toMatchObject({
            sessionKey: details.childSessionKey,
          });
          expect(childSource.adapter).toMatchObject({
            operationalRunInstance: { runId: childRunId },
          });
          expect(subagentRuns.get(childRunId)).toMatchObject({
            requesterSessionKey: parentSessionKey,
            execution: { status: "running" },
          });
          expect(readSession(bound, details.childSessionKey)).toMatchObject({
            spawnedBy: parentSessionKey,
            spawnDepth: 2,
          });
          expect(
            identities.some((identity) => identity.operationalRunInstance === releaserInstance),
          ).toBe(false);
        }
      } catch (error) {
        failures.push(error);
      } finally {
        await collectFailures(
          failures,
          () => releaseSwarmRun("production-boundary-capacity"),
          async () => {
            if (childRunId && subagentRuns.get(childRunId)?.execution.status === "queued") {
              await withTimeout(abortParent(), 15_000, "queued parent fixture cancellation");
            }
          },
        );
        modelRun.finish();
        failures.push(
          ...(await closeBoundGateway(bound, runtime, childRunId, () =>
            releaseAgentRunDelegatedAuthority(releaserAuthority),
          )),
        );
        await collectFailures(failures, () => {
          expect(source?.holds ?? 0).toBe(0);
        });
        throwBoundFailures(failures);
      }
    },
  );

  it.each(["current", "replaced-session", "replaced-gateway"] as const)(
    "fences queued cleanup at the real session deletion boundary: %s",
    async (target) => {
      const bound = await createBoundParent();
      const { context, runtime } = await createBoundGateway(bound);
      const childSessionKey = "agent:main:subagent:queued-cleanup";
      const childScope = { storePath: bound.storePath, sessionKey: childSessionKey };
      const original = {
        sessionId: "queued-cleanup-session",
        lifecycleRevision: "queued-cleanup-generation",
        updatedAt: 1,
        label: "original",
      };
      await upsertSessionEntryCore(childScope, original);
      let expectedEntry = loadSessionEntry(childScope);
      const results: boolean[] = [];
      const errors: unknown[] = [];
      const failures: unknown[] = [];
      const caller = expectDefined(
        createAdmittedGatewayToolCallerIdentity({
          admittedRunContext: bound.admitted,
          agentId: "main",
          sessionKey: parentSessionKey,
        }),
        "admitted cleanup caller",
      );
      reserveSwarmRun({
        groupId: "queued-cleanup",
        runId: "queued-cleanup",
        maxConcurrent: 1,
        activeRunIds: ["cleanup-capacity"],
      });
      const activate = (identity: typeof caller) =>
        withPluginRuntimeGatewayRequestScope({ context, isWebchatConnect: () => false }, () =>
          withGatewayToolCallerIdentity(identity, () =>
            activateSwarmRun({
              groupId: "queued-cleanup",
              runId: "queued-cleanup",
              start: async () => {},
              onStartFailure: () => true,
              onRemoved: async () => {
                results.push(
                  await cleanupProvisionalSession(childSessionKey, {
                    expectedSessionId: original.sessionId,
                    expectedLifecycleRevision: original.lifecycleRevision,
                    callGateway: async (request) => {
                      try {
                        return await callSubagentGateway(request);
                      } catch (error) {
                        errors.push(error);
                        throw error;
                      }
                    },
                  }),
                );
              },
            }),
          ),
        );
      try {
        await activate(caller);
        if (target === "replaced-session") {
          await upsertSessionEntryCore(childScope, {
            ...original,
            sessionId: "replacement-session",
            lifecycleRevision: "replacement-generation",
            label: "replacement",
          });
          expectedEntry = loadSessionEntry(childScope);
        } else if (target === "replaced-gateway") {
          bound.gatewayBinding.current = { ...context };
        }
        const removal = withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: "agent:main:subagent:cleanup-remover",
            gatewayContextResolver: () => context,
          },
          async () => {
            const hold = expectDefined(holdQueuedSwarmRun("queued-cleanup"), "cleanup reservation");
            expect(hold.withdraw()).toBe(true);
            await hold.release();
          },
        );
        await removal;
        const deleted = target === "current";
        expect(results, errors.map(String).join("\n")).toEqual([deleted]);
        if (deleted) {
          expect(errors).toEqual([]);
          expect(loadSessionEntry(childScope)).toBeUndefined();
        } else {
          expect(errors).toHaveLength(1);
          expect(loadSessionEntry(childScope)).toEqual(expectedEntry);
        }
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
      } catch (error) {
        failures.push(error);
      } finally {
        bound.gatewayBinding.current = context;
        await collectFailures(
          failures,
          () => closeSwarmScheduler(),
          () => releaseSwarmRun("cleanup-capacity"),
        );
        failures.push(...(await closeBoundGateway(bound, runtime)));
        throwBoundFailures(failures);
      }
    },
  );
});
