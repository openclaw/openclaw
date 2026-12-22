/* @vitest-environment jsdom */

import { createComponent } from "solid-js";
import { expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import { client, type RequestFn } from "../../app/overlays-access.test-support.ts";
import { createApplicationOverlays } from "../../app/overlays.ts";
import { updateRunHarness } from "../../app/update-run.test-support.ts";
import { createModalDialogTestFixture } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { flush } from "../../test-helpers/solid-settle.ts";
import { createUpdateRunFixture } from "../../test-helpers/update-run.ts";
import { completeConfigContext } from "./config-page.test-support.ts";
import { UpdatesPage } from "./updates-page.tsx";
import { createUpdatesViewProps } from "./updates.test-support.ts";

function mountUpdates(request: RequestFn, version: string, overrides: { nowMs?: number } = {}) {
  const harness = updateRunHarness(request);
  harness.update({
    hello: {
      ...harness.gateway.snapshot.hello!,
      server: { version },
      features: { methods: ["update.run", "update.status"] },
    },
  });
  const overlays = createApplicationOverlays(harness.gateway);
  const context: ApplicationContext = {
    ...completeConfigContext({
      gateway: harness.gateway,
      config: { current: { serverVersion: "1.0.0" }, subscribe: () => () => undefined },
    } as unknown as ApplicationContext),
    overlays,
    nativeDeviceSettings: null,
  };
  const mounted = mountSolid(
    () =>
      createComponent(UpdatesPage, {
        ...createUpdatesViewProps({ configObject: {} }),
        context,
        ...overrides,
        onCheckStatus: () => overlays.refreshUpdateStatus(),
      }),
    { wrapper: createSolidApplicationContextProvider(context).wrapper },
  );
  return { harness, mounted, overlays };
}

it("uses the connected Gateway version to keep a previous failure read-only", async () => {
  const run = createUpdateRunFixture({
    phase: "finished",
    status: "failed",
    reason: "global-install-failed",
    verification: { serviceRunning: true, runningVersion: "1.0.0" },
    finishedAtMs: Date.now(),
  });
  const { mounted, overlays } = mountUpdates(
    async (method) => (method === "update.status" ? { lastRun: run } : {}),
    "2.0.0",
  );
  try {
    await overlays.refreshUpdateStatus();
    flush();
    expect(mounted.container.textContent).toContain("Last update run failed");
    expect(mounted.queryByRole("button", { name: "Retry update" })).toBeNull();
  } finally {
    mounted.unmount();
    overlays.dispose();
  }
});

it.each(["loading", "open"] as const)(
  "retires a Gateway update confirmation when its target changes while %s",
  async (stage) => {
    const dialog = createModalDialogTestFixture();
    const run = createUpdateRunFixture();
    const replies: Record<string, unknown> = {
      "update.run": { runId: run.runId },
      "update.runs.get": { run },
      "update.status": {
        updateAvailable: { channel: "stable", currentVersion: "1.0.0", latestVersion: "2.0.0" },
      },
    };
    const request = () =>
      dialog.mockRequest<Parameters<RequestFn>, unknown>(async (method) =>
        Object.hasOwn(replies, method) ? replies[method] : {},
      );
    const requestA = request();
    const requestB = request();
    const { harness, mounted, overlays } = mountUpdates(requestA, "1.0.0", { nowMs: undefined });
    const updateButton = () =>
      mounted.getByRole<HTMLButtonElement>("button", { name: "Update and restart" });
    const confirmButton = () =>
      document.body.querySelector<HTMLButtonElement>(
        "openclaw-modal-dialog openclaw-modal-actions .btn.danger",
      );
    const updateCalls = (calls: typeof requestA.mock.calls) =>
      calls.filter(([method]) => method === "update.run");
    try {
      await overlays.refreshUpdateStatus();
      flush();
      updateButton().click();
      if (stage === "open") {
        await dialog.waitFor(() => expect(confirmButton()).not.toBeNull());
        expect(updateButton().disabled).toBe(true);
      }
      harness.gateway.connection.gatewayUrl = "ws://other-gateway.test";
      harness.update({ client: client(requestB) });
      await vi.dynamicImportSettled();
      confirmButton()?.click();
      await vi.dynamicImportSettled();
      expect([requestA, requestB].map((rpc) => updateCalls(rpc.mock.calls))).toEqual([[], []]);
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();

      await overlays.refreshUpdateStatus();
      flush();
      updateButton().click();
      await dialog.waitFor(() => expect(confirmButton()).not.toBeNull());
      confirmButton()!.click();
      await dialog.waitFor(() => expect(updateCalls(requestB.mock.calls)).toHaveLength(1));
      expect(updateCalls(requestA.mock.calls)).toEqual([]);
    } finally {
      mounted.unmount();
      await dialog.cleanup();
      overlays.dispose();
    }
  },
);
