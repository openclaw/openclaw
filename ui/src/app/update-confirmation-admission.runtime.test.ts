/* @vitest-environment jsdom */

import { within } from "@solidjs/testing-library";
import { createComponent } from "solid-js";
import { expect, it, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../packages/gateway-client/src/protocol-request.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { UpdatesPage } from "../pages/config/updates-page.tsx";
import { createUpdatesViewProps } from "../pages/config/updates.test-support.ts";
import { CustodianAlertCard } from "../pages/custodian/custodian-alert-card.tsx";
import { findButton } from "../test-helpers/dom-probe.ts";
import { getRenderedModalDialog } from "../test-helpers/modal-dialog.ts";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { createUpdateRunFixture } from "../test-helpers/update-run.ts";
import type { ApplicationContext } from "./context.ts";
import { client, flushMicrotasks, type RequestFn } from "./overlays-access.test-support.ts";
import { createApplicationOverlays } from "./overlays.ts";
import { confirmAndStartUpdateRuntime } from "./update-confirmation.runtime.tsx";
import { installUpdateDialogHooks, UPDATE_AVAILABLE } from "./update-confirmation.test-support.ts";
import { createUpdateProgressWatcher } from "./update-confirmation.ts";
import { createUpdateRunReceipts } from "./update-run-receipts.ts";
import { updateRunHarness } from "./update-run.test-support.ts";

installUpdateDialogHooks();

it("shows a simple starting state until the progress report arrives", async () => {
  const drain = createDeferred();
  const accepted = createDeferred<{ runId: string }>();
  const progress = createDeferred<{ run: ReturnType<typeof createUpdateRunFixture> }>();
  const run = createUpdateRunFixture({ phase: "staging" });
  const request = vi.fn<RequestFn>(async (method) =>
    method === "update.run"
      ? accepted.promise
      : method === "update.runs.get"
        ? progress.promise
        : {},
  );
  const harness = updateRunHarness(request);
  const overlays = createApplicationOverlays(harness.gateway, {
    drainConfigWrites: () => drain.promise,
  });
  let operation: Promise<void> | undefined;
  const settled = confirmAndStartUpdateRuntime({
    isCurrentTarget: overlays.captureUpdateTarget(),
    startGatewayUpdate: (token) => {
      operation = overlays.runUpdate(token);
    },
    watchUpdateProgress: createUpdateProgressWatcher({ gateway: harness.gateway, overlays }),
    updateAvailable: UPDATE_AVAILABLE,
    updateSchedule: null,
    viaNativeApp: false,
  });
  try {
    const { modal } = await getRenderedModalDialog(document.body);
    findButton("Update and restart").click();
    await flushMicrotasks();
    flush();
    const starting = "Starting update…";
    expect.soft(modal.textContent).toContain(starting);
    expect(request.mock.calls.some(([method]) => method === "update.run")).toBe(false);
    drain.resolve();
    await waitForSolid(() =>
      expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1),
    );
    expect.soft(modal.textContent).toContain(starting);
    accepted.resolve({ runId: run.runId });
    await waitForSolid(() =>
      expect(request.mock.calls.some(([method]) => method === "update.runs.get")).toBe(true),
    );
    expect.soft(modal.textContent).toContain(starting);
    progress.resolve({ run });
    await operation;
    await waitForSolid(() =>
      expect(modal.querySelector("openclaw-update-run-view")).not.toBeNull(),
    );
    expect(modal.textContent).not.toContain(starting);
    expect(modal.querySelector(".update-run-view")?.getAttribute("data-run-id")).toBe(run.runId);
    findButton("Close").click();
    await settled;
  } finally {
    drain.resolve();
    accepted.resolve({ runId: run.runId });
    progress.resolve({ run });
    await operation;
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    await settled;
    overlays.dispose();
  }
});

function mountUpdateSettings(
  request: RequestFn,
  hooks?: Parameters<typeof createApplicationOverlays>[1],
) {
  const { gateway, update } = updateRunHarness(request);
  update({
    hello: {
      ...gateway.snapshot.hello!,
      features: { methods: ["update.run", "update.status"] },
    },
  });
  const overlays = createApplicationOverlays(gateway, hooks);
  const runUpdate = vi.spyOn(overlays, "runUpdate");
  const context = {
    gateway,
    overlays,
    config: { current: { serverVersion: "1.0.0" }, subscribe: () => () => undefined },
    nativeDeviceSettings: null,
  } as unknown as ApplicationContext;
  const settings = mountSolid(() =>
    createComponent(UpdatesPage, {
      ...createUpdatesViewProps(),
      context,
      onCheckStatus: () => overlays.refreshUpdateStatus("recovery"),
    }),
  );
  return { context, overlays, runUpdate, settings, updateGateway: update };
}

