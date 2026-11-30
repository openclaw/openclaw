// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../packages/gateway-client/src/protocol-request.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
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
  updateSentinel,
  updateStatusRequest,
  methodRequest,
  requestCalls,
} from "./overlays-update.test-support.ts";

function admissionTest(
  status: (sent: boolean, checkout: boolean) => unknown,
  getRun: () => unknown = () => ({}),
) {
  const admission = pendingReply({});
  let sent = false;
  const request = vi.fn<RequestFn>(async (method, params, options) => {
    if (method === "update.run") {
      options?.onSent?.("update-run-request");
      sent = true;
      return admission.promise;
    }
    if (method === "update.status") {
      return status(sent, (params as { refreshCheckout?: boolean }).refreshCheckout === true);
    }
    return method === "update.runs.get" ? getRun() : {};
  });
  return { ...runTest(request), admission, request };
}

const finishedRun = (overrides: Parameters<typeof updateRunFixture>[0] = {}) =>
  updateRunFixture({ phase: "finished", status: "succeeded", finishedAtMs: 3_000, ...overrides });

afterEach(async () => {
  await disposeTestOverlays();
  vi.restoreAllMocks();
});

describe("update run response races", () => {
  it.each([
    { result: "missing", status: "running" },
    { result: "error", status: "running" },
    { result: "missing", status: "succeeded" },
    { result: "error", status: "succeeded" },
  ] as const)(
    "keeps the observed $status receipt when an older targeted read returns $result",
    async ({ result, status }) => {
      const run = status === "running" ? updateRunFixture() : finishedRun({ updatedAtMs: 3_000 });
      const targeted = pendingReply<{ run: null }>({ run: null });
      let observed = false;
      const request = vi.fn<RequestFn>(async (method) => {
        if (method === "update.run") {
          return { runId: run.runId };
        }
        if (method === "update.runs.get") {
          return targeted.promise;
        }
        return observed && method === "update.status"
          ? status === "running"
            ? { activeRun: run }
            : { lastRun: run }
          : {};
      });
      const { overlays } = runTest(request);
      const running = settleAtCleanup(overlays.runUpdate());
      await waitForFast(() => expect(requestCalls(request, "update.runs.get")).toHaveLength(1));
      observed = true;
      await overlays.refreshUpdateStatus("background");
      const check = settleAtCleanup(overlays.refreshUpdateStatus("recovery"));
      await waitForFast(() => expect(overlays.snapshot.updateStatusRefreshing).toBe(false));
      if (result === "missing") {
        targeted.resolve({ run: null });
      } else {
        targeted.reject(new Error("stale read error"));
      }
      await Promise.all([running, expect(check).resolves.toBe(true)]);
      expect(overlays.snapshot.updateRequestOutcome).toEqual({ runId: run.runId, run });
      expect(overlays.snapshot.updateRun).toEqual(run);
      expect(overlays.snapshot.updateStatusBanner).toBeNull();
      expect(overlays.snapshot.updateReconciliationPending).toBe(status === "running");
    },
  );

  it("checks the accepted ID again when its row is missing and Settings shows another run", async () => {
    const own = finishedRun();
    const other = finishedRun({ runId: "foreign", createdAtMs: own.createdAtMs + 1 });
    let found = false;
    const { overlays, admission, request } = admissionTest(
      () => ({ lastRun: other }),
      () => ({ run: found ? own : null }),
    );
    const token = Symbol("accepted update");
    const running = settleAtCleanup(overlays.runUpdate(token));
    await waitForFast(() => expect(requestCalls(request, "update.run")).toHaveLength(1));
    admission.resolve({ runId: own.runId });
    await running;
    expect(overlays.snapshot.updateRequestOutcome).toMatchObject({
      runId: own.runId,
      deliveryUnknown: "unchecked",
    });
    await overlays.runUpdate(Symbol("competing update"));
    expect(requestCalls(request, "update.run")).toHaveLength(1);
    found = true;
    await expect(overlays.refreshUpdateStatus()).resolves.toBe(true);
    expect(overlays.snapshot.updateRequestOutcome).toEqual({ runId: own.runId, run: own });
    expect(overlays.snapshot.updateRun).toEqual(other);
    expect(overlays.snapshot.updateRequestToken).toBe(token);
    expect(requestCalls(request, "update.run")).toHaveLength(1);
  });

  it.each(["succeeded", "failed"] as const)(
    "exposes a fresh read error without replacing the retained %s run",
    async (status) => {
      const terminal = finishedRun({ status });
      const { overlays, harness, expectState } = runTest(async (method) => {
        if (method === "update.runs.get") {
          throw new Error("latest read failed");
        }
        return method === "update.status" ? { lastRun: terminal } : {};
      });
      await waitForFast(() => expect(overlays.snapshot.updateRun).toEqual(terminal));
      harness.emitEvent("update.run.changed", {
        runId: terminal.runId,
        updatedAtMs: terminal.updatedAtMs + 1,
      });
      await waitForFast(() =>
        expectState({
          updateRun: terminal,
          updateStatusBanner: {
            source: "read",
            text: expect.stringContaining("latest read failed"),
          },
        }),
      );
    },
  );

  it("keeps sentinel-only history separate from the new request and its refusal", async () => {
    const sentinel = updateSentinel("build-failed", 1_000);
    const { overlays, admission, expectState, request } = admissionTest(() => ({ sentinel }));
    await waitForFast(() =>
      expect(overlays.snapshot.recordedUpdateAttempt?.timestampMs).toBe(1_000),
    );
    const history = {
      updateRun: null,
      recordedUpdateAttempt: overlays.snapshot.recordedUpdateAttempt,
      updateStatusBanner: overlays.snapshot.updateStatusBanner,
    };
    const running = settleAtCleanup(overlays.runUpdate());
    expectState({ ...history, updateRequestOutcome: null, updateRunning: true });
    await waitForFast(() => expect(requestCalls(request, "update.run")).toHaveLength(1));
    const refused = new GatewayRequestError({ code: "UNAVAILABLE", message: "declined" });
    retainGatewayResponsePayload(refused, undefined);
    admission.reject(refused);
    await running;
    expectState({
      ...history,
      updateRequestOutcome: null,
      updateAdmissionFailure: { text: expect.stringContaining("declined") },
    });
  });

  it("requires a fresh manual check after send without a receipt", async () => {
    let canRead = true;
    const { overlays, admission, expectState, request, reconnect } = admissionTest(() => {
      if (!canRead) {
        throw new Error("read failed");
      }
      return {};
    });
    const token = Symbol("unconfirmed delivery");
    const running = settleAtCleanup(overlays.runUpdate(token));
    await waitForFast(() => expect(requestCalls(request, "update.run")).toHaveLength(1));
    admission.reject(new GatewayRequestError({ code: "UNAVAILABLE", message: "socket closed" }));
    await running;
    const unchecked = {
      updateRequestToken: token,
      updateRequestOutcome: { deliveryUnknown: "unchecked" },
    };
    expectState(unchecked);
    reconnect();
    await overlays.refreshUpdateStatus("background");
    await overlays.refreshUpdateStatus("completion");
    await overlays.refreshUpdateStatus();
    expectState(unchecked);
    canRead = false;
    await expect(overlays.refreshUpdateStatus("recovery")).resolves.toBe(false);
    await overlays.runUpdate(Symbol("retry before recovery"));
    expectState(unchecked);
    expect(requestCalls(request, "update.run")).toHaveLength(1);
    canRead = true;
    await expect(overlays.refreshUpdateStatus("recovery")).resolves.toBe(true);
    expectState({
      updateRequestToken: token,
      updateRequestOutcome: { deliveryUnknown: "checked" },
    });
    expect(requestCalls(request, "update.run")).toHaveLength(1);
    const next = Symbol("retry after recovery");
    await overlays.runUpdate(next);
    expect(overlays.snapshot.updateRequestToken).toBe(next);
    expect(requestCalls(request, "update.run")).toHaveLength(2);
  });

  it("does not require recovery for a local failure before send", async () => {
    const request = methodRequest("update.run", () => {
      throw new Error("not connected");
    });
    const { overlays } = runTest(request);
    await overlays.runUpdate();
    expect(overlays.snapshot.updateRequestOutcome).toEqual({
      banner: { tone: "danger", text: expect.stringContaining("not connected") },
    });
    await overlays.runUpdate();
    expect(requestCalls(request, "update.run")).toHaveLength(2);
  });

  it.each(["already pending", "retired connection"] as const)(
    "does not unlock a sent request from a manual check (%s)",
    async (timing) => {
      const checkout = pendingReply({});
      const { overlays, admission, request, reconnect } = admissionTest((_sent, manual) =>
        manual ? checkout.promise : {},
      );
      const running = settleAtCleanup(overlays.runUpdate());
      await waitForFast(() => expect(requestCalls(request, "update.run")).toHaveLength(1));
      const early =
        timing === "already pending" ? settleAtCleanup(overlays.refreshUpdateStatus()) : null;
      admission.reject(new Error("reply lost"));
      await running;
      const check = early ?? settleAtCleanup(overlays.refreshUpdateStatus("recovery"));
      if (early) {
        await expect(overlays.refreshUpdateStatus("recovery")).resolves.toBe(false);
      } else {
        reconnect();
      }
      checkout.resolve({});
      await expect(check).resolves.toBe(Boolean(early));
      expect(overlays.snapshot.updateRequestOutcome).toMatchObject({
        deliveryUnknown: "unchecked",
      });
      await overlays.runUpdate();
      expect(requestCalls(request, "update.run")).toHaveLength(1);
    },
  );

  it("retires privileged run facts when reconnect authenticates without administrator access", async () => {
    const run = finishedRun({ status: "failed", reason: "build-failed" });
    const request = updateStatusRequest(() => ({ lastRun: run }));
    const { harness, overlays, expectState } = runTest(request);
    await waitForFast(() => expect(overlays.snapshot.updateRun).toEqual(run));
    expect(overlays.snapshot.recordedUpdateAttempt?.reason).toBe("build-failed");
    harness.update({ phase: "reconnecting", hello: null });
    expect(overlays.snapshot.updateRun).toEqual(run);
    // A build-skew handshake publishes its new auth before connection admission.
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

  it.each(["admin scope", "update.run advertisement"])(
    "does not send an update after the config-write barrier loses its %s",
    async (lost) => {
      const drained = pendingReply(undefined);
      const request = vi.fn<RequestFn>(async () => ({}));
      const { harness, overlays } = runTest(request, {
        drainConfigWrites: () => drained.promise,
      });
      const running = settleAtCleanup(overlays.runUpdate());
      expect(overlays.snapshot.updateRunning).toBe(true);
      harness.update({
        hello:
          lost === "admin scope"
            ? updateHello(undefined, "operator.read")
            : {
                ...harness.gateway.snapshot.hello!,
                features: { methods: ["update.status"] },
              },
      });
      drained.resolve(undefined);
      await running;
      expect(requestCalls(request, "update.run")).toHaveLength(0);
      expect(overlays.snapshot.updateRunning).toBe(false);
    },
  );
  it.each([
    { baseline: "unknown", discovered: "old", timing: "connected", attach: false },
    { baseline: "unknown", discovered: "old", timing: "disconnect", attach: false },
    { baseline: "previous", discovered: "old", timing: "connected", attach: false },
    { baseline: "previous", discovered: "old", timing: "disconnect", attach: false },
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
        timing === "disconnect" ? "Couldn’t confirm the update outcome." : "Admission reply lost";
      await flushMicrotasks();
      if (baseline === "previous") {
        overlays.acknowledgeUpdateRun(previous.runId);
      }
      const operation = settleAtCleanup(overlays.runUpdate());
      await flushMicrotasks();
      if (baseline === "previous") {
        expectState({
          updateRun: previous,
          updateRunAcknowledged: true,
          updateRequestOutcome: null,
        });
      }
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
      expect(overlays.snapshot.updateRequestOutcome).toMatchObject({
        deliveryUnknown: "unchecked",
        banner: {
          text: expect.stringContaining(timing === "reconnect" ? "Couldn’t confirm" : outcome),
        },
      });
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
        const banner = { tone: "danger", text: expect.stringContaining(outcome) };
        const retained = {
          updateRun: baseline === "previous" ? previous : null,
          updateRunAcknowledged: baseline === "previous",
          updateStatusBanner: baseline === "previous" ? null : banner,
          updateRequestOutcome: { banner },
          updateRunning: false,
        };
        expectState(retained);
        reconnect();
        await flushMicrotasks();
        harness.emitEvent("update.run.changed", { ...previous, updatedAtMs: 4_000 });
        await flushMicrotasks();
        expectState(retained);
        await overlays.refreshUpdateStatus();
        expectState(retained);
      }
      expect(requestCalls(request, "update.run")).toHaveLength(1);
    },
  );
});
