/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../../src/gateway/control-ui-bootstrap-contract.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import type { OwnerApprovalRequest } from "../../lib/openclaw-id/owner-approval.ts";
import "../../lib/toast-host.tsx";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { showOwnerApprovalDialog } from "./owner-approval-dialog.tsx";
import { showOwnerDevicesDialog } from "./owner-devices-dialog.tsx";

// Dialogs open only while the enabled feature's lifetime runs.
let endFeature = () => {};
beforeEach(() => {
  endFeature = startOpenClawIdFeatureLifetime();
});
afterEach(() => endFeature());

const fixture = vi.hoisted(() => ({
  code: undefined as string | undefined,
  expired: false,
  mailboxError: null as string | null,
  uncertain: false,
  tools: undefined as OwnerApprovalRequest["tools"],
  member: undefined as OwnerApprovalRequest["member"],
  listeners: new Set<() => void>(),
  decide: vi.fn(),
}));
// mock-isolation: the approval lifetime is driven by the test instead of a live Gateway mailbox.
vi.mock("../../lib/openclaw-id/owner-approval-lifetime.ts", () => ({
  ownerApprovalFor: () => ({
    read: () => ({
      ready: true,
      error: fixture.mailboxError,
      requests: [
        {
          id: "request",
          label: "Firefox on Linux",
          tools: fixture.tools,
          member: fixture.member,
          code: fixture.code,
          busy: fixture.uncertain,
          expired: fixture.expired,
          error: fixture.uncertain
            ? "Request timed out. Check Signed-in devices before starting a new request."
            : fixture.expired
              ? "This device request expired or was cancelled."
              : undefined,
          uncertain: fixture.uncertain,
          memberDevice:
            fixture.uncertain && fixture.member
              ? { accountId: "member+example", peerKey: "iroh:example" }
              : undefined,
        },
      ],
    }),
    subscribe: (listener: () => void) => {
      fixture.listeners.add(listener);
      return () => fixture.listeners.delete(listener);
    },
    decide: fixture.decide,
  }),
}));
afterEach(async () => {
  cleanupSolid();
  document.documentElement.removeAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE);
  window.history.replaceState(null, "", "/");
  document.body.innerHTML = "";
  fixture.listeners.clear();
  fixture.code = undefined;
  fixture.expired = false;
  fixture.mailboxError = null;
  fixture.uncertain = false;
  fixture.tools = undefined;
  fixture.member = undefined;
  fixture.decide.mockReset();
});

