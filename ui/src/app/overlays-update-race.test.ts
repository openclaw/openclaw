// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUpdateRunFixture as updateRunFixture } from "../test-helpers/update-run.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import { client, flushMicrotasks, type RequestFn } from "./overlays-access.test-support.ts";
import {
  disposeTestOverlays,
  runTest,
  settleAtCleanup,
  pendingReply,
  updateHello,
  updateStatusRequest,
  methodRequest,
  requestCalls,
} from "./overlays-update.test-support.ts";
import "./update-missing-run.runtime.ts";

function admissionTest(status: (sent: boolean) => unknown, getRun: () => unknown = () => ({})) {
  const admission = pendingReply({});
  let sent = false;
  const request = vi.fn<RequestFn>(async (method, _params, options) => {
    if (method === "update.run") {
      options?.onSent?.("update-run-request");
      sent = true;
      return admission.promise;
    }
    return method === "update.status" ? status(sent) : method === "update.runs.get" ? getRun() : {};
  });
  return { ...runTest(request), admission, request };
}

const finishedRun = (overrides: Parameters<typeof updateRunFixture>[0] = {}) =>
  updateRunFixture({ phase: "finished", status: "succeeded", finishedAtMs: 3_000, ...overrides });

const unknownOutcome =
  "Couldn’t find the result of this update. Check its status before trying again.";

const notApplied = "The update didn’t go through. OpenClaw is still running 1.0.0. Try again.";

afterEach(async () => {
  await disposeTestOverlays();
  vi.restoreAllMocks();
});

