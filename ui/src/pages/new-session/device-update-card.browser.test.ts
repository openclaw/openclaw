import { createComponent, createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import type { DraftEnvironment } from "./discovery.ts";
import { pickerParams } from "./where-chip.test-support.ts";
import { resolveWhereChip } from "./where-chip.ts";
import { WhereChip } from "./where-chip.tsx";
import baseStyles from "../../styles/base.css?inline";
import componentStyles from "../../styles/components.css?inline";
import placementStyles from "../../styles/new-session.css?inline";

const LONG_ERROR = `npm pack failed: ${"npm error network This is a problem related to network connectivity. ".repeat(8)}`;
let styles: HTMLStyleElement;
let outside: HTMLButtonElement;

beforeEach(async () => {
  await page.viewport(1200, 900);
  styles = document.createElement("style");
  styles.textContent = baseStyles + componentStyles + placementStyles;
  outside = document.createElement("button");
  outside.textContent = "Outside";
  outside.style.cssText = "position:fixed;right:0;bottom:0";
  document.head.append(styles);
  document.body.append(outside);
});
afterEach(() => {
  cleanupSolid();
  outside.remove();
  styles.remove();
});

const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 300);
  });

async function openPicker(scopes: readonly string[] = ["operator.write", "operator.pairing"]) {
  const device = (id: string, label: string): DraftEnvironment => ({
    id: `node:${id}`,
    label,
    type: "node",
    status: "available",
    sessionHost: true,
    workerSlots: { total: 8, available: 8 },
    updateSupported: true,
  });
  const [updating, setUpdating] = createSignal(device("alpha", "Alpha laptop"));
  const request = vi.fn(async () => ({}));
  const createResult = vi.fn(async (): Promise<{ key: string } | undefined> => undefined);
  const navigate = vi.fn();
  const pendingMatches: { routeId: string }[] = [];
  const { params } = pickerParams(true);
  const context = {
    agents: { state: {} },
    agentSelection: { state: { selectedId: "main" } },
    basePath: "",
    sessions: { state: {}, createResult },
    navigate,
    router: { getState: () => ({ matches: [{ routeId: "new-session" }], pendingMatches }) },
    gateway: {
      snapshot: {
        phase: "connected",
        client: { request },
        hello: {
          auth: { role: "operator", scopes },
          features: { methods: ["sessions.create", "chat.send"] },
        },
      },
    },
  } as unknown as NonNullable<typeof params.context>;
  mountSolid(() =>
    createComponent(WhereChip, {
      params: { ...params, context },
      get state() {
        return resolveWhereChip({
          environments: [updating(), device("beta", "Beta laptop")],
          cloudProfiles: [],
          cloudProfileId: "",
          deviceId: "",
        });
      },
    }),
  );
  await expect.poll(() => document.querySelector('[data-value="device:alpha"]')).not.toBeNull();
  const row = document.querySelector<HTMLElement>('[data-value="device:alpha"]')!;
  const tooltip = row.closest("openclaw-tooltip")!;
  const card = tooltip.querySelector<HTMLElement>('[slot="content"]')!;
  const button = () => page.elementLocator(card).getByRole("button", { name: "Update" });
  const report = (
    phase: NonNullable<DraftEnvironment["updateStatus"]>["phase"],
    changes: Partial<DraftEnvironment> = {},
    reason?: string,
  ) => {
    setUpdating({
      ...device("alpha", "Alpha laptop"),
      updateStatus: { requestId: "request-1", phase, targetVersion: "2027.1.1", reason },
      ...changes,
    });
    flush();
  };
  const expectOpen = async (text: string) => {
    await expect.poll(() => card.textContent).toContain(text);
    await settle();
    expect(tooltip.hasAttribute("open")).toBe(true);
    expect(card.checkVisibility()).toBe(true);
    expect(card.contains(document.activeElement)).toBe(true);
  };
  return {
    row,
    tooltip,
    card,
    button,
    report,
    expectOpen,
    request,
    setUpdating,
    createResult,
    navigate,
    pendingMatches,
  };
}

