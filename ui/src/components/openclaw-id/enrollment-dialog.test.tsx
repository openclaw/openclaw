/* @vitest-environment jsdom */
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGatewayHarness } from "../../app/overlays-access.test-support.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import "../modal-dialog.tsx";
import { showEnrollmentDialog } from "./enrollment-dialog.tsx";

let finish: () => void;
beforeEach(() => {
  finish = startOpenClawIdFeatureLifetime();
});
afterEach(() => {
  finish();
  cleanupSolid();
  vi.restoreAllMocks();
});

const device = () => ({
  operationId: "private-operation",
  code: "ABCD-2345",
  expiresAtMs: Date.now() + 60_000,
  role: "owner",
});
function prepare(pending: ReturnType<typeof device> | null) {
  const request = createGatewayRequestMock(() => ({ pending }));
  const client = createTestGatewayClient(request);
  const { gateway, update } = createGatewayHarness(client);
  return { request, client, gateway, update, close: () => click("Close") };
}
function open(pending: ReturnType<typeof device> | null) {
  const { request, client, gateway, update } = prepare(pending);
  const result = showEnrollmentDialog({ gateway, client, revision: gateway.connectionRevision });
  return { request, gateway, update, result };
}
const shows = (text: string) =>
  waitForSolid(() => expect(document.body.textContent).toContain(text));
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
const checkbox = () => document.querySelector<HTMLInputElement>('input[type="checkbox"]');
function click(label: string) {
  expect(button(label)?.disabled).toBe(false);
  button(label)?.click();
  flush();
}

it("refreshes until proof arrives and approves only the exact request the owner confirmed", async () => {
  const { request, result } = open(null);
  await shows("No device is waiting");
  expect(request).toHaveBeenCalledWith("openclawId.enrollment.pending", {});
  expect(button("Approve device")).toBeUndefined();
  const first = device();
  request.mockResolvedValueOnce({ pending: first });
  click("Refresh");
  await shows(first.code);
  await shows("Owner access");
  await shows("Both devices show the same code.");
  expect(document.body.textContent).not.toContain(first.operationId);
  expect(button("Approve device")?.disabled).toBe(true);
  checkbox()?.click();
  flush();
  expect(button("Approve device")?.disabled).toBe(false);
  const next = { ...first, operationId: "next", code: "WXYZ-6789" };
  request.mockResolvedValueOnce({ pending: next });
  click("Refresh");
  await shows(next.code);
  expect(checkbox()?.checked).toBe(false);
  expect(button("Approve device")?.disabled).toBe(true);
  checkbox()?.click();
  flush();
  const approval = Promise.withResolvers<{ ok: boolean }>();
  request.mockReturnValueOnce(approval.promise);
  click("Approve device");
  expect(request).toHaveBeenLastCalledWith("openclawId.enrollment.approve", {
    operationId: next.operationId,
    code: next.code,
  });
  expect(button("Refresh")?.disabled).toBe(true);
  approval.resolve({ ok: true });
  await shows("Device approved");
  expect(document.body.textContent).not.toContain(next.code);
  expect(request).toHaveBeenCalledTimes(4);
  click("Close");
  await result;
});

it("never displays request errors or reuses consent after a failed approval", async () => {
  const pending = device();
  const { request } = open(pending);
  await shows(pending.code);
  checkbox()?.click();
  flush();
  request.mockResolvedValueOnce({ ok: false });
  click("Approve device");
  await shows("Couldn’t confirm approval");
  expect(document.body.textContent).not.toContain(pending.code);
  request.mockRejectedValueOnce(new Error("private-detail"));
  click("Refresh");
  await shows("Couldn’t check for a device");
  expect(document.body.textContent).not.toContain("private-detail");
  click("Refresh");
  await shows(pending.code);
  expect(button("Approve device")?.disabled).toBe(true);
});

it("waits for the new device when the owner approves first, then finishes on its own", async () => {
  const pending = device();
  const { request } = open(pending);
  await shows(pending.code);
  checkbox()?.click();
  flush();
  const approval = Promise.withResolvers<{ ok: boolean }>();
  request.mockReturnValueOnce(approval.promise);
  click("Approve device");
  await shows("Waiting for the new device to confirm the same code");
  expect(document.body.textContent).not.toContain("Couldn’t confirm approval");
  expect(button("Refresh")?.disabled).toBe(true);
  expect(button("Approve device")).toBeUndefined();
  approval.resolve({ ok: true });
  await shows("Device approved");
  expect(request).toHaveBeenCalledTimes(2);
});

