import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayProtocolRequestTimeoutError } from "../../../packages/gateway-client/src/protocol-request.js";
import {
  getAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { prepareCoreToolPolicy } from "../../agents/prepared-tool-surface.js";
import * as registry from "../../agents/subagents/registry/subagent-registry.js";
import { createToolSurfacePresentationForTest } from "../../agents/tool-surface-plan.test-support.js";
import "../../agents/subagents/spawn/subagent-spawn-model.mocks.shared.js";
import * as gateway from "../../agents/tools/in-process-gateway.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import { unwrapGatewayMethodDispatchResponse } from "../server-in-process-dispatch.js";
import { createGatewayTimeoutTransportError } from "../transport-error.js";
import { createWorkerConnectionIdentity } from "./connection-identity.test-support.js";
import { advancePlacementFixtureToActive } from "./placement-test-fixtures.js";
import * as capabilities from "./placement-turn-claim-events.js";
import { createWorkerGatewayTools } from "./worker-session-tool-executor.js";
import { installLauncherTest } from "./worker-turn-launcher-flow.test-support.js";
import {
  attachedEnvironment,
  database,
  ENVIRONMENT_ID,
  OWNER_EPOCH,
  placements,
  root,
  seedActivePlacement,
  sessionTarget,
} from "./worker-turn-launcher.test-support.js";

installLauncherTest();
afterEach(() => vi.restoreAllMocks());

it.each([
  { refusal: "forbidden", lost: false, expected: "not-sent" },
  { refusal: "forbidden", lost: true, expected: "unknown" },
  { refusal: "invalid", lost: false, expected: "not-sent" },
  { refusal: "with-payload", lost: false, expected: "unknown" },
  { refusal: "superseded", lost: false, expected: "not-sent" },
  { refusal: "superseded", lost: true, expected: "unknown" },
  { refusal: "unavailable", lost: false, expected: "unknown" },
  { refusal: "transport-unsent", lost: false, expected: "not-sent" },
  { refusal: "transport-sent", lost: false, expected: "unknown" },
  { refusal: "protocol-unsent", lost: false, expected: "not-sent" },
  { refusal: "protocol-sent", lost: false, expected: "unknown" },
  { refusal: "disabled", lost: false, expected: "unknown" },
] as const)(
  "binds and settles the worker executor initial turn at cap one ($refusal, lost acknowledgement=$lost)",
  async ({ refusal, lost, expected }) => {
    const cfg = {
      session: { store: sessionTarget.storePath },
      agents: {
        defaults: {
          workspace: root,
          model: "mock-provider/primary",
          ...(refusal === "disabled" ? {} : { subagents: { maxLaunchesPerTask: 1 } }),
        },
        entries: { main: {} },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    await seedActivePlacement("worker-turn");
    const runId = "parent-run";
    const claim = await placements.claimTurn({
      ...sessionTarget,
      claimId: "worker-test",
      runId,
      owner: { kind: "worker", environmentId: ENVIRONMENT_ID, ownerEpoch: OWNER_EPOCH },
    });
    const identity = createWorkerConnectionIdentity(claim);
    const admission = prepareSystemAgentRunAdmission(cfg, runId, "main", "worker-spawn-test");
    try {
      await placements.authorizeWorkerTurnTools(claim, ["sessions_spawn"]);
      const admitted = await admission.admit("embedded");
      const delegatedAuthority = getAdmittedRunDelegatedAuthority(admitted);
      assert(delegatedAuthority);
      const owner = {
        ...sessionTarget,
        sessionTarget: captureSessionTranscriptTargetBinding(sessionTarget),
        receiptAuthority: admission.assertSourceCurrent,
        turnClaim: claim,
        operationalRunInstance: admitted.operationalRunInstance,
        delegatedAuthority,
      };
      vi.spyOn(capabilities, "getWorkerTurnExecutionIdentityCapability").mockReturnValue({
        sessionTarget: owner.sessionTarget,
        receiptAuthority: owner.receiptAuthority,
        run: async (fn) => fn(owner),
      });
      vi.spyOn(capabilities, "getWorkerTurnToolSurface").mockReturnValue({
        getSurface: async () => ({
          generation: "test",
          presentation: createToolSurfacePresentationForTest(),
          policy: prepareCoreToolPolicy({}),
          tools: [],
        }),
        getInheritedToolNames: (allowed) => ["sessions_spawn"].filter(allowed),
        applyPromptToolsAllow: vi.fn(),
        isToolCallable: vi.fn(),
        filterCallableToolNames: vi.fn(),
        recordPlacementToolPolicyDenial: vi.fn(),
        getPromptProjection: vi.fn(),
        invoke: vi.fn(),
        cancel: vi.fn(),
        abort: vi.fn(),
        close: vi.fn(),
      });
      const register = vi.spyOn(registry, "registerSubagentRun").mockResolvedValue(undefined);
      const requests = () =>
        loadSessionEntry(sessionTarget)?.$subagentTaskLaunches?.find((row) => row.taskId === runId)
          ?.requests;
      const holds: string[][] = [];
      const create = vi
        .spyOn(gateway, "callInProcessGatewayToolWithCreation")
        .mockImplementation(async (method, params) => {
          if (method !== "sessions.create" || typeof params.key !== "string") {
            throw new Error("unexpected worker session request");
          }
          holds.push([...(requests() ?? [])]);
          const sessionId = "child-" + holds.length;
          const entry = await upsertSessionEntryCore(
            { agentId: "main", sessionKey: params.key, storePath: sessionTarget.storePath },
            {
              sessionId,
              updatedAt: Date.now(),
              parentSessionKey: sessionTarget.sessionKey,
              parentSessionId: sessionTarget.sessionId,
              spawnedBy: sessionTarget.sessionKey,
              spawnDepth: 1,
            },
          );
          return { key: params.key, sessionId, entry };
        });
      const { PreparedModelRuntimePublicationSupersededError } =
        await import("../../agents/prepared-model-runtime.errors.js");
      const { createInternalAgentTurnFacade } = await import("../agent-turn/internal-facade.js");
      const { createSyntheticPluginRuntimeClient } =
        await import("../server-plugin-runtime-client.js");
      const { createGatewayRequestContext } = await import("../server-request-context.js");
      const { makeContextParams } = await import("../server-request-context.test-support.js");
      const { resolveAgentRunAdmissionError } =
        await import("../agent-turn/agent-run-admission-revalidation.js");
      const context = createGatewayRequestContext(makeContextParams());
      const loadRuntime = vi.fn(async () => {
        throw new PreparedModelRuntimePublicationSupersededError();
      });
      context.loadReplyDispatchRuntime = loadRuntime;
      const started = vi.fn();
      const refusals: unknown[] = [];
      const observations: unknown[] = [];
      const send = vi
        .spyOn(gateway, "callAgentToolGatewayRequest")
        .mockImplementation(async ({ method, params, agentRunTracking }) => {
          if (method !== "agent" || !isRecord(params) || typeof params.sessionKey !== "string") {
            throw new Error("unexpected worker dispatch");
          }
          const child = loadSessionEntry({
            agentId: "main",
            storePath: sessionTarget.storePath,
            sessionKey: params.sessionKey,
          });
          observations.push({
            sessionKey: params.sessionKey,
            runId: params.idempotencyKey,
            origin: child?.$subagentLaunchTurns?.find((row) => row.runId === params.idempotencyKey)
              ?.origin,
            requests: requests(),
          });
          if (lost && observations.length === 1) {
            throw new Error("acknowledgement lost");
          }
          if (observations.length <= 2) {
            if (refusal === "superseded") {
              assert(
                typeof params.message === "string" && typeof params.idempotencyKey === "string",
              );
              const facade = createInternalAgentTurnFacade({
                client: createSyntheticPluginRuntimeClient({ agentRunTracking }),
                getContext: () => context,
              });
              const response = await facade.dispatchRaw(
                { ...params, message: params.message, idempotencyKey: params.idempotencyKey },
                { onExecutionStarted: started },
              );
              refusals.push({
                ok: response.ok,
                code: response.error?.code,
                reason: response.error?.message,
              });
              return unwrapGatewayMethodDispatchResponse("agent", response);
            }
            if (refusal === "transport-unsent" || refusal === "transport-sent") {
              throw createGatewayTimeoutTransportError({
                timeoutMs: 1000,
                requestDispatched: refusal === "transport-sent",
                connectionDetails: {
                  url: "ws://example.test",
                  urlSource: "fixture",
                  message: "fixture",
                },
              });
            }
            if (refusal === "protocol-unsent" || refusal === "protocol-sent") {
              throw new GatewayProtocolRequestTimeoutError({
                method: "agent",
                timeoutMs: 1000,
                requestSent: refusal === "protocol-sent",
              });
            }
            unwrapGatewayMethodDispatchResponse("agent", {
              ok: false,
              ...(refusal === "with-payload" ? { payload: { runId: params.idempotencyKey } } : {}),
              error:
                refusal === "unavailable"
                  ? resolveAgentRunAdmissionError(
                      "UNAVAILABLE",
                      new PreparedModelRuntimePublicationSupersededError(),
                    )
                  : {
                      code: refusal === "invalid" ? "INVALID_REQUEST" : "FORBIDDEN",
                      message: "initial turn refused",
                    },
            });
          }
          return { status: "accepted", runId: params.idempotencyKey };
        });
      const environments = new Map([[ENVIRONMENT_ID, attachedEnvironment()]]);
      const tools = await createWorkerGatewayTools({
        identity,
        placements,
        resolveGatewayContext: () => undefined,
        environments: { get: (id) => environments.get(id) },
        dispatchChild: async (request) => {
          const environmentId = "environment-" + request.sessionId;
          environments.set(environmentId, {
            ...attachedEnvironment(),
            environmentId,
            attachedSessionIds: [request.sessionId],
          });
          return await advancePlacementFixtureToActive(placements, database, request, {
            environmentId,
            ownerEpoch: OWNER_EPOCH,
          });
        },
        waitForInitialPlacement: vi.fn(),
        portals: { getService: () => undefined, onChanged: vi.fn() },
      });
      const spawn = tools.find((tool) => tool.name === "sessions_spawn");
      assert(spawn);
      const invoke = (id: string) => spawn.execute(id, { task: "check" });
      const first = await invoke("first");
      expect(first.details).toMatchObject({ status: "error" });
      if (refusal === "superseded") {
        expect(refusals).toEqual(
          Array.from({ length: lost ? 1 : 2 }, () => ({
            ok: false,
            code: "UNAVAILABLE",
            reason: "Model runtime changed before this turn started. Retry the request.",
          })),
        );
        expect(loadRuntime).toHaveBeenCalledTimes(lost ? 1 : 2);
        expect(started).not.toHaveBeenCalled();
      }
      if (refusal === "disabled") {
        expect(first.details).toMatchObject({
          error: expect.stringContaining("outcome is unknown"),
        });
        expect(first.details).not.toHaveProperty("initialTaskStatus");
        expect(requests()).toBeUndefined();
        expect(observations).toHaveLength(2);
        expect(observations[0]).toMatchObject({ origin: undefined });
        expect((await invoke("retry")).details).toMatchObject({ status: "accepted" });
        expect(requests()).toBeUndefined();
        return;
      }
      expect(holds).toEqual([[expect.any(String)]]);
      const origin = {
        taskId: runId,
        sessionKey: sessionTarget.sessionKey,
        sessionId: sessionTarget.sessionId,
        agentId: "main",
      };
      expect(observations).toHaveLength(2);
      expect(observations[0]).toMatchObject({
        origin,
        runId: expect.stringMatching(/^worker-session-spawn:/),
        requests: holds[0],
      });
      expect(observations[1]).toEqual(observations[0]);
      const charged = expected === "unknown";
      const remaining = requests();
      expect(register).not.toHaveBeenCalled();
      const retry = await invoke("retry");
      const capped = {
        status: "forbidden",
        error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
      };
      expect(retry.details).toMatchObject(charged ? capped : { status: "accepted" });
      expect(remaining).toEqual(charged ? holds[0] : []);
      if (!charged) {
        expect((await invoke("extra")).details).toMatchObject(capped);
        expect(holds[1]).toEqual([expect.any(String)]);
        expect(holds[1]).not.toEqual(holds[0]);
        expect(observations[2]).toMatchObject({ origin, requests: holds[1] });
        expect(register).toHaveBeenCalledOnce();
        expect(requests()).toEqual(holds[1]);
      }
      if (charged) {
        expect(first.details).not.toHaveProperty("initialTaskStatus");
        expect(first.details).toMatchObject({
          error: expect.stringContaining("outcome is unknown"),
        });
      } else {
        expect(first.details).toMatchObject({
          initialTaskStatus: "not-sent",
          error: expect.stringMatching(
            refusal === "superseded"
              ? /Model runtime changed/
              : /initial turn refused|timed out|timeout/,
          ),
        });
      }
      expect(create).toHaveBeenCalledTimes(charged ? 1 : 2);
      expect(send).toHaveBeenCalledTimes(charged ? 2 : 3);
    } finally {
      admission.close();
      await placements.closeWorkerTurnToolState(claim);
      await placements.releaseTurn(claim);
    }
  },
);
