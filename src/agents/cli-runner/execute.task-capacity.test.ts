import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  claimRpcSourceForTest,
  createRpcSourceForTest,
} from "../../gateway/test-helpers.rpc-source.js";
import {
  enqueueCommandInLane,
  getCommandLaneSnapshot,
  getTotalQueueSize,
  setCommandLaneConcurrency,
} from "../../process/command-queue.js";
import {
  isSubagentWaitBlockedBy,
  onHeldSubagentSlotChange,
} from "../../process/command-queue.state.js";
import { resetCommandQueueStateForTest } from "../../process/command-queue.test-support.js";
import type { CommandQueueWait } from "../../process/command-queue.types.js";
import { registerRpcSource } from "../../sessions/session-controller.rpc-sources.js";
import {
  createOperationalRunInstanceRef,
  prepareSystemAgentRunAdmission,
} from "../admitted-run-context.js";
import { withLocalSessionPlacementTurnSettlement } from "../session-placement-admission.js";
import {
  prepareSubagentTaskLaunch,
  resolveSubagentTaskExecution,
  watchSubagentTaskMailbox,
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
const fixtureBackend = {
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
} satisfies Parameters<typeof createPreparedCliContext>[1];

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
    const context = createPreparedCliContext(params, fixtureBackend, { workspaceDir });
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
    let stopWatching: (() => void) | undefined;
    try {
      await vi.waitFor(() => expect(getCommandLaneSnapshot(cliLane).queuedCount).toBe(1));
      expect([main().activeCount, capacity?.active ?? 0]).toEqual([0, 0]);
      const mainOwner = createOperationalRunInstanceRef("main-holder");
      const taskOwner = createOperationalRunInstanceRef("task-holder");
      const other = enqueueCommandInLane("main", () => releaseMain.promise, {
        subagentTaskOwner: mainOwner,
      });
      const sibling = enqueueCommandInLane("subagent:" + rootKey, () => releaseTask.promise, {
        subagentTask: capacity,
        subagentTaskOwner: taskOwner,
      });
      let ticket: Readonly<CommandQueueWait> | undefined;
      const follower = enqueueCommandInLane(cliLane, async () => starts.length, {
        onQueued: (wait) => {
          ticket = wait;
        },
      });
      const blockedBy = (owner: object) =>
        Boolean(ticket && isSubagentWaitBlockedBy(owner, ticket, undefined));
      let notified = false;
      stopWatching = onHeldSubagentSlotChange(mainOwner, () => {
        notified ||= blockedBy(mainOwner);
      });
      expect([blockedBy(mainOwner), blockedBy(taskOwner)]).toEqual([false, false]);
      pending.push(other, sibling, follower);
      expect(main()).toMatchObject({ activeCount: 1, queuedCount: 0 });
      expect(capacity?.active).toBe(cap);
      if (mode !== "cancel-queued") {
        releaseBackend.resolve();
        await holder;
        if (cap) {
          await vi.waitFor(() => expect(main().queuedCount).toBe(1));
          expect([notified, blockedBy(mainOwner), blockedBy(taskOwner)]).toEqual([
            true,
            true,
            true,
          ]);
          releaseMain.resolve();
          await other;
          expect([blockedBy(mainOwner), blockedBy(taskOwner)]).toEqual([false, true]);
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
      expect(blockedBy(taskOwner)).toBe(false);
    } finally {
      stopWatching?.();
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

it("ends only a serializer holder's observations of a queued CLI reply", async () => {
  const config = { agents: { defaults: { subagents: { maxConcurrentPerTask: 2 } } } };
  setRuntimeConfigSnapshot(config);
  const workspaceDir = dirs.make("cli-serializer-");
  const prepare = async (runId: string) => {
    const admission = prepareSystemAgentRunAdmission(config, runId, "main", "cli-task-fixture");
    const params = {
      runId,
      sessionId: runId + "-session",
      sessionKey: "agent:main:dashboard:" + runId,
      agentId: "main",
      provider: backend,
      model: "fixture",
      config,
      admittedRunContext: await admission.admit("embedded"),
      workspaceDir,
      sessionFile: path.join(workspaceDir, runId + ".jsonl"),
    };
    return {
      admission,
      params,
      context: createPreparedCliContext(params, fixtureBackend, { workspaceDir }),
    };
  };
  const sender = await prepare("sender"),
    target = await prepare("recipient");
  const rpc = createRpcSourceForTest({ kind: "agent" }, target.params);
  registerRpcSource(target.params.runId, rpc);
  const close = await claimRpcSourceForTest(rpc);
  target.context.params.replyOperation = rpc.input.claim?.operation;
  const release = createDeferred(),
    entered = createDeferred();
  sender.context.preparedBackend.beforeExecution = async () => {
    entered.resolve();
    await release.promise;
  };
  const owner = sender.admission.operationalRunInstance;
  const other = createOperationalRunInstanceRef(owner.runId);
  const running = enqueueCommandInLane("main", () => executePreparedCliRun(sender.context), {
    subagentTaskOwner: owner,
    maxConcurrent: 1,
  });
  const control = enqueueCommandInLane("subagent:other", () => release.promise, {
    subagentTaskOwner: other,
  });
  let pending: ReturnType<typeof executePreparedCliRun> | undefined;
  let mainWait: Promise<void> | undefined;
  try {
    await awaitGateBeforeSettlement(entered.promise, running, "sender failed to start");
    const observe = (instance: typeof owner) =>
      watchSubagentTaskMailbox(instance, rpc, target.params.sessionId);
    using existing = observe(owner);
    using unrelated = observe(other);
    expect(existing?.signal.aborted).toBe(false);
    pending = executePreparedCliRun(target.context);
    await vi.waitFor(() => expect(getCommandLaneSnapshot(cliLane).queuedCount).toBe(1));
    using late = observe(owner);
    let stillHoldsMain = false;
    mainWait = enqueueCommandInLane("main", async () => {}, {
      onQueued: (wait) => {
        stillHoldsMain = Boolean(wait && isSubagentWaitBlockedBy(owner, wait, undefined));
      },
    });
    expect(stillHoldsMain).toBe(true);
    expect([existing?.signal.aborted, late?.signal.aborted, unrelated?.signal.aborted]).toEqual([
      true,
      true,
      false,
    ]);
    release.resolve();
    await expect(pending).resolves.toMatchObject({ text: "done" });
    await expect(running).resolves.toMatchObject({ text: "done" });
    expect(unrelated?.signal.aborted).toBe(false);
  } finally {
    release.resolve();
    await Promise.allSettled([running, control, pending, mainWait]);
    close();
    sender.admission.close();
    target.admission.close();
  }
});