it.each(["close before acceptance", "wait for the accepted run"] as const)(
  "keeps another operator’s failed row in Settings, not the initiating dialog: %s",
  async (outcome) => {
    const accepted = createDeferred<{ runId: string }>();
    const other = createUpdateRunFixture({
      runId: "d4d010bb-f014-4fbc-8d14-7fdc4cfa575f",
      phase: "finished",
      status: "failed",
      reason: "Other operator install failed",
      finishedAtMs: 2,
    });
    const own = createUpdateRunFixture({ createdAtMs: 3, updatedAtMs: 4 });
    let lastRun: typeof other | null = null;
    const request = vi.fn<RequestFn>(async (method, params, options) => {
      if (method === "update.run") {
        options?.onSent?.("initiating-request");
        return accepted.promise;
      }
      if (method === "update.runs.get") {
        return { run: (params as { runId: string }).runId === own.runId ? own : lastRun };
      }
      return method === "update.status" ? { updateAvailable: UPDATE_AVAILABLE, lastRun } : {};
    });
    const { overlays, runUpdate, settings } = mountUpdateSettings(request);
    try {
      await overlays.refreshUpdateStatus();
      flush();
      settings.getByRole("button", { name: "Update Gateway…" }).click();
      const { modal } = await getRenderedModalDialog(document.body);
      findButton("Update and restart").click();
      await waitForSolid(() =>
        expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1),
      );
      lastRun = other;
      await overlays.refreshUpdateStatus();
      await waitForSolid(() => {
        const row = settings.container.querySelector(".update-run-view");
        expect(row?.getAttribute("data-run-id")).toBe(other.runId);
        expect(row?.getAttribute("data-run-status")).toBe("failed");
      });
      expect.soft(modal.textContent).toContain("Starting update…");
      expect
        .soft(
          modal.querySelector(".update-run-view")?.getAttribute("data-run-id") ?? null,
          `Pending update.run: initiating dialog must not display foreign run ${other.runId}`,
        )
        .toBeNull();
      if (outcome === "wait for the accepted run") {
        accepted.resolve({ runId: own.runId });
        await waitForSolid(() =>
          expect(modal.querySelector(".update-run-view")?.getAttribute("data-run-id")).toBe(
            own.runId,
          ),
        );
      } else {
        expect(overlays.snapshot.updateRunAcknowledged).toBe(false);
      }
      findButton("Close").click();
      expect(modal.isConnected).toBe(false);
      if (outcome === "close before acceptance") {
        expect(overlays.snapshot.updateRun?.runId).toBe(other.runId);
        expect
          .soft(
            overlays.snapshot.updateRunAcknowledged,
            `Close before acceptance: initiating dialog must not acknowledge foreign run ${other.runId}`,
          )
          .toBe(false);
        accepted.resolve({ runId: own.runId });
      }
      await runUpdate.mock.results[0]!.value;
      await vi.dynamicImportSettled();
      flush();
      expect(overlays.snapshot.updateRun?.runId).toBe(own.runId);
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1);
    } finally {
      accepted.resolve({ runId: own.runId });
      await runUpdate.mock.results[0]?.value;
      document.body
        .querySelector("openclaw-modal-dialog")
        ?.dispatchEvent(new Event("modal-cancel"));
      settings.unmount();
      overlays.dispose();
    }
  },
);

