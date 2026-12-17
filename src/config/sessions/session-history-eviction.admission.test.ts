import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { isSessionMutationActive } from "../../sessions/session-controller.lifecycle.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { loadSessionEntryReadOnly } from "./session-accessor.js";
import { observeNativeSqliteIntegrityChecks } from "./session-accessor.sqlite-native-integrity.test-support.js";
import { runExclusiveSqliteSessionWrite } from "./session-accessor.sqlite-scope.js";
import { createSessionHistoryBudgetFixture } from "./session-history-budget.test-support.js";
import { enforceSqliteSessionHistoryDiskBudget } from "./session-history-eviction.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";

const hook = vi.hoisted(() => ({
  beforePlan: undefined as (() => Promise<void>) | undefined,
  afterMaterialize: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../../sessions/session-controller.lifecycle.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../sessions/session-controller.lifecycle.js")>();
  return {
    ...actual,
    runSessionMutation: <T>(params: Parameters<typeof actual.runSessionMutation<T>>[0]) =>
      actual.runSessionMutation({
        ...params,
        run: async () => {
          await hook.beforePlan?.();
          return params.run();
        },
      }),
  };
});
vi.mock("./session-accessor.sqlite-archive.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-accessor.sqlite-archive.js")>();
  return {
    ...actual,
    materializeSessionHistoryEvictionPlan: async (
      ...args: Parameters<typeof actual.materializeSessionHistoryEvictionPlan>
    ) => {
      const result = await actual.materializeSessionHistoryEvictionPlan(...args);
      await hook.afterMaterialize?.();
      return result;
    },
  };
});

let testState: OpenClawTestState;
const pending: Promise<unknown>[] = [];
const releases: Array<() => void> = [];

beforeEach(async () => {
  testState = await createOpenClawTestState({
    prefix: "history-cold-parent-repro-",
    layout: "state-only",
  });
});

afterEach(async () => {
  releases.splice(0).forEach((release) => release());
  await Promise.allSettled(pending.splice(0));
  hook.beforePlan = undefined;
  hook.afterMaterialize = undefined;
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  await testState.cleanup();
});

function own<T>(promise: Promise<T>): Promise<T> {
  pending.push(promise);
  void promise.catch(() => {});
  return promise;
}

it.each(["initial", "replan"] as const)(
  "keeps %s history preparation ordered behind queued writers",
  async (preparationBoundary) => {
    const sessionsDir = testState.sessionsDir();
    fs.mkdirSync(sessionsDir, { recursive: true });
    const storePath = path.join(sessionsDir, "sessions.json");
    const sessionKey = "agent:main:cold-history-repro";
    const oldSessionId = "old-generation";
    const currentSessionId = "current-generation";
    const dayMs = 24 * 60 * 60 * 1000;
    const currentScope = { sessionKey, storePath };
    await createSessionHistoryBudgetFixture(() => ({
      storePath,
      tempDir: sessionsDir,
    })).createHistoricalTranscript({
      sessionKey,
      sessionId: oldSessionId,
      nextSessionId: currentSessionId,
      updatedAt: Date.now() - 8 * dayMs,
      content: "x".repeat(64 * 1024),
    });
    const target = resolveSqliteTargetFromSessionStorePath(storePath);
    const options = { agentId: target.agentId ?? "main", path: target.path };
    const queueWriter = (run: () => void | Promise<void>) =>
      own(
        runExclusiveSqliteSessionWrite(
          options,
          async () => run(),
          "session.history.eviction-prepare",
        ),
      );
    await closeOpenClawAgentDatabaseByPathAsync(options.path);
    const database = openOpenClawAgentDatabase(options);
    database.walMaintenance.checkpoint();
    const peerBytes = 2 * 1024 * 1024;
    fs.writeFileSync(path.join(sessionsDir, "synthetic-pressure.bin"), Buffer.alloc(peerBytes));
    const { measureSessionPhysicalDiskUsage } = await import("./disk-budget.js");
    const before = await measureSessionPhysicalDiskUsage(storePath);

    let blockerReleased = false;
    let observingAdmission = false;
    let parentChecks = 0;
    let laterWriterRan = false;
    const preparationReady = createDeferred();
    const blockerEntered = createDeferred();
    const releaseBlocker = createDeferred();
    releases.push(() => releaseBlocker.resolve());

    observeNativeSqliteIntegrityChecks(database.path, () => {
      parentChecks += Number(observingAdmission);
    });
    const beforePreparation = async () => {
      hook.beforePlan = undefined;
      hook.afterMaterialize = undefined;
      observingAdmission = true;
      void queueWriter(async () => {
        blockerEntered.resolve();
        await releaseBlocker.promise;
        blockerReleased = true;
      });
      await blockerEntered.promise;
      preparationReady.resolve();
    };
    if (preparationBoundary === "initial") {
      hook.beforePlan = beforePreparation;
    } else {
      hook.afterMaterialize = beforePreparation;
    }

    const work = own(
      enforceSqliteSessionHistoryDiskBudget({
        storePath,
        mode: "enforce",
        maintenance: {
          maxDiskBytes: before.totalBytes - 1,
          highWaterBytes: before.totalBytes - peerBytes / 2,
          preserveRecentMs: 7 * dayMs,
        },
      }),
    );
    await preparationReady.promise;
    await yieldToEventLoop();
    const laterWriter = queueWriter(() => {
      expect(blockerReleased).toBe(true);
      laterWriterRan = true;
    });
    expect(laterWriterRan).toBe(false);
    releaseBlocker.resolve();
    await expect(work).resolves.toMatchObject({ removedEntries: 1 });
    await laterWriter;
    observingAdmission = false;
    expect(laterWriterRan).toBe(true);
    expect(parentChecks).toBe(0);
    expect(isSessionMutationActive(storePath, [oldSessionId])).toBe(false);
    expect(loadSessionEntryReadOnly(currentScope)).toMatchObject({
      sessionId: currentSessionId,
    });
  },
);
