import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, test, vi } from "vitest";
import { readSessionArchiveText } from "../../test/helpers/session-archive.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import * as sessionArchive from "../config/sessions/session-accessor.sqlite-archive.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { waitForSessionTranscriptIndexReconcilesInStateDir } from "../config/sessions/session-transcript-reconcile.js";
import { cleanupCronRunSessionAfterRun } from "../cron/isolated-agent/session-cleanup.js";
import { removeCronRunContinuationSessionIfIdle } from "../cron/run-continuation-cleanup.js";
import { CronService } from "../cron/service.js";
import { sweepCronRunSessions } from "../cron/session-reaper.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { expectRpcFailure, expectRpcSuccess } from "./rpc-frame.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { dispatchGatewayRequestInProcessRaw } from "./server-in-process-dispatch.js";
import { createGatewayInstanceRuntime } from "./server-instance-runtime.js";
import * as gatewayLifecycle from "./server-lifecycle-runtime-context.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { createOperatorClient } from "./server-plugin-in-process-dispatch.test-support.js";
import { writeSessionStore } from "./test-helpers.server.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  seedLinearSessionTranscript,
  sessionStoreEntry,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();

test.each([false, true])(
  "cron cleanup keeps completed output readable (deleteAfterRun=%s)",
  async (deleteAfterRun) => {
    const { storePath } = await createSessionStoreDir();
    const baseKey = "agent:main:cron:mail-reader";
    const sessionId = "mail-reader-run";
    const runKey = `${baseKey}:run:${sessionId}`;
    const entry = sessionStoreEntry(sessionId);
    await writeSessionStore({
      entries: {
        [baseKey]: entry,
        [runKey]: {
          ...entry,
          cronRunContinuation: {
            lifecycleRevision: "mail-reader-lifecycle",
            phase: "ready",
            basePersisted: true,
          },
        },
      },
    });
    await seedLinearSessionTranscript({
      sessionKey: baseKey,
      sessionId,
      storePath,
      role: "assistant",
      contents: ["Synthetic email summary"],
    });
    const history = () => directSessionReq("chat.history", { sessionKey: runKey });
    expectRpcSuccess(await history(), {
      messages: [expect.objectContaining({ role: "assistant" })],
    });
    const bind = vi
      .spyOn(gatewayLifecycle, "bindGatewayLifecycleRequest")
      .mockReturnValue(async <T>(request: { method: string; params?: unknown }) => {
        assert(isRecord(request.params));
        const response = await directSessionReq(request.method, request.params);
        expect(response.ok, JSON.stringify(response.error)).toBe(true);
        return response.payload as T;
      });
    try {
      const current = loadSessionEntry({ sessionKey: baseKey, storePath })!;
      expect(
        await cleanupCronRunSessionAfterRun({
          job: { deleteAfterRun, sessionTarget: "isolated" },
          agentSessionKey: baseKey,
          sessionId,
          lifecycleRevision: current.lifecycleRevision!,
          sessionUpdatedAt: current.updatedAt,
          reason: "hook-completed",
        }),
      ).toBe(deleteAfterRun ? "deleted" : "not-requested");
      await removeCronRunContinuationSessionIfIdle(runKey, undefined, undefined, storePath);
      expectRpcSuccess(
        await directSessionReq("chat.history", { sessionKey: deleteAfterRun ? runKey : baseKey }),
        { messages: [expect.objectContaining({ content: "Synthetic email summary" })] },
      );
      if (deleteAfterRun) {
        expect(loadSessionEntry({ sessionKey: baseKey, storePath })).toBeUndefined();
        await removeCronRunContinuationSessionIfIdle(runKey, undefined, undefined, storePath);
        expect(loadSessionEntry({ sessionKey: runKey, storePath })?.sessionId).toBe(sessionId);
        expect(
          await sweepCronRunSessions({
            agentId: "main",
            sessionStorePath: storePath,
            nowMs: Date.now() + 25 * 3_600_000,
            log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          }),
        ).toMatchObject({ pruned: 1 });
        expect(await history()).toMatchObject({ ok: true, payload: { messages: [] } });
      } else {
        expect(loadSessionEntry({ sessionKey: runKey, storePath })).toBeUndefined();
        expect(loadSessionEntry({ sessionKey: baseKey, storePath })?.sessionId).toBe(sessionId);
      }
    } finally {
      bind.mockRestore();
    }
  },
);