const restarting = {
  status: "unavailable",
  sessionHost: false,
  updateSupported: undefined,
} as const;

it("keeps the card open from the click through the restart to the result", async () => {
  const { row, tooltip, button, report, expectOpen, request } = await openPicker();
  await page.elementLocator(row).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  await button().click();
  expect(request).toHaveBeenCalledExactlyOnceWith("node.update", { nodeId: "alpha" });
  report("preparing");
  await expectOpen("Preparing the update");
  report("restarting", restarting);
  await expectOpen("Restarting into 2027.1.1");
  report("done", { updateSupported: undefined });
  await expectOpen("Updated to 2027.1.1");
  await page.elementLocator(outside).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(false);
});

it.each([
  ["the button with pairing access", ["operator.write", "operator.pairing"], true],
  ["the button with admin access", ["operator.admin"], true],
  ["the commands without pairing access", ["operator.write"], false],
] as const)("offers %s when a device needs an update", async (_, scopes, canUpdate) => {
  const { card, setUpdating } = await openPicker(scopes);
  setUpdating((device) => ({
    ...device,
    sessionHost: false,
    issues: [
      {
        code: "update-required",
        action: "update-and-reconnect",
        updateCommand: "openclaw update",
        headlessReconnectCommand: "openclaw node restart",
      },
    ],
  }));
  flush();
  await expect.poll(() => card.textContent).toContain("This device needs an update.");
  expect([...card.querySelectorAll("button")].map((button) => button.textContent)).toEqual(
    canUpdate ? ["Update"] : [],
  );
  expect([...card.querySelectorAll("code")].map((code) => code.textContent)).toEqual(
    canUpdate ? [] : ["openclaw node stop", "openclaw update", "openclaw node start"],
  );
});

it.each([
  ["offers a chat about a failed update to an admin", ["operator.admin"], 1],
  ["offers no chat to someone who cannot start one", ["operator.write", "operator.pairing"], 0],
] as const)("%s", async (_, scopes, count) => {
  const { card, report } = await openPicker(scopes);
  const investigate = () =>
    [...card.querySelectorAll("button")].filter(
      (button) => button.textContent === "Investigate in a chat",
    );
  expect(investigate()).toHaveLength(0);
  report("failed", {}, "npm error EACCES");
  await expect.poll(() => card.textContent).toContain("npm error EACCES");
  expect(investigate()).toHaveLength(count);
});

