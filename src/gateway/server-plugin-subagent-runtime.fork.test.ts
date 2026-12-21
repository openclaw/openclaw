import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { AgentHarnessPreflightError } from "../agents/harness/errors.js";
import type { runIsolatedCompletion } from "../agents/isolated-completion.js";
import type { runSessionSideFork } from "../agents/session-side-fork.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  areDiagnosticsEnabledForProcess,
  onInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
} from "../infra/diagnostic-events.js";
import { diagnosticLogger } from "../logging/diagnostic-runtime.js";
import {
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimePluginScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getBackgroundOwnerLane } from "../process/background-work.js";
import * as commandQueue from "../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../process/command-queue.test-support.js";
import { CommandLane } from "../process/lanes.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  disposeSessionReadContexts,
  identifiedClient,
  initializeSessionReadContext,
  requestContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestOptions,
} from "./server-methods/types.js";
import { createGatewaySubagentRuntime } from "./server-plugin-subagent-runtime.js";
import { requireSessionRowProjection } from "./session-row-projection-access.js";

const sideQuestion = vi.hoisted(() => vi.fn<typeof runSessionSideFork>());
// mock-isolation: the Gateway admission is real; the provider runtime is replaced at its boundary.
vi.mock("../agents/session-side-fork.js", () => ({ runSessionSideFork: sideQuestion }));
const isolated = vi.hoisted(() => vi.fn<typeof runIsolatedCompletion>());
// mock-isolation: keep provider runtime state outside the real Gateway admission and queue.
vi.mock("../agents/isolated-completion.js", () => ({ runIsolatedCompletion: isolated }));

const PLUGIN_ID = "test-session-fork";
const sessionKey = "agent:research:fork-parent";
let config: OpenClawConfig;
let context: GatewayRequestContext;
let lifetime: AbortController;

function fork(client?: GatewayRequestOptions["client"]) {
  const run = () =>
    createGatewaySubagentRuntime(() => context, {}, lifetime.signal).forkSession({
      sessionKey,
      message: "Review the current work",
    });
  return client
    ? withPluginRuntimeGatewayRequestScope(
        { pluginId: PLUGIN_ID, client, isWebchatConnect: () => false },
        run,
      )
    : withPluginRuntimePluginScope({ pluginId: PLUGIN_ID }, run);
}

async function withSession(run: (client: GatewayClient) => Promise<void>) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const owner = ensureProfileForEmail("fork-owner@example.test");
    config.gateway = {
      roles: {
        default: "limited",
        definitions: {
          limited: {
            agents: ["research"],
            scopes: ["operator.read", "operator.write"],
            sessions: { others: "none" },
          },
        },
      },
    };
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    await upsertSessionEntryCore(
      { agentId: "research", sessionKey },
      {
        sessionId: "parent-session",
        updatedAt: 1,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: owner.id },
      },
    );
    context = requestContext(config);
    await initializeSessionReadContext(context);
    try {
      await run(identifiedClient(owner.id));
    } finally {
      await disposeSessionReadContexts();
    }
  });
}

beforeEach(() => {
  resetCommandQueueStateForTest();
  commandQueue.setCommandLaneConcurrency(CommandLane.Subagent, 3);
  sideQuestion.mockReset().mockResolvedValue({ text: "Looks correct." });
  isolated.mockReset();
  config = {
    agents: { entries: { research: { model: "test-provider/research-model" } } },
    plugins: { entries: { [PLUGIN_ID]: { hooks: { allowConversationAccess: true } } } },
  };
  setRuntimeConfigSnapshot(config);
  context = requestContext(config);
  lifetime = new AbortController();
});

afterEach(() => {
  lifetime.abort();
  resetCommandQueueStateForTest();
  resetConfigRuntimeState();
  vi.restoreAllMocks();
});

