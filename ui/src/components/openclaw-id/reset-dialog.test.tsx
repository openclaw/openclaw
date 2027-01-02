/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ResetStatus } from "../../../../src/shared/openclaw-id-reset.ts";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import * as clipboard from "../../lib/clipboard.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import "../modal-dialog.tsx";
import { showResetDialog } from "./reset-dialog.tsx";

let finish: () => void;
beforeEach(() => {
  finish = startOpenClawIdFeatureLifetime();
});
afterEach(() => {
  finish();
  cleanupSolid();
  vi.restoreAllMocks();
});

const approval = {
  code: "2345ABCD",
  approveUrl: "https://id.example.test/reset",
  expiresAtMs: 1800000000000,
};
const impact = {
  hostname: "studio.example.test",
  members: null,
  ownerDevices: 3,
  memberDevices: 4,
  nodes: 0,
  openInvites: 1,
  pendingApprovals: 2,
  scheduledWork: null,
};
function open(initial: ResetStatus = { state: "idle" }, cancel = true) {
  let status = initial;
  let preview = impact;
  const actions: string[] = [];
  const request = vi.fn(async (method, params) => {
    if (method === "cron.listSuspended") {
      return {
        jobs: [{ id: "digest", name: "Morning digest", revision: "one", wasEnabled: false }],
      };
    }
    expect(method).toBe("openclawId.reset");
    actions.push(params.action);
    switch (params.action) {
      case "status":
        return status;
      case "preview":
        return { impact: { ...preview } };
      case "start":
        status = { state: "waiting_keys" };
        return { requestId: "request", ...approval };
      case "cancel":
        status = { state: cancel ? "cancelled" : "committing" };
        return { cancelled: cancel };
      default:
        throw new Error("Unexpected reset action");
    }
  });
  const client = createTestGatewayClient(request);
  const h = createGatewayHarness(client);
  const result = showResetDialog({
    gateway: h.gateway,
    client,
    revision: h.gateway.connectionRevision,
  });
  return {
    actions,
    result,
    request,
    h,
    change(next: ResetStatus, nextImpact = impact) {
      preview = nextImpact;
      status = next;
      h.emitEvent("openclawId.people.changed", {});
    },
  };
}
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
const shows = (text: string) =>
  waitForSolid(() => expect(document.body.textContent).toContain(text));
function click(label: string) {
  expect(button(label)?.disabled).toBe(false);
  button(label)?.click();
  flush();
}

it("requires consent, keeps unknown totals distinct from zero and copies the approval address and code", async () => {
  const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
  const dialog = open();
  await shows(impact.hostname);
  expect([...document.querySelectorAll("dd")].map((item) => item.textContent)).toEqual([
    "unknown",
    "0",
    "3",
    "4",
    "1",
    "2",
    "unknown",
    "unknown",
  ]);
  expect(button("Start reset")?.disabled).toBe(true);
  document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
  flush();
  click("Start reset");
  await shows(approval.code);
  expect(dialog.actions).toEqual(["status", "preview", "start"]);
  expect(document.querySelector("svg.qr-code")).not.toBeNull();
  expect(document.body.textContent).toContain("another device");
  click("Copy address");
  click("Copy code");
  expect(copy.mock.calls).toEqual([[approval.approveUrl], [approval.code]]);
  dialog.change({ state: "waiting_keys" });
  await waitForSolid(() => {
    expect(dialog.actions).toHaveLength(4);
    expect(button("Cancel reset")?.disabled).toBe(false);
  });
  await shows(approval.code);
  click("Cancel reset");
  await shows("reset was cancelled");
  expect(dialog.actions.at(-1)).toBe("cancel");
  expect(document.body.textContent).not.toContain(approval.code);
  click("Retry");
  await shows(impact.hostname);
  expect(button("Start reset")?.disabled).toBe(true);
});

it("keeps consent across unrelated updates but requires it again when impact changes", async () => {
  const dialog = open();
  await shows(impact.hostname);
  document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
  flush();
  expect(button("Start reset")?.disabled).toBe(false);
  dialog.change({ state: "idle" });
  await waitForSolid(() => {
    expect(dialog.actions).toHaveLength(4);
    expect(button("Start reset")?.disabled).toBe(false);
  });
  dialog.change({ state: "idle" }, { ...impact, ownerDevices: 7 });
  await waitForSolid(() => expect(document.querySelectorAll("dd")[2]?.textContent).toBe("7"));
  expect(button("Start reset")?.disabled).toBe(true);
});