it("keeps the device's error when the chat about it cannot start", async () => {
  const { row, tooltip, card, report, createResult } = await openPicker(["operator.admin"]);
  report("failed", {}, "npm error EACCES");
  await page.elementLocator(row).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  await page.elementLocator(card).getByRole("button", { name: "Investigate in a chat" }).click();
  await expect.poll(() => card.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(createResult).toHaveBeenCalledOnce();
  expect(card.querySelector('[role="status"]')?.textContent).toContain("npm error EACCES");
});

it.each([
  ["opens the chat about a failed update", false, 1],
  ["stays where the person went while the chat was being created", true, 0],
] as const)("%s", async (_, leave, navigations) => {
  const { row, tooltip, card, report, createResult, navigate, pendingMatches } = await openPicker([
    "operator.admin",
  ]);
  const created = Promise.withResolvers<{ key: string }>();
  createResult.mockReturnValueOnce(created.promise);
  report("failed", {}, "npm error EACCES");
  await page.elementLocator(row).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  await page.elementLocator(card).getByRole("button", { name: "Investigate in a chat" }).click();
  expect(createResult).toHaveBeenCalledOnce();
  if (leave) {
    pendingMatches.push({ routeId: "devices" });
  }
  created.resolve({ key: "agent:main:dashboard:investigation" });
  await settle();
  expect(navigate).toHaveBeenCalledTimes(navigations);
});

it("limits a long error to four lines and keeps its full text scrollable", async () => {
  const { row, tooltip, card, report } = await openPicker();
  report("failed", {}, LONG_ERROR);
  await page.elementLocator(row).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  const status = card.querySelector<HTMLElement>('[role="status"]')!;
  expect(status.textContent).toContain(LONG_ERROR.trim());
  expect(status.scrollHeight).toBeGreaterThan(status.clientHeight);
  expect(status.clientHeight).toBeLessThanOrEqual(
    Math.ceil(4 * Number.parseFloat(getComputedStyle(status).lineHeight)),
  );
});

it("keeps the card open under the pointer for a retry after a long error", async () => {
  const { row, tooltip, card, button, report, expectOpen, request } = await openPicker();
  report("failed", {}, LONG_ERROR);
  await page.elementLocator(row).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  const { x, y, width, height } = button().element().getBoundingClientRect();
  const underPointer = () => document.elementFromPoint(x + width / 2, y + height / 2);
  await button().click();
  expect(request).toHaveBeenCalledOnce();
  report("preparing");
  await expectOpen("Preparing the update");
  expect(card.contains(underPointer())).toBe(true);
  report("done", { updateSupported: undefined });
  await expectOpen("Updated to 2027.1.1");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(false);
  await page.elementLocator(outside).hover();
  await page.elementLocator(row).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  expect(card.style.minHeight).toBe("");
});

it("keeps keyboard focus in the card when the button goes away", async () => {
  const { row, tooltip, card, button, report, expectOpen } = await openPicker();
  await page.elementLocator(outside).hover();
  row.focus();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  (button().element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  report("preparing");
  await expectOpen("Preparing the update");
  report("restarting", restarting);
  await expectOpen("Restarting into 2027.1.1");
  report("failed", {}, "The new version did not start.");
  await expectOpen("The new version did not start.");
  await userEvent.keyboard("{Tab}");
  expect(card.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).toBe(button().element());
});

it("keeps the row under a resting pointer while its device restarts", async () => {
  const { row, tooltip, button, report, expectOpen } = await openPicker();
  await page.elementLocator(row).hover();
  await expect.poll(() => tooltip.hasAttribute("open")).toBe(true);
  await button().click();
  report("preparing");
  await page.elementLocator(row).hover();
  report("restarting", restarting);
  await expectOpen("Restarting into 2027.1.1");
  expect(row.matches(":hover")).toBe(true);
  expect(document.querySelectorAll("openclaw-tooltip[open]")).toHaveLength(1);
});

it("keeps the device order while a reload locks every device", async () => {
  const device = (id: string, changes: Partial<DraftEnvironment> = {}): DraftEnvironment => ({
    id: `node:${id}`,
    label: id,
    type: "node",
    status: "available",
    sessionHost: true,
    workerSlots: { total: 8, available: 8 },
    ...changes,
  });
  const [locked, setLocked] = createSignal<string>();
  const { params } = pickerParams(true);
  mountSolid(() =>
    createComponent(WhereChip, {
      params,
      get state() {
        return resolveWhereChip({
          environments: [
            device("a-offline", { status: "unavailable" }),
            device("b-current"),
            device("c-older", { updateSupported: true }),
          ],
          cloudProfiles: [],
          cloudProfileId: "",
          deviceId: "",
          deviceDisabledReason: locked(),
        });
      },
    }),
  );
  const rows = () =>
    [...document.querySelectorAll<HTMLButtonElement>('[data-value^="device:"]')].map((row) => [
      row.dataset.value,
      row.ariaDisabled === "true",
    ]);
  await expect.poll(rows).toEqual([
    ["device:b-current", false],
    ["device:c-older", false],
    ["device:a-offline", true],
  ]);
  setLocked("Reloading");
  flush();
  await expect.poll(rows).toEqual([
    ["device:b-current", true],
    ["device:c-older", true],
    ["device:a-offline", true],
  ]);
});