describe("plugin session forks", () => {
  it("requires explicit conversation access for an external plugin", async () => {
    config.plugins = {};
    await expect(fork()).rejects.toThrow(
      `plugins.entries.${PLUGIN_ID}.hooks.allowConversationAccess`,
    );
    expect(sideQuestion).not.toHaveBeenCalled();
  });

  it("uses the session side-question owner and returns billed cache usage", async () => {
    await withSession(async (client) => {
      sideQuestion.mockImplementation(async (params) => {
        expect(params).toMatchObject({
          agentId: "research",
          provider: "test-provider",
          model: "research-model",
          sessionKey,
          sessionEntry: { sessionId: "parent-session" },
          owner: `plugin:${PLUGIN_ID}`,
          prompt: "Review the current work",
          tools: [],
          forkModel: "latest-turn",
          isNewSession: false,
        });
        expect(params.opts).not.toHaveProperty("onBlockReply");
        expect(params.operatorAuthority).toBeDefined();
        params.assertCurrent?.();
        return {
          text: "Looks correct.",
          usage: { input: 6, output: 4, cacheRead: 20, total: 30 },
        };
      });
      await expect(fork(client)).resolves.toEqual({
        text: "Looks correct.",
        usage: { inputTokens: 6, outputTokens: 4, cacheReadTokens: 20, totalTokens: 30 },
      });
    });
  });

  it("leaves an unavailable side question to its caller and reports other fork failures", async () => {
    await withSession(async (client) => {
      const logError = vi.spyOn(diagnosticLogger, "error").mockImplementation(() => {});
      const unavailable = Object.assign(
        new AgentHarnessPreflightError("Tool policy restricts the fork"),
        {
          code: "SIDE_QUESTION_UNAVAILABLE",
        },
      );
      sideQuestion.mockRejectedValueOnce(unavailable);
      await expect(fork(client)).rejects.toBe(unavailable);
      expect(logError).not.toHaveBeenCalled();

      const failure = new AgentHarnessPreflightError("The model runtime failed to start");
      sideQuestion.mockRejectedValueOnce(failure);
      await expect(fork(client)).rejects.toBe(failure);
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining("lane task error:"),
        expect.objectContaining({ taskKind: "plugin-session-fork" }),
      );
    });
  });

  it("reports a fork failure from its background owner lane once", async () => {
    await withSession(async (client) => {
      const logError = vi.spyOn(diagnosticLogger, "error").mockImplementation(() => {});
      const failure = new Error("The operation was aborted due to timeout");
      sideQuestion.mockImplementationOnce((params) =>
        commandQueue.enqueueCommandInLane(
          getBackgroundOwnerLane(params.owner),
          async () => {
            throw failure;
          },
          { priority: "background" },
        ),
      );
      await expect(fork(client)).rejects.toBe(failure);
      const laneErrors = logError.mock.calls
        .map(([message]) => message)
        .filter((message) => message.startsWith("lane task error:"));
      expect(laneErrors).toEqual([
        expect.stringContaining(`lane task error: lane=background:plugin:${PLUGIN_ID} `),
      ]);
    });
  });

  it("shares the configured subagent cap with completions and serializes concurrent forks", async () => {
    await withSession(async (client) => {
      config.agents!.defaults = { subagents: { maxConcurrent: 1 } };
      commandQueue.setCommandLaneConcurrency(CommandLane.Subagent, 1);
      const completionGate = createEnteredGate();
      const firstForkStarted = createDeferred();
      const threeForksStarted = createDeferred();
      const forksQueued = createDeferred();
      const releaseForks = createDeferred();
      let active = 0;
      let peak = 0;
      let starts = 0;
      isolated.mockImplementation(async (params) => {
        await completionGate.hold();
        return {
          text: "Completion finished.",
          provider: params.provider,
          model: params.model,
          owner: { kind: "harness", id: "test-runtime" },
        };
      });
      sideQuestion.mockImplementation(async () => {
        starts++;
        active++;
        peak = Math.max(peak, active);
        firstForkStarted.resolve();
        if (starts === 3) {
          threeForksStarted.resolve();
        }
        try {
          await releaseForks.promise;
          return { text: "Looks correct." };
        } finally {
          active--;
        }
      });
      const diagnostics = areDiagnosticsEnabledForProcess();
      setDiagnosticsEnabledForProcess(true);
      let enqueued = 0;
      const stop = onInternalDiagnosticEvent((event) => {
        if (event.type === "queue.lane.enqueue" && event.lane === "subagent" && ++enqueued === 4) {
          forksQueued.resolve();
        }
      });
      const completion = withPluginRuntimePluginScope({ pluginId: PLUGIN_ID }, () =>
        createGatewaySubagentRuntime(() => context, {}, lifetime.signal).complete({
          agentId: "research",
          message: "Hold the subagent lane",
        }),
      );
      const forks: Promise<{ text: string }>[] = [];
      try {
        await completionGate.waitForEntry(completion, "completion admission");
        forks.push(fork(client), fork(client), fork(client));
        await awaitGateBeforeSettlement(
          Promise.race([forksQueued.promise, threeForksStarted.promise]),
          Promise.all(forks),
          "fork admission",
        );
        expect(sideQuestion).not.toHaveBeenCalled();
        expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent)).toMatchObject({
          activeCount: 1,
          queuedCount: 3,
          maxConcurrent: 1,
        });
        completionGate.release();
        await completion;
        await awaitGateBeforeSettlement(firstForkStarted.promise, Promise.all(forks), "first fork");
        expect(active).toBe(1);
      } finally {
        completionGate.release();
        releaseForks.resolve();
        await Promise.all([completion, ...forks]);
        stop();
        setDiagnosticsEnabledForProcess(diagnostics);
      }
      expect(starts).toBe(3);
      expect(peak).toBe(1);
    });
  });

  it("keeps fork admission current while parent projection facts are rematerializing", async () => {
    await withSession(async (client) => {
      const projection = requireSessionRowProjection(context);
      sideQuestion.mockImplementationOnce(async (params) => {
        params.assertCurrent?.();
        sessionChanges.emit({
          agentId: "research",
          sessionKey,
          scope: "session-entry",
          factsInvalidated: "category",
        });
        expect(projection.needsMaterialization).toBe(true);
        expect(projection.describe({ agentId: "research", key: sessionKey })).toBeUndefined();
        params.assertCurrent?.();
        return { text: "Reviewed the settled parent." };
      });
      try {
        await expect(fork(client)).resolves.toEqual({ text: "Reviewed the settled parent." });
      } finally {
        await projection.ensureMaterialized();
      }
    });
  });

  it.each(["Gateway binding", "conversation access", "session identity", "session lifecycle"])(
    "revalidates %s after side-question preparation before inference",
    async (authority) => {
      await withSession(async (client) => {
        const caller = client;
        const preparationGate = createEnteredGate();
        const inference = vi.fn();
        sideQuestion.mockImplementationOnce(async (params) => {
          await preparationGate.hold();
          params.assertCurrent?.();
          inference();
          return { text: "must not be generated" };
        });
        const result = fork(caller);
        const rejected = expect(result).rejects.toThrow(
          /current gateway instance binding|allowConversationAccess|changed|not found/u,
        );
        try {
          await preparationGate.waitForEntry(
            result,
            "Session fork settled before side-question preparation",
          );
          if (authority === "Gateway binding") {
            context = requestContext(config);
          } else if (authority === "conversation access") {
            config.plugins = {};
          } else if (authority === "session lifecycle") {
            await upsertSessionEntryCore(
              { agentId: "research", sessionKey },
              { lifecycleRevision: "replacement-lifecycle" },
            );
          } else {
            await upsertSessionEntryCore(
              { agentId: "research", sessionKey },
              { sessionId: "replacement-session", updatedAt: 2 },
            );
          }
        } finally {
          preparationGate.release();
        }
        await rejected;
        expect(inference).not.toHaveBeenCalled();
      });
    },
  );
});