it.each([
  ["cancelled", "reset was cancelled", "Retry"],
  ["published", "Set up a device again", "Review another reset"],
] as const)(
  "keeps an explicit review after %s only for the same reset",
  async (state, message, label) => {
    const previous = { state, operationId: "previous" };
    const dialog = open(previous);
    await shows(message);
    click(label);
    await shows(impact.hostname);
    document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
    flush();
    expect(button("Start reset")?.disabled).toBe(false);
    dialog.change(previous);
    await waitForSolid(() => {
      expect(dialog.actions.slice(3)).toEqual(["status", "preview"]);
      expect(button("Start reset")?.disabled).toBe(false);
    });
    dialog.h.emitEvent("openclawId.people.changed", { activityOnly: true });
    expect(dialog.actions).toHaveLength(5);
    dialog.change(previous, { ...impact, ownerDevices: 7 });
    await waitForSolid(() => expect(document.querySelectorAll("dd")[2]?.textContent).toBe("7"));
    expect(button("Start reset")?.disabled).toBe(true);
    dialog.change({ state, operationId: "another" });
    await shows(message);
    expect(button("Start reset")).toBeUndefined();
  },
);

it("resumes an active reset and follows owner approval through publication without exposing the old code", async () => {
  const dialog = open({ state: "waiting_keys", ...approval });
  await shows(approval.code);
  expect(dialog.actions).toEqual(["status"]);
  for (const [state, expected, cancellable] of [
    ["keys", "Preparing the reset", true],
    ["planned", "Approve the reset", true],
    ["approved", "Reset approved", true],
    ["committing", "Applying the reset", false],
    ["publication_pending", "Remote access stays closed", false],
    ["published", "Set up a device again", false],
  ] as const) {
    dialog.change({ state });
    await shows(expected);
    expect(Boolean(button("Cancel reset"))).toBe(cancellable);
    expect(button("Start reset")).toBeUndefined();
    expect(document.body.textContent).not.toContain(approval.code);
  }
  click("Close");
  await expect(dialog.result).resolves.toBe(true);
  dialog.change({ state: "idle" });
  expect(dialog.actions).toHaveLength(7);
});

it("dismisses the completed reset when unlink retires the installation", async () => {
  const dialog = open({ state: "published" });
  await shows("Set up a device again");
  dialog.change({ state: "idle" });
  await expect(dialog.result).resolves.toBe(true);
  expect(dialog.actions).toEqual(["status", "status"]);
});

it("shows the owner’s paused work only after publication on the first-device screen", async () => {
  const dialog = open({ state: "publication_pending" });
  dialog.h.setScopes(["operator.cron"]);
  await shows("Remote access stays closed");
  expect(dialog.request).not.toHaveBeenCalledWith("cron.listSuspended", {});
  dialog.change({ state: "published" });
  await shows("Morning digest");
  expect(document.body.textContent).toContain("Previously off");
  expect(button("Turn all back on")).toBeDefined();
  click("Close");
  await expect(dialog.result).resolves.toBe(true);
});

it.each([
  ["expired", "request expired"],
  ["failed", "reset failed"],
  ["cancelled", "reset was cancelled"],
] as const)("requires fresh impact confirmation after %s", async (state, message) => {
  const dialog = open({ state });
  await shows(message);
  click("Retry");
  await shows(impact.hostname);
  expect(dialog.actions).toEqual(["status", "status", "preview"]);
  expect(button("Start reset")?.disabled).toBe(true);
});

it.each([
  [
    1,
    "1 background command is still running. OpenClaw can’t tell who started it, so ending remote access didn’t stop it. How to check and stop it",
  ],
  [
    3,
    "3 background commands are still running. OpenClaw can’t tell who started them, so ending remote access didn’t stop them. How to check and stop them",
  ],
  [
    null,
    "Background commands may still be running. OpenClaw couldn’t check them. Restart the Gateway, then check them. How to check and stop them",
  ],
])("says that %s unknown commands are still running after the reset", async (count, text) => {
  open({ state: "published", unknownCommands: { count, endedAccess: "g1" } });
  const notice = await waitForSolid(() => {
    const element = document.querySelector(".id-reset .callout.warning");
    expect(element).not.toBeNull();
    return element!;
  });
  expect(notice.textContent).toBe(text);
  expect(notice.querySelector("a")!.href).toBe(
    "https://docs.openclaw.ai/cli/id#check-commands-that-are-still-running",
  );
});

it("reads the real outcome when cancellation lost the race to commit", async () => {
  const dialog = open({ state: "approved" }, false);
  await shows("Reset approved");
  click("Cancel reset");
  await shows("Applying the reset");
  expect(dialog.actions).toEqual(["status", "cancel", "status"]);
  expect(button("Cancel reset")).toBeUndefined();
});

it("reconciles a lost response instead of repeating the mutation", async () => {
  const dialog = open({ state: "approved" });
  await shows("Reset approved");
  dialog.request.mockRejectedValueOnce(new Error("Unavailable"));
  click("Cancel reset");
  await shows("Unavailable");
  click("Check status");
  await shows("Reset approved");
  expect(dialog.request.mock.calls.map((call) => call[1].action)).toEqual([
    "status",
    "cancel",
    "status",
  ]);
});

it("retires the approval code with the connection", async () => {
  const dialog = open({ state: "waiting_keys", ...approval });
  await shows(approval.code);
  dialog.h.update({ client: null, phase: "stopped" });
  await expect(dialog.result).resolves.toBe(false);
  expect(document.body.textContent).not.toContain(approval.code);
});
