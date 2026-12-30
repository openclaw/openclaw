import "../subagents/spawn/subagent-spawn-model.mocks.shared.js";
import { realpath } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerAcpRuntimeBackend,
  unregisterAcpRuntimeBackend,
} from "../../acp/runtime/registry.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  getRuntimeConfigSourceSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/config.js";
import * as sessions from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../infra/agent-run-registry.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { buildPayloads } from "../embedded-agent-runner/run/payloads.test-helpers.js";
import {
  markToolExecutionNotStarted as registerTrustedToolNoStartError,
  readToolEffectReceipt,
} from "../tool-effect-receipt.js";
import { isToolResultError } from "../tool-result-error.js";
import { snapshotToolSearchTargetTranscriptResult } from "../tool-search-transcript.js";
import { createToolTerminalObserver } from "../tool-terminal-outcome.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import * as gateway from "./gateway.js";
import * as inProcessGateway from "./in-process-gateway.js";
import { createSessionsSpawnTool } from "./sessions-spawn-tool.js";

const report = "Seven blue boxes remain. Thursday delivery is confirmed.";
const backendId = "spawn-effects-fixture";
const config: OpenClawConfig = {
  agents: {
    defaults: { subagents: { allowAgents: ["main"] } },
    entries: { main: { model: "openai/gpt-4.1" } },
  },
};
const capped: OpenClawConfig = {
  agents: {
    ...config.agents,
    defaults: { subagents: { maxLaunchesPerTask: 1, maxChildrenPerAgent: 2 } },
  },
};
const parent = { agentId: "main", sessionKey: "agent:main:main", sessionId: "parent" };
const task = { task: "Prepare report", visible: true };
const child = {
  key: "agent:main:dashboard:child",
  sessionId: "child",
  runId: "child-run",
  runStarted: true,
};
const spawnTool = (options: Parameters<typeof createSessionsSpawnTool>[0] = {}) =>
  createSessionsSpawnTool({
    agentSessionKey: "agent:main:main",
    config,
    callGateway: inProcessGateway.callInProcessGatewayTool,
    countActiveRuns: () => 0,
    ...options,
  });

function executeCappedSpawn(options: Parameters<typeof spawnTool>[0], args = task) {
  const context = createContext([], () => capped);
  const tool = spawnTool({ config: capped, callGateway: undefined, ...options });
  return withGatewayToolCallerIdentity({ ...parent, gatewayContextResolver: () => context }, () =>
    tool.execute("spawn", args),
  );
}

async function withSpawnConfig(cfg: OpenClawConfig, run: () => Promise<void>) {
  const previous = getRuntimeConfigSnapshot();
  const previousSource = getRuntimeConfigSourceSnapshot();
  const env = captureEnv(["OPENCLAW_STATE_DIR"]);
  registerAcpRuntimeBackend({
    id: backendId,
    runtime: {
      async ensureSession() {
        throw new Error("Fixture runtime initialization failed");
      },
      runTurn() {
        throw new Error("No turn can run before initialization");
      },
      async cancel() {},
      async close() {},
    },
  });
  try {
    await withTestDir({ prefix: "spawn-effects-" }, async (dir) => {
      const stateDir = await realpath(dir);
      setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
      setRuntimeConfigSnapshot(cfg);
      try {
        await run();
      } finally {
        await cleanupSessionStateForTest({ stateDir });
      }
    });
  } finally {
    unregisterAcpRuntimeBackend(backendId);
    env.restore();
    if (previous) {
      setRuntimeConfigSnapshot(previous, previousSource ?? undefined);
    } else {
      clearRuntimeConfigSnapshot();
    }
  }
}

function observeRecoveredSpawn(result: unknown, mutatingAction: boolean, args = task) {
  expect(readToolEffectReceipt(result)).toEqual(
    mutatingAction ? undefined : { state: "not_started" },
  );
  const observe = createToolTerminalObserver("recovered-spawn");
  const terminal = observe({
    toolCallId: "spawn",
    toolName: "sessions_spawn",
    arguments: args,
    result,
    executionStarted: true,
    outcome: "failure",
    failure: { error: "spawn rejected" },
  });
  expect(terminal).toMatchObject({
    executionStarted: mutatingAction,
    lastToolError: { executionStarted: mutatingAction, mutatingAction },
    sideEffectEvidence: mutatingAction,
    effectReceipt: { state: mutatingAction ? "uncertain" : "not_started" },
  });
  const recovered = observe({ toolName: "read", outcome: "success" });
  const payloads = buildPayloads({
    assistantTexts: [report],
    lastToolError: recovered.lastToolError,
  });
  expect(payloads.some((payload) => payload.text === report)).toBe(true);
}