it("keeps a newer Settings row received before acceptance and acknowledges only the modal’s run", async () => {
  const own = createUpdateRunFixture({ status: "succeeded", phase: "finished", finishedAtMs: 2 });
  const other = createUpdateRunFixture({
    runId: "d07617ca-c2e4-401f-9aa9-f45119ed5979",
    trigger: "cli",
    status: "failed",
    phase: "finished",
    createdAtMs: 3,
    updatedAtMs: 4,
    finishedAtMs: 4,
    reason: "Other operator install failed",
  });
  const accepted = createDeferred<{ runId: string }>();
  const completion = createDeferred<{ lastRun: typeof other }>();
  const targeted = createDeferred<{ run: typeof own }>();
  let lastRun: typeof other | null = null;
  let holdCompletion = false;
  const request = vi.fn<RequestFn>(async (method, params, options) => {
    if (method === "update.run") {
      options?.onSent?.("initiating-request");
      return accepted.promise;
    }
    if (method === "update.runs.get" && (params as { runId: string }).runId === own.runId) {
      return targeted.promise;
    }
    if (method === "update.status") {
      return holdCompletion ? completion.promise : { updateAvailable: UPDATE_AVAILABLE, lastRun };
    }
    return {};
  });
  const { context, overlays, runUpdate, settings } = mountUpdateSettings(request);
  const renderedId = (root: ParentNode) =>
    root.querySelector(".update-run-view")?.getAttribute("data-run-id") ?? null;
  try {
    await overlays.refreshUpdateStatus("background");
    flush();
    settings.getByRole("button", { name: "Update Gateway…" }).click();
    const { modal } = await getRenderedModalDialog(document.body);
    findButton("Update and restart").click();
    await waitForSolid(() =>
      expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1),
    );
    lastRun = other;
    await overlays.refreshUpdateStatus("background");
    await waitForSolid(() => {
      const row = settings.container.querySelector(".update-run-view");
      expect(row?.getAttribute("data-run-id")).toBe(other.runId);
      expect(row?.getAttribute("data-run-status")).toBe("failed");
    });
    expect(modal.textContent).toContain("Starting update…");
    expect(renderedId(modal)).toBeNull();

    holdCompletion = true;
    accepted.resolve({ runId: own.runId });
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("update.runs.get", { runId: own.runId }),
    );
    targeted.resolve({ run: own });
    await runUpdate.mock.results[0]!.value;
    await waitForSolid(() => {
      expect(renderedId(modal), "The initiating dialog must show its accepted run").toBe(own.runId);
      expect(renderedId(settings.container), "Settings must retain the newer failed run").toBe(
        other.runId,
      );
    });
    findButton("Close").click();
    expect(modal.isConnected).toBe(false);
    expect(overlays.snapshot.updateRunAcknowledged).toBe(false);
    const receipts = createUpdateRunReceipts();
    const scope = context.gateway.connection.gatewayUrl;
    expect(receipts.acknowledged(scope, null, own.runId)).toBe(true);
    expect(receipts.acknowledged(scope, null, other.runId)).toBe(false);
    overlays.acknowledgeUpdateRun(other.runId);
    expect(overlays.snapshot.updateRunAcknowledged).toBe(true);
    expect(receipts.acknowledged(scope, null, other.runId)).toBe(true);
    expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1);
  } finally {
    accepted.resolve({ runId: own.runId });
    completion.resolve({ lastRun: other });
    targeted.resolve({ run: own });
    await runUpdate.mock.results[0]?.value;
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    settings.unmount();
    overlays.dispose();
  }
});