it("asks the owner to approve again when their approval expires before the request", async () => {
  const pending = device();
  const { request } = open(pending);
  await shows(pending.code);
  checkbox()?.click();
  flush();
  request.mockRejectedValueOnce(
    Object.assign(new Error("private-detail"), { details: { code: "approval_expired" } }),
  );
  click("Approve device");
  await shows("Your approval expired");
  await shows(pending.code);
  expect(document.body.textContent).not.toContain("Couldn’t confirm approval");
  expect(button("Approve device")?.disabled).toBe(true);
  checkbox()?.click();
  flush();
  request.mockResolvedValueOnce({ ok: true });
  click("Approve device");
  await shows("Device approved");
  expect(document.body.textContent).not.toContain("Your approval expired");
});

it("does not ask to approve again when a different request replaced the expired one", async () => {
  const pending = device();
  const { request } = open(pending);
  await shows(pending.code);
  checkbox()?.click();
  flush();
  const next = { ...device(), operationId: "next", code: "WXYZ-6789" };
  request.mockRejectedValueOnce(
    Object.assign(new Error("private-detail"), { details: { code: "approval_expired" } }),
  );
  request.mockResolvedValueOnce({ pending: next });
  click("Approve device");
  await shows(next.code);
  expect(document.body.textContent).not.toContain("Your approval expired");
  expect(button("Approve device")?.disabled).toBe(true);
});

it("retires a request that expires while it is open", async () => {
  vi.useFakeTimers();
  try {
    const pending = device();
    open(pending);
    await vi.advanceTimersByTimeAsync(0);
    flush();
    expect(document.body.textContent).toContain(pending.code);
    await vi.advanceTimersByTimeAsync(60_000);
    flush();
    expect(document.body.textContent).toContain("request expired");
    expect(document.body.textContent).not.toContain(pending.code);
    expect(button("Approve device")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("asks to check the clock when a live request already looks expired here", async () => {
  const pending = { ...device(), expiresAtMs: Date.now() - 60_000 };
  const { request } = open(pending);
  await shows("Check that its date and time are right");
  expect(document.body.textContent).not.toContain(pending.code);
  expect(button("Approve device")).toBeUndefined();
  const live = device();
  request.mockResolvedValueOnce({ pending: live });
  click("Refresh");
  await shows(live.code);
});

it("never shows another request in place of the one that was chosen", async () => {
  const { request, client, gateway, close } = prepare({ ...device(), operationId: "other" });
  void showEnrollmentDialog({
    gateway,
    client,
    revision: gateway.connectionRevision,
    operationId: "private-operation",
  });
  await shows("That request has changed");
  expect(document.body.textContent).not.toContain("ABCD-2345");
  expect(button("Approve device")).toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
  close();
});

it("retires the dialog and ignores late proof on a replacement connection", async () => {
  const { request, gateway, update, result } = open(null);
  await shows("No device is waiting");
  const read = Promise.withResolvers<{ pending: ReturnType<typeof device> }>();
  request.mockReturnValueOnce(read.promise);
  click("Refresh");
  gateway.connectionRevision++;
  update({});
  await result;
  const pending = device();
  read.resolve({ pending });
  await read.promise;
  flush();
  expect(document.body.textContent).not.toContain(pending.code);
  expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
});

it("names the member account and never describes a member request as owner access", async () => {
  const pending = { ...device(), role: "member", accountId: "member-a" };
  const { request } = open(pending);
  await shows("Member access · member-a");
  expect(document.body.textContent).not.toContain("Owner access");
  expect(button("Approve device")?.disabled).toBe(true);
  checkbox()?.click();
  flush();
  request.mockResolvedValueOnce({ ok: true });
  click("Approve device");
  await shows("Device approved");
  expect(request).toHaveBeenLastCalledWith("openclawId.enrollment.approve", {
    operationId: pending.operationId,
    code: pending.code,
  });
});

it("denies the exact pending device without confirming a code match", async () => {
  const pending = device();
  const { request, result } = open(pending);
  await shows(pending.code);
  expect(checkbox()?.checked).toBe(false);
  request.mockResolvedValueOnce({ ok: true });
  click("Deny device");
  expect(request).toHaveBeenLastCalledWith("openclawId.enrollment.approve", {
    operationId: pending.operationId,
    code: pending.code,
    deny: true,
  });
  await shows("Device request denied.");
  expect(button("Approve device")).toBeUndefined();
  click("Close");
  await result;
});