describe("local owner matching-number dialog", () => {
  it("lists overlapping capabilities and commands once without hiding distinct commands", async () => {
    fixture.tools = {
      caps: ["canvas", "screen", "camera", "computer", "location", "browser", "system"],
      commands: ["canvas", "canvas.present", "canvas.hide", "canvas.navigate", "system.run"],
    };
    const done = showOwnerApprovalDialog({
      client: {} as GatewayBrowserClient,
      onDevices: vi.fn(),
    });
    await vi.waitFor(() => {
      const sentence = [...document.querySelectorAll("p")].find((paragraph) =>
        paragraph.textContent?.includes("will also be able to run tools"),
      );
      expect(sentence?.textContent).toBe(
        "Firefox on Linux will also be able to run tools for your claw: canvas, screen, camera, computer, location, browser, system, canvas.present, canvas.hide, canvas.navigate, system.run. Its own permissions still apply.",
      );
    });
    document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    await done;
  });
  it("updates without refresh and defaults to no expiry before explicit approval", async () => {
    const done = showOwnerApprovalDialog({
      client: {} as GatewayBrowserClient,
      onDevices: vi.fn(),
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Firefox on Linux"));
    const approve = () =>
      [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("The numbers match"),
      )!;
    expect(approve().disabled).toBe(true);
    expect(document.body.textContent).not.toContain("verified");
    fixture.code = "004210";
    fixture.listeners.forEach((listener) => listener());
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("004 210");
      expect(approve().disabled).toBe(false);
    });
    expect(document.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("");
    approve().click();
    expect(fixture.decide).toHaveBeenCalledWith("request", true, null, "");
    [...document.querySelectorAll("button")]
      .find((button) => button.getAttribute("aria-label") === "Close")!
      .click();
    await done;
  });
  it("shows an unconfirmed approval once as a toast and keeps the recovery action", async () => {
    const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
    fixture.code = "004210";
    fixture.decide.mockImplementationOnce(async () => {
      fixture.uncertain = true;
      fixture.listeners.forEach((listener) => listener());
      return { error: new Error("Request timed out"), uncertain: true };
    });
    const done = showOwnerApprovalDialog({
      client: {} as GatewayBrowserClient,
      onDevices: vi.fn(),
    });
    const approve = () =>
      [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("The numbers match"),
      );
    await vi.waitFor(() => expect(approve()?.disabled).toBe(false));
    approve()!.click();
    await vi.waitFor(() => {
      expect(toast.querySelector('[role="alert"] .app-toast__message')?.textContent).toContain(
        "Could not confirm the approval.",
      );
      expect(
        [...document.querySelectorAll("button")].some(
          (button) => button.textContent === "Signed-in devices",
        ),
      ).toBe(true);
    });
    expect(document.querySelector("openclaw-modal-dialog .openclaw-id-devices__error")).toBeNull();
    expect(toast.querySelector("details")).toBeNull();
    document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    await done;
  });
  it("toasts the uncertain result of approving a member’s browser", async () => {
    const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
    const member = { name: "Alice", email: "alice@example.test", location: null };
    fixture.member = member;
    fixture.code = "004210";
    fixture.decide.mockImplementationOnce(async () => {
      fixture.uncertain = true;
      fixture.listeners.forEach((listener) => listener());
      return { error: new Error("Request timed out"), uncertain: true, member };
    });
    const done = showOwnerApprovalDialog({
      client: {} as GatewayBrowserClient,
      onDevices: vi.fn(),
    });
    const dialog = await vi.waitFor(() => {
      const host = document.querySelector("openclaw-modal-dialog");
      expect(host?.querySelector('input[inputmode="numeric"]')).not.toBeNull();
      return host!;
    });
    const input = dialog.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
    input.value = "004210";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const approve = [...dialog.querySelectorAll("button")].find(
      (button) => button.textContent === "Approve browser",
    )!;
    await vi.waitFor(() => expect(approve.disabled).toBe(false));
    approve.click();
    await vi.waitFor(() => {
      expect(toast.querySelector('[role="alert"]')?.textContent).toBe(
        "Couldn’t confirm access for the requested browser. Check Alice’s devices in Access. If that browser is listed, use Remove device before the member starts a new request.",
      );
    });
    dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    await done;
  });

  it.each(["", "/settings"])(
    "links an uncertain member approval inside mount %s to the requested browser in Access",
    async (basePath) => {
      document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, basePath);
      window.history.replaceState(null, "", `${basePath}/new`);
      fixture.member = { name: "Alice", email: "alice@example.test", location: null };
      fixture.uncertain = true;
      const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
      const onDevices = vi.fn();
      const done = showOwnerApprovalDialog({ client: {} as GatewayBrowserClient, onDevices });
      await vi.waitFor(() => expect(document.querySelector("a.btn.primary")).not.toBeNull());
      expect(toast.querySelector('[role="alert"]')).toBeNull();
      const link = document.querySelector<HTMLAnchorElement>("a.btn.primary")!;
      expect(link.getAttribute("href")).toBe(
        `${basePath}/access?member=member%2Bexample&device=iroh%3Aexample`,
      );
      expect(link.textContent).toBe("Member devices in Access");
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
      expect(link.isConnected).toBe(true);
      expect(onDevices).not.toHaveBeenCalled();
      document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
      await done;
    },
  );
  it("removes confirmation for expired or uncertain requests and opens Signed-in devices", async () => {
    fixture.code = "482917";
    const toast = document.body.appendChild(document.createElement("openclaw-toast-host"));
    const request = vi.fn(async (method: string) =>
      method === "openclawId.people"
        ? { link: { linked: true, ownerDevices: [] } }
        : { channel: "local_operator" },
    );
    // SAFETY: these dialogs consume only request from the Gateway client.
    const client = { request } as unknown as GatewayBrowserClient;
    const done = showOwnerApprovalDialog({
      client,
      onDevices: () => void showOwnerDevicesDialog({ client }),
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("482 917"));
    fixture.mailboxError = "Owner-device mail failed (HTTP 504).";
    fixture.listeners.forEach((listener) => listener());
    await vi.waitFor(() =>
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "Could not reach OpenClaw ID. Try again shortly.",
      ),
    );
    fixture.mailboxError = null;
    fixture.expired = true;
    fixture.listeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("The numbers match"));
    expect(document.body.textContent).toContain(
      "This access request expired or was canceled. Start a new request on the device that asked for access.",
    );
    expect(toast.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector("input")).toBeNull();
    expect(fixture.decide).not.toHaveBeenCalled();
    fixture.code = undefined;
    fixture.listeners.forEach((listener) => listener());
    await vi.waitFor(() =>
      expect(document.body.textContent).not.toContain("Waiting for the other browser"),
    );
    fixture.code = "482917";
    fixture.uncertain = true;
    fixture.listeners.forEach((listener) => listener());
    await vi.waitFor(() =>
      expect(
        [...document.querySelectorAll("button")].some(
          (button) => button.textContent === "Signed-in devices",
        ),
      ).toBe(true),
    );
    expect(toast.querySelector('[role="alert"]')).toBeNull();
    expect(
      [...document.querySelectorAll("button")].some((button) => button.textContent === "Retry"),
    ).toBe(false);
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Signed-in devices")!
      .click();
    await done;
    await vi.waitFor(() =>
      expect(document.querySelector("h2")?.textContent).toBe("Signed-in devices"),
    );
    document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
  });
});