it.each([
  {
    name: "Check status re-reads the accepted run without replacing newer shared history",
    retry: true,
  },
  {
    name: "Settings advances past older delayed history when the accepted run finishes",
    retry: false,
  },
])("$name", async ({ retry }) => {
  const own = createUpdateRunFixture({
    createdAtMs: 10,
    updatedAtMs: 20,
    finishedAtMs: 20,
    status: "succeeded",
    phase: "finished",
  });
  const other = createUpdateRunFixture({
    runId: "4937e2ba-9021-4565-ae25-7ca3d8a87ae9",
    createdAtMs: retry ? 30 : 1,
    updatedAtMs: retry ? 31 : 2,
    finishedAtMs: retry ? 31 : 2,
    status: "failed",
    phase: "finished",
    trigger: "cli",
  });
  const delayed = createDeferred();
  const completion = createDeferred();
  const targeted = createDeferred<{ run: typeof own }>();
  const readOwn = vi.fn(async () => ({ run: own })).mockImplementationOnce(() => targeted.promise);
  let latest: typeof own | null = null;
  let nextStatusGate: Promise<void> | undefined;
  const request = vi.fn<RequestFn>(async (method, params, options) => {
    if (method === "update.status") {
      const lastRun = latest;
      const gate = nextStatusGate;
      nextStatusGate = undefined;
      await gate;
      return { updateAvailable: UPDATE_AVAILABLE, lastRun };
    }
    if (method === "update.run") {
      options?.onSent?.("initiating-request");
      return { runId: own.runId };
    }
    if (method === "update.runs.get") {
      const id = (params as { runId: string }).runId;
      return id === own.runId ? readOwn() : { run: id === other.runId ? other : null };
    }
    return {};
  });
  const { settings, overlays, runUpdate } = mountUpdateSettings(request);
  const rowId = (root: ParentNode) =>
    root.querySelector(".update-run-view")?.getAttribute("data-run-id");
  try {
    await overlays.refreshUpdateStatus("background");
    flush();
    settings.getByRole("button", { name: "Update Gateway…" }).click();
    const { modal } = await getRenderedModalDialog(document.body);
    latest = other;
    nextStatusGate = delayed.promise;
    const shared = overlays.refreshUpdateStatus("background");
    within(modal).getByRole("button", { name: "Update and restart" }).click();
    await waitForSolid(() => expect(readOwn).toHaveBeenCalledOnce());
    delayed.resolve();
    await shared;
    await waitForSolid(() => expect(rowId(settings.container)).toBe(other.runId));
    expect(rowId(modal)).toBeUndefined();

    const readError = "Accepted run progress temporarily unavailable";
    if (retry) {
      targeted.reject(new Error(readError));
      await runUpdate.mock.results[0]!.value;
      await waitForSolid(() => expect(modal.textContent).toContain(readError));
      expect(overlays.snapshot.updateReconciliationPending).toBe(true);
      expect(within(modal).queryByRole("button", { name: "Retry update" })).toBeNull();
      expect(within(modal).queryByRole("button", { name: "Update and restart" })).toBeNull();
      expect(readOwn).toHaveBeenCalledOnce();
      const refreshStatus = vi.spyOn(overlays, "refreshUpdateStatus");
      within(modal).getByRole("button", { name: "Check status" }).click();
      expect(refreshStatus.mock.calls).toEqual([["recovery"]]);
      await waitForSolid(() => expect(readOwn.mock.calls.length).toBeGreaterThan(1));
    } else {
      latest = own;
      nextStatusGate = completion.promise;
      targeted.resolve({ run: own });
      await runUpdate.mock.results[0]!.value;
    }
    await waitForSolid(() => {
      expect(rowId(modal)).toBe(own.runId);
      expect(modal.querySelector(".update-run-view")?.getAttribute("data-run-status")).toBe(
        "succeeded",
      );
      expect(rowId(settings.container)).toBe(retry ? other.runId : own.runId);
      expect(overlays.snapshot.updateReconciliationPending).toBe(false);
    });
    expect(modal.textContent).not.toContain(readError);
    expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1);
  } finally {
    delayed.resolve();
    completion.resolve();
    targeted.resolve({ run: own });
    await runUpdate.mock.results[0]?.value;
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    settings.unmount();
    overlays.dispose();
  }
});

it("reopens cached host guidance from Custodian without installing again or adopting shared history", async () => {
  const guidance = "Use the desktop app to install the update.";
  const history = createUpdateRunFixture({ status: "failed", phase: "finished", finishedAtMs: 2 });
  const request = vi.fn<RequestFn>(async (method, _params, options) => {
    if (method === "update.run") {
      options?.onSent?.("host-managed-request");
      const refusal = new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Host-managed installation",
        retryable: false,
        details: {
          reason: "host-owned-install",
          installOwner: {
            schemaVersion: 1,
            owner: "desktop-app",
            displayName: "Desktop",
            updateHint: guidance,
          },
        },
      });
      retainGatewayResponsePayload(refusal, undefined);
      throw refusal;
    }
    return method === "update.status"
      ? { updateAvailable: UPDATE_AVAILABLE, lastRun: history }
      : {};
  });
  const { context, settings, overlays } = mountUpdateSettings(request);
  const card = mountSolid(() =>
    createComponent(CustodianAlertCard, {
      context,
      alert: {
        id: "available-update",
        title: "Update available",
        facts: ["A newer version is available."],
        question: "How do I update?",
        action: { label: "Open update", target: { kind: "update" } },
      },
      onDismiss: vi.fn(),
    }),
  );
  try {
    await overlays.refreshUpdateStatus("background");
    await waitForSolid(() => expect(overlays.snapshot.updateRun?.runId).toBe(history.runId));
    expect(overlays.snapshot.updateRunAcknowledged).toBe(false);
    for (const entry of ["first", "reopened"]) {
      card.getByRole("button", { name: "Open update" }).click();
      const { modal } = await getRenderedModalDialog(document.body);
      const dialog = within(modal);
      dialog.queryByRole("button", { name: "Update and restart" })?.click();
      await waitForSolid(() => expect(modal.textContent, entry).toContain(guidance));
      expect(modal.querySelector(".update-run-view"), entry).toBeNull();
      dialog.getByText("Close", { selector: "button" }).click();
      expect(modal.isConnected).toBe(false);
      expect(overlays.snapshot.updateRun?.runId).toBe(history.runId);
      expect(overlays.snapshot.updateRunAcknowledged).toBe(false);
      expect(
        request.mock.calls.filter(([method]) => method === "update.run"),
        entry,
      ).toHaveLength(1);
    }
  } finally {
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    card.unmount();
    settings.unmount();
    overlays.dispose();
  }
});

