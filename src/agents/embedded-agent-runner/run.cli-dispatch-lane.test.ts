import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { CommandQueueEnqueueFn } from "../../process/command-queue.types.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createTestAdmittedRunContext } from "../admitted-run-context.test-support.js";
import type { EmbeddedAgentRunResult } from "./types.js";

const runEmbeddedAgentViaCliBackendIfEligible = vi.hoisted(() => vi.fn());
vi.mock("./cli-backend-dispatch.js", () => ({
  runEmbeddedAgentViaCliBackendIfEligible,
}));

import { runEmbeddedAgent } from "./run.js";

const tempRoot = useSessionStoreTempDirs(afterAll, "cli-dispatch-lane-").make();

const dispatchResult: EmbeddedAgentRunResult = {
  payloads: [{ text: "dispatched" }],
  meta: {
    durationMs: 1,
    agentMeta: { usage: {} },
  },
} as unknown as EmbeddedAgentRunResult;

function laneRunParams() {
  return {
    admittedRunContext: createTestAdmittedRunContext("run-cli-dispatch-lane-test"),
    sessionId: "recall-lane-session",
    sessionKey: "agent:main:recall-lane-test",
    agentId: "main",
    sessionTarget: {
      agentId: "main",
      sessionId: "recall-lane-session",
      sessionKey: "agent:main:recall-lane-test",
      storePath: join(tempRoot, "sessions.json"),
    },
    sessionFile: join(tempRoot, "session.jsonl"),
    workspaceDir: join(tempRoot, "workspace"),
    prompt: "recall prompt",
    provider: "claude-cli",
    model: "claude-opus-4-8",
    timeoutMs: 5_000,
    runId: "run-cli-dispatch-lane-test",
    config: {},
    cliBackendDispatch: "subscription-auth" as const,
  };
}

describe("runEmbeddedAgent CLI dispatch lane admission", () => {
  beforeEach(() => {
    runEmbeddedAgentViaCliBackendIfEligible.mockReset();
  });

  it("does not fall through to the API when the selected CLI cannot run the fork", async () => {
    runEmbeddedAgentViaCliBackendIfEligible.mockResolvedValue(undefined);
    const params = laneRunParams();
    setRuntimeConfigSnapshot(params.config);
    onTestFinished(clearRuntimeConfigSnapshot);
    await upsertSessionEntryCore(params.sessionTarget, {
      sessionId: params.sessionId,
      updatedAt: 1,
    });
    await expect(runEmbeddedAgent({ ...params, selectedCliBackend: "claude-cli" })).rejects.toThrow(
      "The selected CLI backend",
    );
  });

  it("resolves and executes CLI dispatch inside the global-lane task", async () => {
    const order: string[] = [];
    runEmbeddedAgentViaCliBackendIfEligible.mockImplementation(async () => {
      order.push("dispatch-run");
      return dispatchResult;
    });
    const enqueue: CommandQueueEnqueueFn = async (task) => {
      order.push("global-lane-enter");
      const result = await task();
      order.push("global-lane-exit");
      return result;
    };

    const params = laneRunParams();
    setRuntimeConfigSnapshot(params.config);
    onTestFinished(clearRuntimeConfigSnapshot);
    const sessionEntry: InternalSessionEntry = {
      sessionId: params.sessionId,
      updatedAt: 1,
      lifecycleRevision: "cli-dispatch-lifecycle",
    };
    await upsertSessionEntryCore(params.sessionTarget, sessionEntry);
    const result = await runEmbeddedAgent({ ...params, enqueue });

    expect(result.payloads?.[0]?.text).toBe("dispatched");
    expect(order).toEqual(["global-lane-enter", "dispatch-run", "global-lane-exit"]);
    expect(runEmbeddedAgentViaCliBackendIfEligible).toHaveBeenCalledTimes(1);
    expect(runEmbeddedAgentViaCliBackendIfEligible.mock.calls[0]?.[0].sessionTarget).toMatchObject({
      ...params.sessionTarget,
      expectedWriterRunId: params.runId,
      expectedLifecycleRevision: sessionEntry.lifecycleRevision,
    });
  });

  it.each([true, undefined] as const)(
    "tells CLI dispatch whether the stored session is private (%s)",
    async (privateSession) => {
      runEmbeddedAgentViaCliBackendIfEligible.mockResolvedValue(dispatchResult);
      const params = laneRunParams();
      const sessionKey = `agent:main:private-lane-${privateSession ?? "off"}`;
      const sessionTarget = { ...params.sessionTarget, sessionKey };
      setRuntimeConfigSnapshot(params.config);
      onTestFinished(clearRuntimeConfigSnapshot);
      await upsertSessionEntryCore(sessionTarget, {
        sessionId: params.sessionId,
        updatedAt: 1,
        privateSession,
      });

      await runEmbeddedAgent({ ...params, sessionKey, sessionTarget });

      expect(runEmbeddedAgentViaCliBackendIfEligible.mock.calls[0]?.[0].privateSession).toBe(
        privateSession,
      );
    },
  );
});