describe("sessions_spawn terminal effects", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { name: "target policy", args: { agentId: "excluded" } },
    { name: "invalid agent id", args: { agentId: "bad/name" } },
    { name: "invalid task name", args: { taskName: "invalid name" } },
    { name: "sandbox requirement", args: { sandbox: "require" } },
    { name: "capacity", args: {}, activeChildren: 1 },
    {
      name: "required agent id",
      args: {},
      subagents: { requireAgentId: true },
    },
  ])("classifies recovered $name rejection as not started", async (testCase) => {
    const callGateway = vi.spyOn(inProcessGateway, "callInProcessGatewayTool");
    const tool = spawnTool({
      config: {
        ...config,
        agents: {
          ...config.agents,
          defaults: { subagents: { maxChildrenPerAgent: 1, ...testCase.subagents } },
        },
      },
      countActiveRuns: () => testCase.activeChildren ?? 0,
    });
    const result = await tool.execute("spawn", { ...task, ...testCase.args });
    expect(isToolResultError(result)).toBe(true);
    expect(callGateway).not.toHaveBeenCalled();
    observeRecoveredSpawn(result, false);
    observeRecoveredSpawn(snapshotToolSearchTargetTranscriptResult(result), false);
  });

  const aged = { ...parent, taskId: "aged-out" };
  const missing = "could not verify";
  const untracked = "cannot safely track this continuation";
  const refusals = [
    { reason: "spent", error: "maxLaunchesPerTask (1/1)" },
    { reason: "full history", error: "older launches can still replay" },
    { reason: "saved denial", error: untracked, origin: null },
    { reason: "aged budget", error: missing, origin: aged, pruned: true as const },
  ];
  const readOnly = [
    {
      reason: "untracked history",
      error: untracked,
      origin: aged,
      pruned: "untracked-turn" as const,
    },
    { reason: "replaced session", error: missing, origin: { ...aged, sessionId: "previous" } },
    { reason: "different store", error: missing, origin: { ...aged, storeId: "other" } },
    {
      reason: "incognito origin",
      error: missing,
      origin: { ...aged, sessionKey: "agent:main:dashboard:incognito-other" },
    },
  ];
  it.each(
    [
      { bind: true, cases: refusals },
      { bind: false, cases: [...refusals, ...readOnly] },
    ].flatMap(({ bind, cases }) =>
      cases.flatMap((refusal) => [
        { visible: false, bind, refusal },
        { visible: true, bind, refusal },
      ]),
    ),
  )(
    "classifies a task refusal (visible=$visible, new binding=$bind, $refusal.reason)",
    async ({ visible, bind, refusal }) => {
      const { reason, error, origin, pruned } = refusal;
      await withSpawnConfig(capped, async () => {
        const runId = bind ? "resumed-turn" : "root-turn";
        const { DEDUPE_MAX } = await import("../../gateway/server-constants.js");
        const launches =
          reason === "full history"
            ? Array.from({ length: DEDUPE_MAX }, (_, index) => ({
                taskId: "older-" + index,
                updatedAt: Date.now(),
                requests: ["spent"],
              }))
            : [
                {
                  taskId: origin === undefined ? "root-turn" : "earlier",
                  updatedAt: 1,
                  requests: ["spent"],
                },
              ];
        await sessions.upsertSessionEntryCore(parent, {
          sessionId: parent.sessionId,
          updatedAt: 1,
          $subagentTaskLaunches: launches,
          $subagentLaunchHistoryPruned: pruned,
          ...(origin !== undefined
            ? { $subagentLaunchTurns: [{ runId: "root-turn", origin, updatedAt: 1 }] }
            : {}),
        });
        const read = () => sessions.loadExactSessionEntryReadOnly(parent)?.entry;
        const before = structuredClone(read());
        const callGateway = vi.spyOn(inProcessGateway, "callInProcessGatewayTool");
        const create = vi.spyOn(inProcessGateway, "callInProcessGatewayToolWithCreation");
        const dispatch = vi.spyOn(
          await import("../subagents/spawn/subagent-spawn-gateway.js"),
          "callNativeSubagentGateway",
        );
        const registerRun = vi.fn();
        const args = { ...task, visible };
        const claim = claimAgentRunContext(
          runId,
          {
            ...parent,
            resumesRunId: bind ? "root-turn" : undefined,
          },
          { trackOwner: true },
        );
        try {
          expect(claim).toBeDefined();
          const result = await executeCappedSpawn({ requesterTurnRunId: runId, registerRun }, args);
          expect(result.details).toMatchObject({
            status: "forbidden",
            error: expect.stringContaining(error),
          });
          expect(isToolResultError(result)).toBe(true);
          expect(callGateway).not.toHaveBeenCalled();
          expect(create).not.toHaveBeenCalled();
          expect(dispatch).not.toHaveBeenCalled();
          expect(registerRun).not.toHaveBeenCalled();
          expect(sessions.listSessionEntriesReadOnly({ agentId: parent.agentId })).toHaveLength(1);
          const after = read();
          expect(after?.$subagentTaskLaunches).toEqual(launches);
          if (bind) {
            expect(after?.$subagentLaunchTurns).toMatchObject(
              origin !== undefined
                ? [
                    { runId: "root-turn", origin },
                    { runId, origin },
                  ]
                : [{ runId, origin: { taskId: "root-turn" } }],
            );
          } else {
            expect(after).toEqual(before);
          }
          observeRecoveredSpawn(result, bind, args);
          observeRecoveredSpawn(snapshotToolSearchTargetTranscriptResult(result), bind, args);
        } finally {
          releaseAgentRunContext(runId, claim);
        }
      });
    },
  );

  it("refuses an RPC-only visible spawn without touching the budget or holding an active slot", async () => {
    await withSpawnConfig(capped, async () => {
      const runId = "root-turn";
      const launches = [{ taskId: runId, updatedAt: 1, requests: [] }];
      await sessions.upsertSessionEntryCore(parent, {
        sessionId: parent.sessionId,
        updatedAt: 1,
        $subagentTaskLaunches: launches,
      });
      const read = () => sessions.loadExactSessionEntryReadOnly(parent)?.entry;
      const before = structuredClone(read());
      expect(before?.$subagentTaskLaunches).toEqual(launches);
      const patch = vi.spyOn(sessions, "patchSessionEntryCore");
      const rpc = vi
        .spyOn(gateway, "callGatewayTool")
        .mockRejectedValue(new Error("unexpected RPC"));
      const create = vi.spyOn(inProcessGateway, "callInProcessGatewayToolWithCreation");
      const registerRun = vi.fn();
      const tool = createSessionsSpawnTool({
        agentSessionKey: parent.sessionKey,
        requesterTurnRunId: runId,
        config: capped,
        countActiveRuns: () => 1,
        registerRun,
      });
      const refusal = await tool.execute("spawn", task).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(Error);
      expect(refusal).toMatchObject({
        message: expect.stringContaining("requires in-process Gateway dispatch. Omit visible"),
      });
      expect(registerRun).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
      expect(sessions.listSessionEntriesReadOnly({ agentId: parent.agentId })).toHaveLength(1);
      expect.soft(read()).toEqual(before);
      expect.soft(patch.mock.calls).toHaveLength(0);
      expect.soft(create.mock.calls).toHaveLength(0);

      const target = { agentId: parent.agentId, sessionKey: child.key };
      const context = createContext(
        [
          [
            "sessions.create",
            "operator.write",
            "sessions",
            async ({ client, respond }: GatewayRequestHandlerOptions) => {
              const creation = client?.internal?.sessionCreation;
              await sessions.upsertSessionEntryCore(target, {
                sessionId: child.sessionId,
                updatedAt: 1,
              });
              await creation?.bindSubagentLaunch?.({
                ...target,
                sessionId: child.sessionId,
                runId: child.runId,
              });
              creation?.onSubagentDispatch?.();
              respond(true, child);
            },
          ],
        ],
        () => capped,
      );
      const accepted = await withGatewayToolCallerIdentity(
        { ...parent, gatewayContextResolver: () => context },
        () => tool.execute("spawn", task),
      );
      expect(accepted.details).toMatchObject({ status: "accepted", runId: child.runId });
      expect(registerRun).toHaveBeenCalledOnce();
      expect(rpc).not.toHaveBeenCalled();
      expect(read()?.$subagentTaskLaunches?.[0]?.requests).toHaveLength(1);
      expect(
        sessions.loadExactSessionEntryReadOnly(target)?.entry.$subagentLaunchTurns,
      ).toMatchObject([
        { runId: child.runId, origin: { taskId: runId, sessionKey: parent.sessionKey } },
      ]);
      observeRecoveredSpawn(refusal, false);
    });
  });

  it("keeps an unresolved task owner conservative", async () => {
    await withSpawnConfig(capped, async () => {
      const result = await executeCappedSpawn({});
      expect(result.details).toMatchObject({
        status: "forbidden",
        error: expect.stringContaining("could not verify"),
      });
      observeRecoveredSpawn(result, true);
    });
  });

  it.each([false, true])(
    "keeps a task store failure conservative (visible=%s)",
    async (visible) => {
      await withSpawnConfig(capped, async () => {
        await sessions.upsertSessionEntryCore(parent, {
          sessionId: parent.sessionId,
          updatedAt: 1,
        });
        const failure = registerTrustedToolNoStartError(
          new Error("reservation write outcome unknown"),
        );
        vi.spyOn(sessions, "patchSessionEntryCore").mockRejectedValueOnce(failure);
        const args = { ...task, visible };
        const error = await executeCappedSpawn({ requesterTurnRunId: "root-turn" }, args).catch(
          (cause: unknown) => cause,
        );
        expect(error).toBe(failure);
        observeRecoveredSpawn(error, true, args);
      });
    },
  );

  it("classifies an internal argument exception as not started", async () => {
    const tool = createSessionsSpawnTool({ config, countActiveRuns: () => 0 });
    const error = await tool
      .execute("spawn", {
        ...task,
        lightContext: true,
      })
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    observeRecoveredSpawn(error, false);
  });

  it.each([
    {
      name: "hidden target policy",
      args: { runtime: "subagent", visible: false, agentId: "excluded" },
      cfg: config,
      mutatingAction: false,
      details: { status: "forbidden" },
    },
    {
      name: "hidden sandbox rejection after admission",
      args: { runtime: "subagent", visible: false, sandbox: "require" },
      cfg: config,
      mutatingAction: true,
      details: { status: "forbidden" },
    },
    {
      name: "ACP unavailable policy",
      args: { runtime: "acp", agentId: "fixture" },
      cfg: { ...config, acp: { enabled: false } },
      mutatingAction: false,
      details: { status: "error" },
    },
    {
      name: "ACP sandbox policy",
      args: { runtime: "acp", agentId: "fixture", sandbox: "require" },
      cfg: { ...config, acp: { enabled: true, backend: backendId } },
      mutatingAction: false,
      details: { status: "forbidden", errorCode: "runtime_policy" },
    },
    {
      name: "ACP initialization failure after session creation",
      args: { runtime: "acp", agentId: "fixture" },
      cfg: {
        ...config,
        acp: { enabled: true, backend: backendId, allowedAgents: ["fixture"] },
      },
      mutatingAction: true,
      details: { status: "error", errorCode: "spawn_failed" },
    },
  ])("classifies $name at its owning effect boundary", async (testCase) => {
    await withSpawnConfig(testCase.cfg, async () => {
      const tool = createSessionsSpawnTool({
        agentSessionKey: "agent:main:main",
        config: testCase.cfg,
      });
      const result = await tool.execute("spawn", { task: "Prepare report", ...testCase.args });
      expect(result.details).toMatchObject(testCase.details);
      observeRecoveredSpawn(result, testCase.mutatingAction);
    });
  });

  it("preserves dispatch failure with nested no-start proof", async () => {
    const failure = new Error("Gateway disconnected");
    registerTrustedToolNoStartError(failure);
    const callGateway = vi
      .spyOn(inProcessGateway, "callInProcessGatewayTool")
      .mockRejectedValue(failure);
    const error = await spawnTool()
      .execute("spawn", task)
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(callGateway).toHaveBeenCalledOnce();
    observeRecoveredSpawn(error, true);
  });

  it("preserves a failure after a child run was created", async () => {
    vi.spyOn(inProcessGateway, "callInProcessGatewayTool")
      .mockResolvedValueOnce(child)
      .mockResolvedValue({ ok: true });
    const registerRun = vi.fn(() => {
      throw new Error("registration unavailable");
    });
    const result = await spawnTool({ registerRun }).execute("spawn", task);
    expect(registerRun).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({
      status: "error",
      childSessionKey: "agent:main:dashboard:child",
    });
    observeRecoveredSpawn(result, true);
  });

  it("records a successful allowed spawn as a committed mutation", async () => {
    vi.spyOn(inProcessGateway, "callInProcessGatewayTool").mockResolvedValue(child);
    const result = await spawnTool({ registerRun: vi.fn() }).execute("spawn", task);
    expect(result.details).toMatchObject({ status: "accepted" });
    const terminal = createToolTerminalObserver("allowed-spawn")({
      toolName: "sessions_spawn",
      result,
      outcome: "success",
      executionStarted: true,
    });
    expect(terminal).toMatchObject({
      executionStarted: true,
      sideEffectEvidence: true,
      effectReceipt: { state: "mutation_committed" },
    });
  });

  it("does not accept public no-start fields as host proof", () => {
    observeRecoveredSpawn(
      {
        content: [],
        details: { status: "error", executionStarted: false },
        effectReceipt: { state: "not_started" },
      },
      true,
    );
  });
});