it("does not adopt the first invocation’s accepted run when a second confirmation is a no-op", async () => {
  const first = createUpdateRunFixture();
  const request = vi.fn<RequestFn>(async (method) => {
    if (method === "update.run") {
      return { runId: first.runId };
    }
    return method === "update.runs.get" ? { run: first } : { updateAvailable: UPDATE_AVAILABLE };
  });
  const { overlays, runUpdate, settings } = mountUpdateSettings(request);
  try {
    await overlays.refreshUpdateStatus("background");
    flush();
    settings.getByRole("button", { name: "Update Gateway…" }).click();
    const { modal } = await getRenderedModalDialog(document.body);
    await overlays.runUpdate(Symbol("first invocation"));
    expect(overlays.snapshot.updateRun?.runId).toBe(first.runId);

    findButton("Update and restart").click();
    expect(runUpdate).toHaveBeenCalledTimes(2);
    await runUpdate.mock.results[1]!.value;
    await overlays.refreshUpdateStatus("background");
    flush();
    expect(modal.querySelector(".update-run-view")?.getAttribute("data-run-id")).not.toBe(
      first.runId,
    );
    expect(settings.container.querySelector(".update-run-view")?.getAttribute("data-run-id")).toBe(
      first.runId,
    );
    expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(1);
  } finally {
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    settings.unmount();
    overlays.dispose();
  }
});

it("does not report an unknown update outcome when the Gateway disconnects before send", async () => {
  const drain = createDeferred();
  const drainConfigWrites = vi.fn(() => drain.promise);
  const request = vi.fn<RequestFn>(async () => ({ updateAvailable: UPDATE_AVAILABLE }));
  const { overlays, runUpdate, settings, updateGateway } = mountUpdateSettings(request, {
    drainConfigWrites,
  });
  const unknown = "Couldn’t confirm the update outcome";
  try {
    await overlays.refreshUpdateStatus("background");
    flush();
    settings.getByRole("button", { name: "Update Gateway…" }).click();
    const { modal } = await getRenderedModalDialog(document.body);
    findButton("Update and restart").click();
    await waitForSolid(() => expect(drainConfigWrites).toHaveBeenCalledOnce());
    expect(modal.textContent).toContain("Starting update…");
    updateGateway({ phase: "reconnecting" });
    drain.resolve();
    await runUpdate.mock.results[0]!.value;
    flush();
    expect(modal.isConnected).toBe(true);
    expect(modal.textContent).toContain(
      "The update request was not sent. Check the Gateway status before trying again.",
    );
    expect(modal.textContent).not.toContain(unknown);
    updateGateway({ phase: "connected" });
    await overlays.refreshUpdateStatus("background");
    flush();
    expect(modal.textContent).not.toContain(unknown);
    expect(settings.container.textContent).not.toContain(unknown);
    expect(overlays.snapshot.updateRunning).toBe(false);
    expect(request.mock.calls.filter(([method]) => method === "update.run")).toHaveLength(0);
  } finally {
    drain.resolve();
    await runUpdate.mock.results[0]?.value;
    document.body.querySelector("openclaw-modal-dialog")?.dispatchEvent(new Event("modal-cancel"));
    settings.unmount();
    overlays.dispose();
  }
});

