/* @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import * as confirmDialog from "../../components/confirm-dialog.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { createActiveSessionPlacement } from "../../test-helpers/session-placement.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createContext,
  createGateway,
  createManagedSessions,
  createRenderedPage,
  openRowMenu,
  sessionRow,
} from "./sessions-page.test-support.ts";

useMockCleanup({ clearBody: true });

describe("sessions page cloud stop", () => {
  it.each(["active", "provisioning"] as const)(
    "stops a %s cloud worker while adopting roster updates",
    async (state) => {
      const stopped = createDeferred<{ ok: true }>();
      const request = vi.fn(() => stopped.promise);
      const managed = createManagedSessions();
      const context = createContext(
        createGateway({ request } as unknown as GatewayBrowserClient).gateway,
        managed.sessions,
      );
      const placement = createActiveSessionPlacement({ environmentId: "environment-1" });
      const target = sessionRow("cloud", {
        displayName: "Cloud task",
        hasActiveRun: state === "provisioning",
        placement: state === "active" ? placement : { ...placement, state },
      });
      const page = await createRenderedPage(context, sessionsResult([target], 1));
      expect((await openRowMenu(page, target)).textContent).toContain(
        state === "active" ? "Stop cloud device…" : "Stop session on device…",
      );
      const [query] = managed.subscribeList.mock.calls[0]!;
      managed.refreshList.mockClear();
      const showConfirmDialog = vi
        .spyOn(confirmDialog, "showConfirmDialog")
        .mockResolvedValue(true);
      const stopping = page.stopCloudWorker(target);
      await waitForFast(() => expect(request).toHaveBeenCalledOnce());
      expect(showConfirmDialog).toHaveBeenCalledWith(
        expect.objectContaining({
          title:
            state === "active" ? "Stop this cloud device?" : "Stop “Cloud task” on its device?",
          message:
            state === "active"
              ? "The session stops working on it and the cloud device is released. Your conversation and accepted changes stay."
              : "This session stops working on its device after saving workspace changes. Your conversation and saved changes stay.",
          details: "Session: Cloud task",
          confirmLabel: "Stop",
        }),
      );
      managed.publish(query, {
        result: sessionsResult([{ ...target, label: "Updated while stopping" }], 2),
        agentId: "main",
        loading: false,
        error: null,
      });
      expect(page.result?.sessions[0]?.label).toBe("Updated while stopping");
      stopped.resolve({ ok: true });
      await stopping;
      expect(showConfirmDialog).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith(
        "sessions.reclaim",
        { key: target.key, agentId: "main" },
        { timeoutMs: null },
      );
      expect(managed.refreshList).toHaveBeenCalledWith({ ...query, force: true });
      expect(page.result?.sessions[0]?.label).toBe("Updated while stopping");
    },
  );

  it.each([
    { change: "unchanged", sendsStop: true },
    { change: "moved to another device", sendsStop: false },
  ])(
    "stops a paired device only if it is still the confirmed one ($change)",
    async ({ change, sendsStop }) => {
      const request = vi.fn(async () => ({ ok: true }));
      const managed = createManagedSessions();
      const context = createContext(
        createGateway({ request } as unknown as GatewayBrowserClient).gateway,
        managed.sessions,
      );
      const placement = {
        ...createActiveSessionPlacement({ environmentId: "device-1" }),
        runner: { kind: "device", status: "available" },
      } as const;
      const target = sessionRow("device", { displayName: "Device task", placement });
      const page = await createRenderedPage(context, sessionsResult([target], 1));
      const [query] = managed.subscribeList.mock.calls[0]!;
      const confirmed = createDeferred<boolean>();
      vi.spyOn(confirmDialog, "showConfirmDialog").mockReturnValue(confirmed.promise);

      const stopping = page.stopCloudWorker(target);
      if (change !== "unchanged") {
        const moved = {
          ...target,
          placement: {
            ...placement,
            environmentId: "device-2",
            generation: placement.generation + 1,
          },
        };
        managed.publish(query, {
          result: sessionsResult([moved], 2),
          agentId: "main",
          loading: false,
          error: null,
        });
      }
      confirmed.resolve(true);
      await stopping;

      if (sendsStop) {
        expect(request).toHaveBeenCalledWith(
          "sessions.reclaim",
          {
            key: target.key,
            agentId: "main",
            discardUnsaved: { expectedGeneration: placement.generation },
          },
          { timeoutMs: null },
        );
      } else {
        expect(request).not.toHaveBeenCalledWith(
          "sessions.reclaim",
          expect.anything(),
          expect.anything(),
        );
        expect(page.error).toBe(
          "The connection changed, so OpenClaw didn’t send the stop request for “Device task”. Try again if the stop option is still available.",
        );
      }
    },
  );
});
