import { expect, vi } from "vitest";
import {
  loadExactSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { callGateway } from "../../../gateway/call.js";
import { createRequestGatewayMethodRegistry } from "../../../gateway/server-methods.js";
import type { GatewayRequestContext } from "../../../gateway/server-methods/types.js";
import { createGatewayRequestContext } from "../../../gateway/server-request-context.js";
import { makeContextParams } from "../../../gateway/server-request-context.test-support.js";
import type { AcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import { maybeSpawnVisibleSession } from "../../tools/sessions-spawn-visible.js";
import type { SessionStoreEntry } from "./subagent-registry.lifecycle-fixture.test-support.js";
import * as registry from "./subagent-registry.test-helpers.js";

export function createGatewayContext() {
  const lifecycleRuntime: GatewayRequestContext["lifecycleRuntime"] = {
    dispatchAgent: (params, timeoutMs) => callGateway({ method: "agent", params, timeoutMs }),
    waitForAgent: (params, timeoutMs, signal) =>
      callGateway({ method: "agent.wait", params, timeoutMs, signal }),
    dispatchSessionMethod: (method, params, options) =>
      callGateway({
        method,
        params,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
        assertDispatchCurrent: options?.assertCurrent,
        onDispatch: options?.onDispatch,
        ...(options?.expectedSessionMutationTarget
          ? { expectedSessionMutationTarget: options.expectedSessionMutationTarget }
          : {}),
      }),
    sendNotice: async () => {
      throw new Error("Unexpected lifecycle notice");
    },
  };
  const methodRegistry = createRequestGatewayMethodRegistry();
  const context = Object.assign(
    createGatewayRequestContext(
      makeContextParams({ getAttachedGatewayMethodRegistry: () => methodRegistry }),
    ),
    { lifecycleRuntime, localEmbedded: true },
  );
  context.resolveGatewayContext = () => context;
  return context;
}

export function createRequesterWakeSessionFixture(params: {
  requesterSessionKey: string;
  getSessionStore: () => Record<string, SessionStoreEntry>;
  getSessionStorePath: () => string;
}) {
  const prepareChildSession = async (
    childSessionKey: string,
    sessionId: string,
    updatedAt = Date.now(),
  ) => {
    const scope = {
      agentId: "main",
      storePath: params.getSessionStorePath(),
      sessionKey: childSessionKey,
    };
    await replaceSessionEntry(scope, { sessionId, lifecycleRevision: "original", updatedAt });
    const entry = loadExactSessionEntryReadOnly(scope)?.entry;
    if (!entry) {
      throw new Error("Requester wake fixture did not persist its child session");
    }
    params.getSessionStore()[childSessionKey] = entry;
    return entry;
  };

  const spawnVisibleChild = async ({
    runId,
    childSessionKey,
    requesterTurnRunId,
  }: {
    runId: string;
    childSessionKey: string;
    requesterTurnRunId: string;
  }) => {
    const sessionEntry = await prepareChildSession(childSessionKey, `sess-${runId}`);
    const result = await maybeSpawnVisibleSession({
      raw: { visible: true },
      task: `finish ${runId}`,
      label: runId,
      runtime: "subagent",
      sandbox: "inherit",
      expectsCompletionMessage: true,
      options: {
        agentSessionKey: params.requesterSessionKey,
        requesterTurnRunId,
        requesterAgentIdOverride: "main",
        config: {
          agents: { defaults: { model: "openai/gpt-6-astra" }, entries: { main: {} } },
          session: { mainKey: "main", scope: "per-sender" },
        },
        callGateway: vi.fn(async () => ({
          key: childSessionKey,
          sessionId: sessionEntry.sessionId,
          entry: sessionEntry,
          runStarted: true,
          runId,
        })) as never,
        registerRun: registry.registerSubagentRun,
        countActiveRuns: () => 0,
      },
    });
    expect(result).toMatchObject({ status: "accepted", runId });
  };

  const settleTurn = async (
    runId: string,
    acceptedSessionSpawns: AcceptedSessionSpawn[],
    yielded = true,
  ) => {
    const { withLocalSessionPlacementTurnSettlement } =
      await import("../../session-placement-admission.js");
    return withLocalSessionPlacementTurnSettlement(
      { sessionId: "sess-main", sessionKey: params.requesterSessionKey, agentId: "main", runId },
      async () => ({
        payloads: [],
        acceptedSessionSpawns,
        meta: {
          durationMs: 1,
          yielded,
          executionTrace: { runner: "cli", attempts: [], fallbackUsed: false },
        },
      }),
    );
  };
  return { prepareChildSession, spawnVisibleChild, settleTurn };
}
