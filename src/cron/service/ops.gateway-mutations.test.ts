import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDueIsolatedJob } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { withinTest } from "../../../test/helpers/promise.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import * as gatewayModule from "../../agents/tools/gateway.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "../../agents/tools/in-process-gateway.js";
import * as previews from "../../cron/delivery-preview.js";
import { CronJobsStoreChangedError, loadCronStore, saveCronStore } from "../../cron/store.js";
import * as gatewayProcess from "../../gateway/process-instance.js";
import { bindCronStreamUpdate } from "../../gateway/server-cron-drain.js";
import { withTimeout } from "../../infra/fs-safe.js";
import { getTotalQueueSize } from "../../process/command-queue.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  occupyWorkers,
  readJob,
  withCronGatewayState,
  type CronGatewayFixture,
} from "./ops.gateway.test-support.js";
import { createHeldCronRunner } from "./ops.test-support.js";
import type { CronServiceDeps } from "./state.js";

vi.mock("../isolated-agent/model-selection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../isolated-agent/model-selection.js")>();
  const { resolveAgentWorkspaceDir, resolveEffectiveAgentDir } =
    await import("../../agents/agent-scope-config.js");
  const { createPluginMetadataSnapshotFixture } =
    await import("../../plugins/plugin-metadata.test-support.js");
  return {
    ...actual,
    resolveCronModelSelectionOwner: async ({
      cfg,
      agentId = "main",
    }: Parameters<typeof actual.resolveCronModelSelectionOwner>[0]) => ({
      agentId,
      agentDir: resolveEffectiveAgentDir(cfg, agentId),
      workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
      config: cfg,
      metadataSnapshot: createPluginMetadataSnapshotFixture(),
      modelCatalog: { entries: [], routeVariants: [] },
    }),
  };
});

type CallerClosure = "revoked" | "aborted";
type CallerFixture = CronGatewayFixture & {
  closeCaller: (closure: CallerClosure) => void;
  call: AgentToolGatewayRequestCaller;
};
const jobInput = {
  name: "joined Cron mutation",
  agentId: "main",
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "isolated",
  wakeMode: "next-heartbeat",
  payload: { kind: "agentTurn", message: "fixture work" },
  delivery: { mode: "none" },
} as const;

async function withCronGateway(
  run: (fixture: CallerFixture) => Promise<void>,
  listConfiguredChannels?: CronServiceDeps["listConfiguredChannels"],
) {
  await withCronGatewayState(
    async (fixture) => {
      const controller = new AbortController();
      let current = true;
      const caller = {
        agentId: "main",
        sessionKey: "agent:main:cron-mutation-fixture",
        operationalRunInstance: { instanceId: "cron-mutation-fixture", runId: "fixture-run" },
        receiptAuthority: () => {
          if (!current) {
            throw new Error("agent tool caller authority is no longer active");
          }
        },
        gatewayContextResolver: () => fixture.context,
      };
      await run({
        ...fixture,
        closeCaller: (closure) => {
          if (closure === "aborted") {
            controller.abort(new Error("Cron request aborted"));
          } else {
            current = false;
          }
        },
        call: <T>(request: Parameters<AgentToolGatewayRequestCaller>[0]) =>
          withGatewayToolCallerIdentity(caller, () =>
            callAgentToolGatewayRequest<T>({ ...request, signal: controller.signal }),
          ),
      });
    },
    listConfiguredChannels,
    true,
  );
}

async function prepareReport(fixture: CallerFixture, state?: { lastRunAtMs: number }) {
  const update = bindCronStreamUpdate({
    cron: fixture.cron,
    streamWatchers: { stop: vi.fn() },
    reconcile: vi.fn(),
    cancelDisabledExitWatcher: vi.fn(),
    logger: fixture.logger,
  });
  fixture.cron.updateWithPrecondition = (id, patch, precondition, opts) =>
    update(id, patch, opts, precondition);
  const report = await fixture.cron.add({
    ...jobInput,
    enabled: true,
    delivery: { mode: "announce", channel: "last", to: "123", accountId: "work" },
  });
  const edit = (sessionMutationCommitGuard?: () => void) =>
    fixture.call({
      method: "cron.update",
      sessionMutationCommitGuard,
      params: {
        id: report.id,
        patch: { delivery: { channel: "telegram", to: "123" }, ...(state && { state }) },
      },
    });
  return { report, edit };
}