it.each([
  {
    name: "keeps host guidance through a delayed status read and retires it on reconnect",
    host: true,
  },
  { name: "keeps a refused click separate from another operator’s failed run", host: false },
  {
    name: "retires a refusal on same-endpoint client replacement without retiring shared history",
    host: false,
    replaceClient: true,
  },
])("$name", async ({ host, replaceClient }) => {
  const guidance = "Pull the replacement image and redeploy the container.";
  const refusalMessage = "Gateway update refused";
  const installOwner = {
    schemaVersion: 1,
    owner: "container-image",
    displayName: "Test container password=synthetic-owner-value",
    updateHint: `${guidance} token=synthetic-hint-value`,
  };
  const discovery = createDeferred();
  const previous = createUpdateRunFixture({
    status: "succeeded",
    phase: "finished",
    finishedAtMs: 3_000,
  });
  const other = createUpdateRunFixture({
    runId: "06f54aa9-f9e8-477c-b7cb-ba249417ab97",
    trigger: "cli",
    status: "failed",
    phase: "finished",
    createdAtMs: 4_000,
    updatedAtMs: 5_000,
    finishedAtMs: 5_000,
    reason: "Other operator install failed",
    verification: { serviceRunning: true, runningVersion: "0.9.0" },
  });
  const request = vi.fn<RequestFn>(async (method, params, options) => {
    if (method === "update.run") {
      options?.onSent?.("update-run-request");
      const refusal = new GatewayRequestError({
        code: "UNAVAILABLE",
        message: refusalMessage,
        retryable: false,
        ...(host ? { details: { reason: "host-owned-install", installOwner } } : {}),
      });
      retainGatewayResponsePayload(refusal, undefined);
      throw refusal;
    }
    if (method === "update.status") {
      if ((params as { refreshCheckout?: boolean }).refreshCheckout) {
        await discovery.promise;
        return { lastRun: other };
      }
      return { lastRun: previous };
    }
    if (method === "update.runs.get") {
      return { run: other };
    }
    return {};
  });
  const { gateway, update } = updateRunHarness(request);
  const overlays = createApplicationOverlays(gateway);
  const runRequests = () => request.mock.calls.filter(([method]) => method === "update.run");
  try {
    await waitForSolid(() => expect(overlays.snapshot.updateRun).toEqual(previous));
    const settled = confirmAndStartUpdateRuntime({
      updateAvailable: UPDATE_AVAILABLE,
      updateSchedule: null,
      viaNativeApp: false,
      isCurrentTarget: overlays.captureUpdateTarget(),
      startGatewayUpdate: (token) => void overlays.runUpdate(token),
      watchUpdateProgress: createUpdateProgressWatcher({ gateway, overlays }),
      onCheckStatus: () => overlays.refreshUpdateStatus("recovery"),
      onReviewUpdate: vi.fn(),
    });
    const { modal } = await getRenderedModalDialog(document.body);
    const refresh = overlays.refreshUpdateStatus();
    findButton("Update and restart").click();
    const expected = host ? guidance : refusalMessage;
    await waitForSolid(() => expect(modal.textContent).toContain(expected));
    discovery.resolve();
    await refresh;
    flush();
    expect(overlays.snapshot.updateRun).toEqual(other);
    expect(modal.textContent).toContain(expected);
    expect(modal.textContent).not.toContain(other.reason);
    expect(modal.querySelector("openclaw-update-run-view")).toBeNull();
    const actions = [...modal.querySelectorAll("button")].map((button) =>
      button.textContent?.trim(),
    );
    expect(actions).toContain("Close");
    expect(actions).not.toContain("Retry update");
    if (host) {
      expect(actions).not.toContain("Review update");
      expect(overlays.snapshot.updateInstallOwner).toEqual({
        displayName: "Test container password=[redacted]",
        updateHint: `${guidance} token=[redacted]`,
      });
      expect(modal.textContent).toContain(`${guidance} token=[redacted]`);
      expect(modal.textContent).not.toContain("synthetic-hint-value");
      await overlays.runUpdate();
      expect(runRequests()).toHaveLength(1);
      update({ phase: "reconnecting" });
      update({ phase: "connected" });
      await waitForSolid(() => expect(modal.isConnected).toBe(false));
    } else {
      expect(actions).toContain("Review update");
      if (replaceClient) {
        update({ sessionKey: "another-session" });
        expect(overlays.snapshot.updateAdmissionFailure?.text).toContain(refusalMessage);
        expect(modal.isConnected).toBe(true);
        update({ client: client(request) });
        await waitForSolid(() => expect(modal.isConnected).toBe(false));
        expect(overlays.snapshot.updateAdmissionFailure).toBeNull();
        expect(overlays.snapshot.updateStatusBanner?.text ?? "").not.toContain(refusalMessage);
        expect(overlays.snapshot.updateRun).toEqual(other);
      } else {
        findButton("Close").click();
      }
    }
    await settled;
    const next = overlays.runUpdate();
    expect(overlays.snapshot.updateAdmissionFailure ?? null).toBeNull();
    await next;
    expect(runRequests()).toHaveLength(2);
  } finally {
    discovery.resolve();
    overlays.dispose();
  }
});
