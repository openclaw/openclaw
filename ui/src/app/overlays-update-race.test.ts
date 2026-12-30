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
  "Couldn’t confirm the update outcome. Check the update status when connected, or ask whoever runs the Gateway to check it.";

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
  it.each([
    { baseline: "unknown", discovered: "old", timing: "connected", attach: false },
    { baseline: "unknown", discovered: "old", timing: "disconnect", attach: false },
    { baseline: "previous", discovered: "old", timing: "connected", attach: false },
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
        timing === "disconnect" ? unknownOutcome : expect.stringContaining("Admission reply lost");
      await flushMicrotasks();
      const operation = settleAtCleanup(overlays.runUpdate());
      await flushMicrotasks();
      if (timing === "reconnect") {
        reconnect();
        await flushMicrotasks();
        expect(overlays.snapshot.updateRun).toEqual(found);
      } else if (timing === "disconnect") {
        harness.update({ phase: "reconnecting" });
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
        });
        reconnect();
        await flushMicrotasks();
        harness.emitEvent("update.run.changed", { ...previous, updatedAtMs: 4_000 });
        await flushMicrotasks();
        expectState({
          updateRun: null,
          updateStatusBanner: { text: outcome },
        });
        await overlays.refreshUpdateStatus();
        expectState({
          updateRun: null,
          updateStatusBanner: { text: outcome },
        });
      }
      expect(requestCalls(request, "update.run")).toHaveLength(1);
    },
  );
});