describe("Cron mutation outcomes through the in-process router", () => {
  it.for([
    { stage: "origin", run: "another job" },
    { stage: "preview", run: "another job" },
    { stage: "origin", run: "the edited job" },
    { stage: "preview", run: "the edited job" },
  ] as const)(
    "lets $run finish while cron.update waits for the $stage",
    async ({ stage, run: target }, { signal }) => {
      await withCronGateway(async (fixture) => {
        const { cron, state } = fixture;
        const { report, edit: editReport } = await prepareReport(fixture);
        const healthy =
          target === "the edited job"
            ? report
            : await cron.add({ ...jobInput, enabled: true, name: "healthy" });
        const entered = createDeferredCore();
        const release = createDeferredCore();
        const hold = () => {
          entered.resolve();
          return release.promise;
        };
        const preview = previews.resolveCronDeliveryFailurePreview;
        const spy = vi
          .spyOn(previews, "resolveCronDeliveryFailurePreview")
          .mockImplementation(async (args) => {
            if (stage === "preview") {
              await hold();
            }
            return preview(args);
          });
        const origin = vi.fn(async () => {
          if (stage === "origin") {
            await hold();
          }
          return { channel: "telegram" };
        });
        state.deps.resolveOriginDeliveryContext = origin;
        const held = createHeldCronRunner();
        vi.mocked(fixture.runIsolatedAgentJob).mockImplementation(held.runner);
        const run = cron.run(healthy.id, "force");
        let edit: Promise<unknown> | undefined;
        try {
          await withinTest(held.started, signal);
          edit = editReport();
          await withinTest(
            Promise.race([
              entered.promise,
              edit.then(() => {
                throw new Error("Missing " + stage);
              }),
            ]),
            signal,
          );
          held.release.resolve({ status: "ok" });
          await expect(
            withTimeout(run, 5_000, { message: "Blocked finalization during Gateway " + stage }),
          ).resolves.toEqual({ ok: true, ran: true });
          await expect(fixture.finished(healthy.id)).resolves.toMatchObject({ status: "ok" });
          const saved = await readJob(fixture, healthy.id);
          expect(saved?.state.lastRunStatus).toBe("ok");
          expect(saved?.state.runningAtMs).toBeUndefined();
          expect(saved?.state.lastRunAtMs).toBeTypeOf("number");
          release.resolve();
          await expect(edit).resolves.toMatchObject({
            id: report.id,
            delivery: { channel: "telegram", accountId: "work" },
          });
          expect(origin).toHaveBeenCalledOnce();
          expect(spy).toHaveBeenCalledOnce();
          expect((await readJob(fixture, report.id))?.delivery).toMatchObject({
            channel: "telegram",
            accountId: "work",
          });
          const settled = await readJob(fixture, healthy.id);
          expect(settled?.state.lastRunStatus).toBe("ok");
          expect(settled?.state.lastRunAtMs).toBe(saved?.state.lastRunAtMs);
          expect(settled?.state.runningAtMs).toBeUndefined();
          expect(held.runner).toHaveBeenCalledOnce();
        } finally {
          release.resolve();
          held.release.resolve({ status: "ok" });
          await Promise.allSettled([run, edit]);
          spy.mockRestore();
        }
      });
    },
  );

  it.each([
    { change: "pending transfer", peer: { pendingOwnerProfileId: "new-owner" } },
    { change: "authority recovery", peer: { runtimeAuthorityRecoveryRequired: true } },
    {
      change: "replacement grant",
      peer: {
        runtimeAuthority: {
          version: 1,
          runtimeId: "fixture",
          namespace: "fixture.apps",
          payload: { apps: [{ id: "calendar" }] },
        },
      },
    },
    { change: "explicit state edit", peer: { state: { lastRunAtMs: 500 } } },
    {
      change: "replacement run",
      peer: { state: { runningAtMs: 500, runningReceiptId: "new-run" } },
    },
  ] as const)(
    "preserves a competing $change during the Gateway preview",
    async ({ change, peer }) => {
      await withCronGateway(async (fixture) => {
        const { report, edit } = await prepareReport(
          fixture,
          change === "explicit state edit" ? { lastRunAtMs: 100 } : undefined,
        );
        if (change === "replacement run") {
          const current = await loadCronStore(fixture.storePath);
          current.jobs[0]!.state = { ...peer.state, runningReceiptId: "original-run" };
          await saveCronStore(fixture.storePath, current);
        }
        const preview = previews.resolveCronDeliveryFailurePreview;
        const spy = vi
          .spyOn(previews, "resolveCronDeliveryFailurePreview")
          .mockImplementationOnce(async (args) => {
            const current = await loadCronStore(fixture.storePath);
            Object.assign(current.jobs[0]!, peer);
            await saveCronStore(fixture.storePath, current);
            return preview(args);
          });
        try {
          await expect(edit()).rejects.toBeInstanceOf(CronJobsStoreChangedError);
          expect(spy).toHaveBeenCalledOnce();
          expect(await readJob(fixture, report.id)).toMatchObject({
            ...peer,
            delivery: report.delivery,
          });
        } finally {
          spy.mockRestore();
        }
      });
    },
  );

  it.each(["origin", "preview", "default agent", "revoked", "aborted"] as const)(
    "rejects a stale Gateway delivery edit during %s",
    async (change) => {
      await withCronGateway(async (fixture) => {
        const { report, edit } = await prepareReport(fixture);
        let authorized = true;
        const rename = () =>
          withTimeout(fixture.cron.update(report.id, { name: "Peer edit" }), 5_000, {
            message: "Blocked concurrent edit",
          });
        const read = vi.fn(async () => {
          if (change === "origin") {
            await rename();
          } else if (change === "default agent") {
            fixture.state.deps.resolveDefaultAgentId = () => "other";
          }
          return { channel: "telegram" };
        });
        fixture.state.deps.resolveOriginDeliveryContext = read;
        const preview = previews.resolveCronDeliveryFailurePreview;
        const spy = vi
          .spyOn(previews, "resolveCronDeliveryFailurePreview")
          .mockImplementationOnce(async (args) => {
            if (change === "preview") {
              await rename();
            } else if (change === "revoked") {
              authorized = false;
            } else if (change === "aborted") {
              fixture.closeCaller(change);
            }
            return preview(args);
          });
        try {
          const changed = change === "origin" || change === "preview";
          const write = edit(() => {
            if (!authorized) {
              throw new Error("Caller no longer active");
            }
          });
          if (changed) {
            await expect(write).rejects.toMatchObject({ details: { code: "CRON_JOB_CHANGED" } });
          } else {
            await expect(write).rejects.toThrow(
              change === "default agent"
                ? /default agent changed/
                : change === "revoked"
                  ? /no longer active/
                  : /request aborted/,
            );
          }
          await fixture.settle();
          expect(read).toHaveBeenCalledOnce();
          expect(await readJob(fixture, report.id)).toMatchObject({
            name: changed ? "Peer edit" : report.name,
            delivery: report.delivery,
          });
        } finally {
          spy.mockRestore();
        }
      });
    },
  );

  it.each(["renamed", "removed"] as const)(
    "answers a re-declaration with a conflict when its report is %s during the last-chat read",
    async (change) => {
      await withCronGateway(async (fixture) => {
        const input = {
          ...jobInput,
          declarationKey: "report",
          failureAlert: { accountId: "work" },
        };
        const declare = (delivery: object) =>
          fixture.call<{ id: string }>({ method: "cron.add", params: { ...input, delivery } });
        await declare({ mode: "announce", channel: "last" });
        const report = (await loadCronStore(fixture.storePath)).jobs[0]!;
        const read = vi.fn(async () => {
          await (change === "renamed"
            ? fixture.cron.update(report.id, { name: "Peer edit" })
            : fixture.cron.remove(report.id));
          return { channel: "slack" };
        });
        fixture.state.deps.resolveOriginDeliveryContext = read;
        const error = await declare({ mode: "announce", channel: "telegram", to: "123" }).catch(
          (cause: unknown) => cause,
        );
        expect(read).toHaveBeenCalledOnce();
        expect.soft(error).toMatchObject({
          gatewayCode: "INVALID_REQUEST",
          details: { code: "CRON_JOB_CHANGED", mutationAccepted: false },
        });
        expect
          .soft(String(error))
          .toContain(
            change === "renamed"
              ? "review the latest version before retrying"
              : "refresh the automation list and check whether the job still exists before retrying",
          );
        expect.soft(String(error)).not.toContain(fixture.storePath);
        const saved = await readJob(fixture, report.id);
        expect(saved && { name: saved.name, delivery: saved.delivery }).toEqual(
          change === "renamed" ? { name: "Peer edit", delivery: report.delivery } : undefined,
        );
      });
    },
  );

  it("persists the current timezone on expression-only tool edits, including revision conflicts", async () => {
    await withCronGateway(async (fixture) => {
      const job = await fixture.cron.add({
        name: "morning brief",
        description: "Synthetic timezone regression",
        enabled: true,
        schedule: { kind: "cron", expr: "0 8 * * *", tz: "Asia/Shanghai" },
        sessionTarget: "main",
        wakeMode: "next-heartbeat",
        payload: { kind: "systemEvent", text: "Synthetic brief" },
      });
      const calls: string[] = [];
      let concurrentTimezone: string | undefined;
      const gatewaySpy = vi
        .spyOn(gatewayModule, "callGatewayTool")
        .mockImplementation(async <T>(method: string, _opts: unknown, params: unknown) => {
          calls.push(method);
          if (method === "cron.update" && concurrentTimezone) {
            const tz = concurrentTimezone;
            concurrentTimezone = undefined;
            await fixture.call({
              method: "cron.update",
              params: { id: job.id, patch: { schedule: { ...job.schedule, tz } } },
            });
          }
          return await fixture.call<T>({ method, params });
        });
      onTestFinished(() => gatewaySpy.mockRestore());
      const tool = createCronTool();
      for (const tz of ["Asia/Shanghai", "Europe/Paris"]) {
        calls.length = 0;
        concurrentTimezone = tz === "Europe/Paris" ? tz : undefined;
        await tool.execute("edit-time", {
          action: "update",
          jobId: job.id,
          job: { schedule: { kind: "cron", expr: "0 9 * * *" } },
        });
        await fixture.settle();
        const persisted = await readJob(fixture, job.id);
        expect(persisted).toMatchObject({
          name: job.name,
          description: job.description,
          payload: job.payload,
          schedule: { kind: "cron", expr: "0 9 * * *", tz },
        });
        expect(calls).toEqual(
          tz === "Asia/Shanghai"
            ? ["cron.get", "cron.update"]
            : ["cron.get", "cron.update", "cron.get", "cron.update"],
        );
      }
      expect(fixture.runIsolatedAgentJob).not.toHaveBeenCalled();
    });
  });

  it.each(["execute", "revoke", "abort", "stop"] as const)(
    "releases caller cleanup without waiting for an accepted manual payload: %s",
    async (outcome) => {
      await withCronGateway(async (fixture) => {
        const now = Date.now();
        const job = createDueIsolatedJob({ id: "retained-tool-run", nowMs: now, nextRunAtMs: now });
        const payloadStarted = createDeferredCore();
        const releasePayload = createDeferredCore();
        const cleanupFinished = createDeferredCore();
        const releaseResources = vi.fn(() => {
          fixture.closeCaller("aborted");
          cleanupFinished.resolve();
        });
        const { blocker, releaseBlocker, targetCalls } = await occupyWorkers(
          fixture,
          job,
          async () => {
            payloadStarted.resolve();
            await releasePayload.promise;
            return { status: "ok" };
          },
        );
        try {
          const ack = await runWithAsyncWorkResources(async (onAcquired) => {
            onAcquired({ release: releaseResources });
            return await fixture.call({
              method: "cron.run",
              params: { id: job.id, mode: "force" },
            });
          });
          expect(ack).toMatchObject({ ok: true, enqueued: true });
          expect(releaseResources).not.toHaveBeenCalled();
          expect(targetCalls()).toHaveLength(0);
          if (outcome === "revoke") {
            fixture.closeCaller("revoked");
          }
          if (outcome === "abort") {
            fixture.closeCaller("aborted");
          }
          if (outcome === "stop") {
            fixture.cron.stop();
          }
          releaseBlocker.resolve();
          await blocker;
          if (outcome !== "stop") {
            await payloadStarted.promise;
            await cleanupFinished.promise;
            expect(releaseResources).toHaveBeenCalledOnce();
            expect(targetCalls()).toHaveLength(1);
          }
          releasePayload.resolve();
          const terminal = await fixture.finished(job.id);
          await cleanupFinished.promise;
          expect(terminal.status).toBe(outcome === "stop" ? "skipped" : "ok");
          expect(targetCalls()).toHaveLength(outcome === "stop" ? 0 : 1);
          expect(releaseResources).toHaveBeenCalledOnce();
          expect((await readJob(fixture, job.id))?.state.queuedAtMs).toBeUndefined();
        } finally {
          releaseBlocker.resolve();
          releasePayload.resolve();
          await blocker;
        }
      });
    },
  );

  it("leaves durable state unchanged when its caller is aborted during validation", async () => {
    const validating = createDeferredCore();
    const resumeValidation = createDeferredCore();
    await withCronGateway(
      async (fixture) => {
        const before = await loadCronStore(fixture.storePath);
        const pending = fixture.call({ method: "cron.add", params: jobInput });
        try {
          await Promise.race([
            validating.promise,
            pending.then(() => {
              throw new Error("Cron mutation returned before its validation boundary");
            }),
          ]);
          fixture.closeCaller("aborted");
          resumeValidation.resolve();
          await expect(pending).rejects.toThrow("Cron request aborted");
          await fixture.settle();
          expect(await loadCronStore(fixture.storePath)).toEqual(before);
          expect(fixture.runIsolatedAgentJob).not.toHaveBeenCalled();
        } finally {
          resumeValidation.resolve();
          await Promise.allSettled([pending]);
        }
      },
      async () => {
        validating.resolve();
        await resumeValidation.promise;
        return [];
      },
    );
  });

  it.each([
    { closure: "revoked", reportingError: false },
    { closure: "aborted", reportingError: true },
  ] as const)(
    "preserves committed state and outcome when $closure after commit (reporting error: $reportingError)",
    async ({ closure, reportingError }) => {
      await withCronGateway(async (fixture) => {
        const failure = new Error("Cron post-commit reporting failed");
        let committedBoundaryObserved = false;
        fixture.logger.info.mockImplementation((_details, message) => {
          if (message !== "cron: job added") {
            return;
          }
          committedBoundaryObserved = true;
          fixture.closeCaller(closure);
          if (reportingError) {
            throw failure;
          }
        });
        const pending = fixture.call({ method: "cron.add", params: jobInput });
        if (reportingError) {
          await expect(pending).rejects.toBe(failure);
        } else {
          await expect(pending).resolves.toMatchObject({
            id: expect.any(String),
            name: jobInput.name,
          });
        }
        expect(committedBoundaryObserved).toBe(true);
        const stored = await loadCronStore(fixture.storePath);
        expect(stored.jobs).toHaveLength(1);
        expect(stored.jobs[0]).toMatchObject({
          id: expect.any(String),
          name: jobInput.name,
          payload: jobInput.payload,
        });
      });
    },
  );

  it.each([true, false])(
    "preserves the completed queue decision after caller revocation (accepted: %s)",
    async (accepted) => {
      await withCronGateway(async (fixture) => {
        const now = Date.now();
        const job = createDueIsolatedJob({
          id: "joined-queued-run",
          nowMs: now,
          nextRunAtMs: accepted ? now : now + 60_000,
        });
        const { blocker, releaseBlocker, targetCalls } = await occupyWorkers(fixture, job);
        const processInstanceId = gatewayProcess.getGatewayProcessInstanceId();
        let responseBoundaryObserved = false;
        const processId = vi
          .spyOn(gatewayProcess, "getGatewayProcessInstanceId")
          .mockImplementation(() => {
            responseBoundaryObserved = true;
            fixture.closeCaller("revoked");
            return processInstanceId;
          });
        try {
          const pending = fixture.call({
            method: "cron.run",
            params: { id: job.id, mode: accepted ? "force" : "due" },
          });
          if (accepted) {
            await expect(pending).resolves.toMatchObject({
              ok: true,
              enqueued: true,
              runId: expect.any(String),
              processInstanceId,
            });
          } else {
            await expect(pending).resolves.toMatchObject({
              ok: true,
              ran: false,
              reason: "not-due",
              processInstanceId,
            });
          }
          expect(responseBoundaryObserved).toBe(true);
          const queuedAtMs = (await readJob(fixture, job.id))?.state.queuedAtMs;
          if (accepted) {
            expect(queuedAtMs).toEqual(expect.any(Number));
          } else {
            expect(queuedAtMs).toBeUndefined();
          }
          expect(targetCalls()).toHaveLength(0);
        } finally {
          processId.mockRestore();
          releaseBlocker.resolve();
          await blocker;
          await vi.waitFor(() => expect(getTotalQueueSize()).toBe(0));
        }
        if (accepted) {
          await expect(fixture.finished(job.id)).resolves.toMatchObject({
            jobId: job.id,
            status: "ok",
            error: undefined,
          });
        }
        expect(targetCalls()).toHaveLength(accepted ? 1 : 0);
        expect((await readJob(fixture, job.id))?.state.queuedAtMs).toBeUndefined();
      });
    },
  );
});
