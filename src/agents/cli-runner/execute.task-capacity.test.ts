import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  enqueueCommandInLane,
  getCommandLaneSnapshot,
  getTotalQueueSize,
  setCommandLaneConcurrency,
} from "../../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../../process/command-queue.test-support.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { withLocalSessionPlacementTurnSettlement } from "../session-placement-admission.js";
import {
  prepareSubagentTaskLaunch,
  resolveSubagentTaskExecution,
} from "../subagents/registry/subagent-task-capacity.js";
import { executePreparedCliRun } from "./execute.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  const size = getTotalQueueSize();
  clearRuntimeConfigSnapshot();
  resetCommandQueueStateForTest();
  expect(size).toBe(0);
});

const backend = "google-gemini-cli";
const cliLane = "cli:" + backend;

it.each(["run", "cancel-queued", "cancel-reacquire", "default-off"] as const)(
  "shares Main and task capacity while waiting in a serialized CLI queue: %s",
  async (mode) => {
    const workspaceDir = dirs.make("cli-task-queue-");
    const cap = mode === "default-off" ? undefined : 1;
    const config = { agents: { defaults: { subagents: { maxConcurrentPerTask: cap } } } };
    setRuntimeConfigSnapshot(config);
    setCommandLaneConcurrency("main", 1);
    const root = prepareSystemAgentRunAdmission(config, "root", "main", "cli-task-fixture");
    const child = prepareSystemAgentRunAdmission(config, "child", "main", "cli-task-fixture");
    const rootKey = "agent:main:dashboard:root";
    const claim = {
      agentId: "main",
      runId: "child",
      sessionKey: "agent:main:dashboard:child",
      sessionId: "child-session",
    };
    using launch = prepareSubagentTaskLaunch(
      cap,
      rootKey,
      { sessionKey: rootKey, operationalRunInstance: root.operationalRunInstance },
      "root",
    );
    launch?.bind(claim.runId, claim.sessionKey, claim.sessionId);
    const capacity = resolveSubagentTaskExecution(
      child.operationalRunInstance,
      claim.sessionKey,
      claim.sessionId,
    )?.capacity;
    expect(capacity?.maxConcurrent).toBe(cap);
    const controller = new AbortController();
    const params = {
      ...claim,
      config,
      workspaceDir,
      sessionFile: path.join(workspaceDir, "child.jsonl"),
      provider: backend,
      model: "fixture",
      lane: "main",
      timeoutMs: 10000,
      preparedRunAdmission: child,
      admittedRunContext: await child.admit("embedded"),
      abortSignal: controller.signal,
    };
    const context = createPreparedCliContext(
      params,
      {
        id: backend,
        bundleMcp: false,
        config: {
          command: process.execPath,
          args: ["-e", "process.stdout.write('done')"],
          input: "stdin",
          output: "text",
          serialize: true,
          sessionMode: "none",
        },
      },
      { workspaceDir },
    );
    const main = () => getCommandLaneSnapshot("main");
    const starts: { main: number; task?: number }[] = [];
    context.params.onExecutionPhase = ({ phase }) => {
      if (phase === "process_spawned") {
        starts.push({ main: main().activeCount, task: capacity?.active });
      }
    };
    const releaseBackend = createDeferred(),
      releaseMain = createDeferred(),
      releaseTask = createDeferred();
    const holder = enqueueCommandInLane(cliLane, () => releaseBackend.promise);
    const childRun = withLocalSessionPlacementTurnSettlement(
      claim,
      async () => {
        const output = await executePreparedCliRun(context);
        return { payloads: [{ text: output.text }], meta: { durationMs: 1 } };
      },
      {
        ...params,
        abortSignal: mode === "cancel-reacquire" ? undefined : controller.signal,
        isFinalFallbackAttempt: true,
      },
    );
    const pending: Promise<unknown>[] = [holder, childRun.catch(() => undefined)];
    try {
      await vi.waitFor(() => expect(getCommandLaneSnapshot(cliLane).queuedCount).toBe(1));
      expect([main().activeCount, capacity?.active ?? 0]).toEqual([0, 0]);
      const other = enqueueCommandInLane("main", () => releaseMain.promise);
      const sibling = enqueueCommandInLane("subagent:" + rootKey, () => releaseTask.promise, {
        subagentTask: capacity,
      });
      const follower = enqueueCommandInLane(cliLane, async () => starts.length);
      pending.push(other, sibling, follower);
      expect(main()).toMatchObject({ activeCount: 1, queuedCount: 0 });
      expect(capacity?.active).toBe(cap);
      if (mode !== "cancel-queued") {
        releaseBackend.resolve();
        await holder;
        if (cap) {
          await vi.waitFor(() => expect(main().queuedCount).toBe(1));
          releaseMain.resolve();
          await other;
          expect(main()).toMatchObject({ activeCount: 0, queuedCount: 1 });
          expect(starts).toEqual([]);
        }
      }
      if (mode === "cancel-queued" || mode === "cancel-reacquire") {
        controller.abort();
        await expect(childRun).rejects.toMatchObject({ name: "AbortError" });
        expect(starts).toEqual([]);
        releaseBackend.resolve();
      } else {
        releaseTask.resolve();
        await expect(childRun).resolves.toMatchObject({ payloads: [{ text: "done" }] });
        expect(starts).toEqual([{ main: 1, task: cap }]);
      }
      expect(await follower).toBe(starts.length);
    } finally {
      releaseBackend.resolve();
      releaseMain.resolve();
      releaseTask.resolve();
      await Promise.allSettled(pending);
      root.close();
      child.close();
    }
    expect(capacity?.active ?? 0).toBe(0);
    expect(capacity?.waiting.size ?? 0).toBe(0);
  },
);