test.each(["current", "revoked"] as const)(
  "cron.remove settles delayed history deletion with %s operator authority",
  async (authority) => {
    const { dir, storePath } = await createSessionStoreDir();
    await writeSessionStore({ entries: {} });
    const { getRuntimeConfig } = await getGatewayConfigModule();
    const cronStorePath = path.join(dir, "cron", "jobs.json");
    const cron = new CronService({
      scheduler: createTestGatewayScheduler(),
      storePath: cronStorePath,
      sessionStorePath: storePath,
      defaultAgentId: "main",
      cronEnabled: false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    const job = await cron.add({
      name: "delayed history cleanup",
      enabled: false,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "synthetic cleanup fixture" },
      delivery: { mode: "none" },
    });
    const sessionKey = `agent:main:cron:${job.id}`;
    const sessionIds = ["cleanup-history-first", "cleanup-history-second", "cleanup-current"];
    const events = sessionIds.map((id) => ({
      type: "session" as const,
      id,
      content: `preserve ${id}`,
    }));
    for (const [index, sessionId] of sessionIds.entries()) {
      await replaceSessionEntry({ sessionKey, storePath }, { sessionId, updatedAt: index + 1 });
      await replaceTranscriptEvents({ sessionKey, sessionId, storePath }, [events[index]!]);
    }
    await waitForSessionTranscriptIndexReconcilesInStateDir(dir);

    const executions: Promise<unknown>[] = [];
    const cfg = getRuntimeConfig();
    const context = createDirectChatContext({
      cron,
      cronStorePath,
      getRuntimeConfig: () => ({
        ...cfg,
        gateway: {
          ...cfg.gateway,
          roles: {
            default: "administrator",
            definitions: {
              administrator: {
                scopes: ["operator.admin"],
                agents: "*",
                sessions: { others: "write" },
              },
              reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
            },
          },
        },
      }),
      trackExecution: (run) => {
        const execution = trackAsyncWork(run);
        executions.push(execution);
        void execution.catch(() => {});
        return execution;
      },
    });
    context.resolveGatewayContext = () => context;
    const runtime = createGatewayInstanceRuntime({
      getContext: () => context,
      getMethodRegistry: createRequestGatewayMethodRegistry,
      isDispatchAvailable: () => true,
    });
    context.lifecycleRuntime = runtime.lifecycle;
    const client = createOperatorClient({
      profileName: "cron-cleanup",
      scopes: ["operator.admin"],
    });
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const gate = createEnteredGate();
    const materialize = sessionArchive.materializeSessionStateDeletePlans;
    let blocked = false;
    const archiveGate = vi
      .spyOn(sessionArchive, "materializeSessionStateDeletePlans")
      .mockImplementation(async (...args) => {
        const result = await materialize(...args);
        if (!blocked) {
          blocked = true;
          await gate.hold();
        }
        return result;
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const removal = dispatchGatewayRequestInProcessRaw(
      "cron.remove",
      { id: job.id },
      { client, context },
    );
    const observed = removal.then(
      (response) => ({ response }),
      (error: unknown) => ({ error: error instanceof Error ? error.stack : String(error) }),
    );
    try {
      await Promise.race([
        gate.entered,
        observed.then((outcome) => {
          throw new Error(
            `cron.remove finished before archive materialization: ${JSON.stringify(outcome)}`,
          );
        }),
      ]);
      expect(await cron.readJob(job.id)).toBeUndefined();
      expect(loadSessionEntry({ sessionKey, storePath })?.sessionId).toBe(sessionIds[2]);
      await vi.advanceTimersByTimeAsync(10_001);
      vi.useRealTimers();
      if (authority === "revoked") {
        await setCanonicalUserProfileRole(client.authenticatedUserProfile!.profileId, "reader");
      }
      gate.release();
      const outcome = await observed;
      const handlerSettlements = await Promise.allSettled(executions);
      const archives = (await fs.readdir(dir)).filter((name) => name.includes(".deleted."));
      const archived = archives.map((name) => readSessionArchiveText(path.join(dir, name)));
      const result = {
        outcome,
        base: loadSessionEntry({ sessionKey, storePath }),
        archivedGenerations: events.map((event) =>
          archived.some((content) => content.includes(JSON.stringify(event))),
        ),
        handlerErrors: handlerSettlements.flatMap((settlement) =>
          settlement.status === "fulfilled" ? [] : [String(settlement.reason)],
        ),
      };
      expect(result).toMatchObject({
        outcome: { response: { ok: true, payload: { removed: true } } },
        base: undefined,
        archivedGenerations: [true, true, true],
        handlerErrors: [],
      });
      for (const sessionId of sessionIds) {
        expect(await loadTranscriptEvents({ sessionKey, sessionId, storePath })).toEqual([]);
      }
      if (authority === "revoked") {
        const nextJob = structuredClone(
          await cron.add({
            name: "retained after role change",
            enabled: false,
            schedule: { kind: "every", everyMs: 60_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            payload: { kind: "agentTurn", message: "synthetic cleanup fixture" },
            delivery: { mode: "none" },
          }),
        );
        expectRpcFailure(
          await dispatchGatewayRequestInProcessRaw(
            "cron.remove",
            { id: nextJob.id },
            { client, context },
          ),
          { code: "FORBIDDEN", message: expect.stringContaining("operator role changed") },
        );
        expect(await cron.readJob(nextJob.id)).toEqual(nextJob);
      }
    } finally {
      vi.useRealTimers();
      gate.release();
      await observed;
      await Promise.allSettled(executions);
      archiveGate.mockRestore();
      runtime.close();
      cron.stop();
    }
  },
);