describe("update run response races", () => {
  it("shows inspection guidance when the requested run record cannot be read back", async () => {
    const run = updateRunFixture();
    const request = vi.fn<RequestFn>(async (method) =>
      method === "update.run" ? { ok: true, runId: run.runId } : { run: null },
    );
    const { overlays, expectState } = runTest(request);
    await overlays.runUpdate();
    expectState({
      updateRun: null,
      updateStatusBanner: { tone: "danger", text: unknownOutcome },
      updateRunning: false,
    });
    expect(requestCalls(request, "update.run")).toHaveLength(1);
    expect(requestCalls(request, "update.runs.get")).toHaveLength(1);
  });

  it("retires privileged run facts when reconnect authenticates without administrator access", async () => {
    const run = finishedRun({ status: "failed", reason: "build-failed" });
    const request = updateStatusRequest(() => ({ lastRun: run }));
    const { harness, overlays, expectState } = runTest(request);
    await waitForFast(() => expect(overlays.snapshot.updateRun).toEqual(run));
    expect(overlays.snapshot.recordedUpdateAttempt?.reason).toBe("build-failed");
    harness.update({ phase: "reconnecting", hello: null });
    expect(overlays.snapshot.updateRun).toEqual(run);
    harness.update({ phase: "reconnecting", hello: updateHello(undefined, "operator.read") });
    harness.update({ phase: "connected" });
    expectState({ updateRun: null, recordedUpdateAttempt: null, updateStatusBanner: null });
  });

  it.each(["Gateway", "profile", "administrator", "dispose"] as const)(
    "discards a run read after changing %s",
    async (boundary) => {
      const pending = pendingReply({});
      const run = updateRunFixture();
      const request = methodRequest("update.runs.get", () => pending.promise);
      const { harness, overlays, expectState } = runTest(request);
      await flushMicrotasks();
      harness.emitEvent("update.run.changed", run);
      await flushMicrotasks();
      expect(requestCalls(request, "update.runs.get")).not.toHaveLength(0);
      if (boundary === "Gateway") {
        harness.gateway.connection.gatewayUrl = "ws://other-gateway.test";
        harness.update({ phase: "connecting", client: null, hello: null });
      } else if (boundary === "profile") {
        harness.update({
          selfUser: { id: "other" } as NonNullable<ApplicationGatewaySnapshot["selfUser"]>,
        });
      } else if (boundary === "administrator") {
        harness.update({ hello: updateHello(undefined, "operator.read") });
      } else {
        overlays.dispose();
      }
      pending.resolve({ run });
      await flushMicrotasks();
      expectState({ updateRun: null, recordedUpdateAttempt: null });
    },
  );

  it("ignores a retired reconnect response after a replacement connection reads the final row", async () => {
    const pending = pendingReply({});
    const run = updateRunFixture();
    let reads = 0;
    const firstRequest = vi.fn<RequestFn>(async (method) => {
      if (method === "update.run") {
        return { ok: true, runId: run.runId };
      }
      if (method === "update.runs.get") {
        return ++reads === 1 ? { run } : pending.promise;
      }
      return {};
    });
    const finished = finishedRun({
      updatedAtMs: 4_000,
      finishedAtMs: 4_000,
      after: { version: "2.0.0" },
    });
    const replacement = methodRequest("update.runs.get", () => ({ run: finished }));
    const { harness, overlays, reconnect } = runTest(firstRequest);
    await overlays.runUpdate();
    reconnect();
    await flushMicrotasks();
    harness.update({ phase: "reconnecting" });
    harness.update({ phase: "connected", client: client(replacement) });
    await flushMicrotasks();
    expect(overlays.snapshot.updateRun).toEqual(finished);
    pending.resolve({ run: { ...run, phase: "verifying", updatedAtMs: 3_000 } });
    await flushMicrotasks();
    expect(overlays.snapshot.updateRun).toEqual(finished);
  });

  it("does not send an update after the config-write barrier loses its authority", async () => {
    const drained = pendingReply(undefined);
    const request = vi.fn<RequestFn>(async () => ({}));
    const { harness, overlays } = runTest(request, {
      drainConfigWrites: () => drained.promise,
    });
    const running = settleAtCleanup(overlays.runUpdate());
    expect(overlays.snapshot.updateRunning).toBe(true);
    harness.update({ hello: updateHello(undefined, "operator.read") });
    drained.resolve(undefined);
    await running;
    expect(requestCalls(request, "update.run")).toHaveLength(0);
    expect(overlays.snapshot.updateRunning).toBe(false);
  });
  it("does not show the previous run when the connection drops before the update is sent", async () => {
    const drained = pendingReply(undefined);
    const previous = finishedRun();
    const request = updateStatusRequest(() => ({ lastRun: previous }));
    const { harness, overlays, expectState } = runTest(request, {
      drainConfigWrites: () => drained.promise,
    });
    await waitForFast(() => expect(overlays.snapshot.updateRun).toEqual(previous));
    const operation = settleAtCleanup(overlays.runUpdate());
    harness.update({ phase: "reconnecting" });
    drained.resolve(undefined);
    await operation;
    const reads = requestCalls(request, "update.status").length;
    harness.update({ phase: "connected" });
    await waitForFast(() =>
      expect(requestCalls(request, "update.status").length).toBeGreaterThan(reads),
    );
    await flushMicrotasks();
    expectState({ updateRun: null, updateRunning: false, updateReconciliationPending: false });
    expect(requestCalls(request, "update.run")).toHaveLength(0);
  });

  it.each([
    { ending: "stops reconnecting", text: unknownOutcome, phase: "offline" },
    { ending: "needs a page refresh", text: unknownOutcome, phase: "reload-required" },
    { ending: "never returns", text: expect.stringContaining("openclaw gateway status --deep") },
  ] as const)(
    "ends the wait when the Gateway $ending and still finds a later result",
    async (testCase) => {
      vi.useFakeTimers();
      try {
        const found = finishedRun({ after: { version: "2.0.0" } });
        const { harness, overlays, expectState, admission, request } = admissionTest((sent) =>
          sent ? { lastRun: found } : {},
        );
        await flushMicrotasks();
        const operation = settleAtCleanup(overlays.runUpdate());
        await flushMicrotasks();
        await vi.dynamicImportSettled();
        harness.update({ phase: "reconnecting" });
        admission.reject(new Error("socket closed"));
        await operation;
        vi.advanceTimersByTime(4 * 60_000);
        expectState({ updateReconciliationPending: true, updateStatusBanner: null });
        if (testCase.phase) {
          harness.update({ phase: testCase.phase });
        } else {
          vi.advanceTimersByTime(60_000);
        }
        expectState({
          updateReconciliationPending: false,
          updateStatusBanner: { tone: "danger", text: testCase.text },
        });
        harness.update({ phase: "connected" });
        await flushMicrotasks();
        expectState({ updateRun: found, updateStatusBanner: null });
        expect(requestCalls(request, "update.run")).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { running: "2.0.0", tone: "info", text: "OpenClaw is now running 2.0.0." },
    { running: "1.0.0", tone: "danger", text: notApplied },
    { running: "1.5.0", tone: "danger", text: unknownOutcome },
    { running: "1.0.0", buildId: "other", tone: "danger", text: unknownOutcome },
    { running: undefined, tone: "danger", text: unknownOutcome },
  ])(
    "judges an update without a record by the running version ($running, $buildId)",
    async ({ running, buildId = "build", tone, text }) => {
      const hello = (version: string | undefined, build: string) =>
        ({
          ...updateHello(),
          ...(version ? { server: { version, buildId: build, connId: "connection" } } : {}),
          snapshot: {
            updateAvailable: {
              currentVersion: "1.0.0",
              latestVersion: "2.0.0",
              channel: "stable",
            },
          },
        }) as ApplicationGatewaySnapshot["hello"];
      const { harness, overlays, expectState, admission, request } = admissionTest(() => ({}));
      harness.update({ hello: hello("1.0.0", "build") });
      await flushMicrotasks();
      const operation = settleAtCleanup(overlays.runUpdate());
      await flushMicrotasks();
      await vi.dynamicImportSettled();
      harness.update({ phase: "reconnecting" });
      admission.reject(new Error("socket closed"));
      await operation;
      harness.update({ phase: "connected", hello: hello(running, buildId) });
      await flushMicrotasks();
      expectState({
        updateRunning: false,
        updateReconciliationPending: false,
        updateStatusBanner: { tone, text },
      });
      void settleAtCleanup(overlays.runUpdate());
      await flushMicrotasks();
      expect(requestCalls(request, "update.run")).toHaveLength(2);
    },
  );

  it("still updates and reports an unknown result when the result check cannot be loaded", async () => {
    // mock-isolation: the file fails to load, so there is no real export to keep.
    vi.doMock("./update-missing-run.runtime.ts", () => {
      throw new Error("chunk unavailable");
    });
    try {
      const { harness, overlays, expectState, admission, request } = admissionTest(() => ({}));
      await flushMicrotasks();
      const operation = settleAtCleanup(overlays.runUpdate());
      await waitForFast(() => expect(requestCalls(request, "update.run")).toHaveLength(1));
      harness.update({ phase: "reconnecting" });
      admission.reject(new Error("socket closed"));
      await operation;
      harness.update({ phase: "connected" });
      await waitForFast(() =>
        expectState({
          updateReconciliationPending: false,
          updateStatusBanner: { tone: "danger", text: unknownOutcome },
        }),
      );
    } finally {
      vi.doUnmock("./update-missing-run.runtime.ts");
    }
  });

  it("ends the wait when a run announced before the reply has no record after reconnecting", async () => {
    const firstRead = pendingReply({});
    let reads = 0;
    const { harness, overlays, expectState, admission, request } = admissionTest(
      () => ({}),
      () => (reads++ === 0 ? firstRead.promise : { run: null }),
    );
    await flushMicrotasks();
    const operation = settleAtCleanup(overlays.runUpdate());
    await flushMicrotasks();
    await vi.dynamicImportSettled();
    harness.emitEvent("update.run.changed", updateRunFixture());
    await flushMicrotasks();
    expect(requestCalls(request, "update.runs.get")).toHaveLength(1);
    harness.update({ phase: "reconnecting" });
    admission.reject(new Error("socket closed"));
    firstRead.resolve({});
    await operation;
    harness.update({ phase: "connected" });
    await waitForFast(() =>
      expect(requestCalls(request, "update.runs.get").length).toBeGreaterThan(1),
    );
    await flushMicrotasks();
    expectState({
      updateRun: null,
      updateReconciliationPending: false,
      updateStatusBanner: { tone: "danger", text: notApplied },
    });
  });

  it("finds the finished run after the first status read following a reconnect fails", async () => {
    const found = finishedRun({ after: { version: "2.0.0" } });
    let failing = true;
    const { harness, overlays, expectState, admission, request } = admissionTest((sent) => {
      if (sent && failing) {
        throw new Error("Status unavailable");
      }
      return sent ? { lastRun: found } : {};
    });
    await flushMicrotasks();
    const operation = settleAtCleanup(overlays.runUpdate());
    await flushMicrotasks();
    await vi.dynamicImportSettled();
    harness.update({ phase: "reconnecting" });
    admission.reject(new Error("socket closed"));
    await operation;
    expectState({ updateReconciliationPending: true, updateStatusBanner: null });
    harness.update({ phase: "connected" });
    await flushMicrotasks();
    expectState({
      updateReconciliationPending: false,
      updateStatusBanner: { text: unknownOutcome },
      updateStatusCheckBanner: { text: expect.stringContaining("Status unavailable") },
    });
    failing = false;
    await overlays.refreshUpdateStatus();
    expectState({ updateRun: found, updateStatusBanner: null, updateStatusCheckBanner: null });
    expect(requestCalls(request, "update.run")).toHaveLength(1);
  });

  it.each([
    { baseline: "unknown", discovered: "old", timing: "connected", attach: false },
    { baseline: "unknown", discovered: "old", timing: "disconnect", attach: false },
    { baseline: "previous", discovered: "old", timing: "connected", attach: false },
    { baseline: "previous", discovered: "old", timing: "disconnect", attach: false },
    { baseline: "previous", discovered: "new", timing: "disconnect", attach: true },
    { baseline: "previous", discovered: "new", timing: "connected", attach: true },
    { baseline: "empty", discovered: "new", timing: "connected", attach: true },
    { baseline: "unknown", discovered: "active", timing: "connected", attach: true },
    { baseline: "empty", discovered: "active", timing: "reconnect", attach: true },
    { baseline: "empty", discovered: "finished", timing: "reconnect", attach: true },
  ] as const)(
    "reconciles lost admission using $baseline history and $discovered run identity ($timing)",
    async ({ baseline, discovered, timing, attach }) => {
      const previous = finishedRun();
      let found =
        discovered === "old"
          ? previous
          : discovered === "finished"
            ? finishedRun({ after: { version: "2.0.0" } })
            : updateRunFixture({
                ...(timing === "reconnect"
                  ? {}
                  : { runId: "00000000-0000-4000-8000-000000000002" }),
                ...(discovered === "active"
                  ? {}
                  : { status: "succeeded", phase: "finished", finishedAtMs: 4_000 }),
              });
      const { harness, overlays, expectState, admission, request, reconnect } = admissionTest(
        (requested) => {
          if (!requested) {
            if (baseline === "unknown") {
              throw new Error("Initial history unavailable");
            }
            return baseline === "previous" ? { lastRun: previous } : {};
          }
          return found.status === "running" ? { activeRun: found } : { lastRun: found };
        },
        () => (timing === "reconnect" ? {} : { run: found }),
      );
      const outcome =
        timing === "disconnect" ? notApplied : expect.stringContaining("Admission reply lost");
      await flushMicrotasks();
      const operation = settleAtCleanup(overlays.runUpdate());
      await flushMicrotasks();
      await vi.dynamicImportSettled();
      if (timing === "reconnect") {
        reconnect();
        await flushMicrotasks();
        expect(overlays.snapshot.updateRun).toEqual(found);
      } else if (timing === "disconnect") {
        harness.update({ phase: "reconnecting" });
        expectState({ updateReconciliationPending: true, updateStatusBanner: null });
      }
      admission.reject(
        new Error(timing === "reconnect" ? "old socket closed" : "Admission reply lost"),
      );
      if (timing === "disconnect") {
        harness.update({ phase: "connected" });
      }
      await operation;
      await flushMicrotasks();
      if (attach) {
        expect(overlays.snapshot.updateRun).toEqual(found);
        if (timing === "reconnect") {
          expect(overlays.snapshot.updateStatusBanner).toBeNull();
        } else if (discovered === "active") {
          found = {
            ...found,
            status: "succeeded",
            phase: "finished",
            finishedAtMs: 4_000,
            updatedAtMs: 4_000,
          };
          harness.emitEvent("update.run.changed", found);
          await flushMicrotasks();
          expect(overlays.snapshot.updateRun).toEqual(found);
        }
      } else {
        expectState({
          updateRun: null,
          updateStatusBanner: { tone: "danger", text: outcome },
          updateRunning: false,
          updateReconciliationPending: false,
        });
        reconnect();
        await flushMicrotasks();
        harness.emitEvent("update.run.changed", { ...previous, updatedAtMs: 4_000 });
        await flushMicrotasks();
        expectState({
          updateRun: null,
          updateStatusBanner: { text: notApplied },
        });
        await overlays.refreshUpdateStatus();
        expectState({
          updateRun: null,
          updateStatusBanner: { text: notApplied },
        });
      }
      expect(requestCalls(request, "update.run")).toHaveLength(1);
    },
  );
});
