import { expect, it, onTestFinished, vi } from "vitest";
import { userEvent } from "vitest/browser";
import {
  createContext,
  createGateway,
  createSessionResult,
  mountPalette,
} from "./command-palette.test-support.ts";
import "./command-palette.tsx";
import "../styles.css";

it("keeps interleaved catalog groups and keyboard selection in displayed order", async () => {
  const { gateway } = createGateway(true, {
    methods: ["skills.status"],
    request: async (method) =>
      method === "skills.status"
        ? { skills: [{ skillKey: "bravo", name: "zzgroup Bravo", description: "Command" }] }
        : { models: [] },
  });
  const context = createContext(gateway);
  context.agents.ensureList = async () => ({
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: [
      { id: "other", name: "Nonmatching fixture" },
      { id: "alpha", name: "zzgroup Alpha" },
      { id: "shared-first", name: "zzgroup Shared" },
      { id: "shared-second", name: "zzgroup Shared" },
    ],
  });
  const { palette, provider } = await mountPalette(context);
  onTestFinished(() => {
    provider.remove();
    vi.useRealTimers();
  });
  palette.openPalette();
  await palette.updateComplete;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const input = palette.querySelector<HTMLTextAreaElement>("textarea")!;
  input.focus();
  const normalization = vi.spyOn(String.prototype, "normalize");
  onTestFinished(() => normalization.mockRestore());
  await userEvent.keyboard("zzgroup");
  await vi.advanceTimersByTimeAsync(200);
  await expect.poll(() => palette.querySelectorAll('[role="option"]').length).toBe(4);
  expect(
    [...palette.querySelectorAll(".cmd-palette__group-label")].map((group) => group.textContent),
  ).toEqual(["Agents3", "Skills1"]);
  const rows = [...palette.querySelectorAll('[role="option"]')];
  expect(rows.map((row) => row.querySelector(".cmd-palette__item-title")?.textContent)).toEqual([
    "zzgroup Alpha",
    "zzgroup Shared",
    "zzgroup Shared",
    "zzgroup Bravo",
  ]);
  expect(rows.map((row) => row.getAttribute("href"))).toEqual([
    "/settings/agents/alpha",
    "/settings/agents/shared-first",
    "/settings/agents/shared-second",
    "/skills/installed/bravo?agent=main",
  ]);
  // The changed query examines even nonmatching candidates. Moving or committing
  // the highlight must not examine that hidden catalog again.
  expect(normalization.mock.contexts).toContain("nonmatching fixture");
  normalization.mockClear();
  for (const [key, index] of [
    ["{ArrowUp}", 3],
    ["{ArrowDown}", 0],
    ["{ArrowDown}", 1],
    ["{ArrowDown}", 2],
  ] as const) {
    await userEvent.keyboard(key);
    await palette.updateComplete;
    expect(palette.querySelector('[role="option"][aria-selected="true"]')).toBe(rows[index]);
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toBe(rows[index]);
  }
  await userEvent.keyboard("{Enter}");
  expect(palette.onNavigate).toHaveBeenCalledExactlyOnceWith("agents", {
    pathname: "/settings/agents/shared-second",
  });
  expect(palette.isOpen).toBe(false);
  expect(normalization.mock.contexts).not.toContain("nonmatching fixture");
});

it("keeps keyboard selection when scrolling moves a row under a parked pointer", async () => {
  const { gateway } = createGateway(true, {
    methods: ["skills.status"],
    request: async (method) => (method === "skills.status" ? { skills: [] } : { models: [] }),
  });
  const context = createContext(gateway);
  context.agents.ensureList = async () => ({
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: Array.from({ length: 10 }, (_, index) => ({
      id: `parked-${index}`,
      name: `zzparked agent ${String(index).padStart(2, "0")}`,
    })),
  });
  const { palette, provider } = await mountPalette(context);
  onTestFinished(() => {
    provider.remove();
    vi.useRealTimers();
  });
  palette.openPalette();
  await palette.updateComplete;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const input = palette.querySelector<HTMLTextAreaElement>("textarea")!;
  input.focus();
  await userEvent.keyboard("zzparked");
  await vi.advanceTimersByTimeAsync(200);
  await expect.poll(() => palette.querySelectorAll('[role="option"]').length).toBe(10);
  const rows = [...palette.querySelectorAll<HTMLElement>('[role="option"]')];
  const results = palette.querySelector<HTMLElement>(".cmd-palette__results")!;
  const activeRow = () =>
    palette.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
  const title = (row: Element | null) =>
    row?.querySelector(".cmd-palette__item-title")?.textContent ?? null;
  // Park the pointer inside the scrolling results, then drive the list with the
  // keyboard until scrolling moves other rows under the stationary pointer.
  await userEvent.hover(rows[3]!);
  await palette.updateComplete;
  expect(title(activeRow())).toBe("zzparked agent 03");
  for (let step = 0; step < 6; step++) {
    await userEvent.keyboard("{ArrowDown}");
  }
  await palette.updateComplete;
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
  expect(results.scrollTop).toBeGreaterThan(0);
  const selected = activeRow();
  expect(title(selected)).toBe("zzparked agent 09");
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toBe(selected);
  await userEvent.keyboard("{Enter}");
  expect(palette.onNavigate).toHaveBeenCalledExactlyOnceWith("agents", {
    pathname: "/settings/agents/parked-9",
  });
});

it("adopts a hovered row after the pointer actually moves", async () => {
  const { gateway } = createGateway(true, {
    methods: ["skills.status"],
    request: async (method) => (method === "skills.status" ? { skills: [] } : { models: [] }),
  });
  const context = createContext(gateway);
  context.agents.ensureList = async () => ({
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: Array.from({ length: 10 }, (_, index) => ({
      id: `moving-${index}`,
      name: `zzmoving agent ${String(index).padStart(2, "0")}`,
    })),
  });
  const { palette, provider } = await mountPalette(context);
  onTestFinished(() => {
    provider.remove();
    vi.useRealTimers();
  });
  palette.openPalette();
  await palette.updateComplete;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const input = palette.querySelector<HTMLTextAreaElement>("textarea")!;
  input.focus();
  await userEvent.keyboard("zzmoving");
  await vi.advanceTimersByTimeAsync(200);
  await expect.poll(() => palette.querySelectorAll('[role="option"]').length).toBe(10);
  const rows = [...palette.querySelectorAll<HTMLElement>('[role="option"]')];
  const title = () =>
    palette.querySelector('[role="option"][aria-selected="true"] .cmd-palette__item-title')
      ?.textContent ?? null;
  await userEvent.keyboard("{ArrowDown}");
  await palette.updateComplete;
  expect(title()).toBe("zzmoving agent 01");
  await userEvent.hover(rows[6]!);
  await palette.updateComplete;
  expect(title()).toBe("zzmoving agent 06");
  await userEvent.keyboard("{ArrowDown}");
  await palette.updateComplete;
  expect(title()).toBe("zzmoving agent 07");
  await userEvent.hover(rows[2]!);
  await palette.updateComplete;
  expect(title()).toBe("zzmoving agent 02");
});

it("keeps keyboard selection when a finger drag starts over another row", async () => {
  const { gateway } = createGateway(true, {
    methods: ["skills.status"],
    request: async (method) => (method === "skills.status" ? { skills: [] } : { models: [] }),
  });
  const context = createContext(gateway);
  context.agents.ensureList = async () => ({
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: Array.from({ length: 10 }, (_, index) => ({
      id: `touch-${index}`,
      name: `zztouch agent ${String(index).padStart(2, "0")}`,
    })),
  });
  const { palette, provider } = await mountPalette(context);
  onTestFinished(() => {
    provider.remove();
    vi.useRealTimers();
  });
  palette.openPalette();
  await palette.updateComplete;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const input = palette.querySelector<HTMLTextAreaElement>("textarea")!;
  input.focus();
  await userEvent.keyboard("zztouch");
  await vi.advanceTimersByTimeAsync(200);
  await expect.poll(() => palette.querySelectorAll('[role="option"]').length).toBe(10);
  const rows = [...palette.querySelectorAll<HTMLElement>('[role="option"]')];
  const title = () =>
    palette.querySelector('[role="option"][aria-selected="true"] .cmd-palette__item-title')
      ?.textContent ?? null;
  await userEvent.keyboard("{ArrowDown}{ArrowDown}");
  await palette.updateComplete;
  expect(title()).toBe("zztouch agent 02");
  rows[5]!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch" }));
  await palette.updateComplete;
  expect(title()).toBe("zztouch agent 02");
  rows[5]!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
  await palette.updateComplete;
  expect(title()).toBe("zztouch agent 05");
});

it("keeps an idle search settled across usage updates and still accepts command changes", async () => {
  let skillName = "zzidlequery old skill";
  let modelName = "zzidlequery old model";
  const request = vi.fn(async (method: string) => {
    if (method === "skills.status") {
      return { skills: [{ skillKey: "idle", name: skillName, description: "Command" }] };
    }
    if (method === "models.list") {
      return { models: [{ provider: "fixture", id: "idle", name: modelName }] };
    }
    if (method === "plugins.list") {
      return { plugins: [{ id: "idle", name: "zzidlequery plugin", description: "Tools" }] };
    }
    if (method === "sessions.search") {
      return { results: [], sessions: [], archivedTranscriptsExcluded: 146 };
    }
    return { models: [], plugins: [] };
  });
  const harness = createGateway(true, {
    methods: ["skills.status", "models.list", "plugins.list", "sessions.search"],
    request,
  });
  const roster = createSessionResult("agent:main:fixture", "Fixture session");
  roster.sessions = [];
  const list = vi.fn(async () => roster);
  const { palette, provider } = await mountPalette(createContext(harness.gateway, list));
  onTestFinished(() => {
    provider.remove();
    vi.useRealTimers();
  });
  palette.openPalette();
  await palette.updateComplete;
  // Browser keyboard round trips must not advance the search debounce between keys.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const input = palette.querySelector<HTMLTextAreaElement>("textarea")!;
  input.focus();
  await userEvent.keyboard("zzidlequery");
  await vi.advanceTimersByTimeAsync(200);
  await expect.poll(() => palette.textContent).not.toMatch(/Searching (commands|sessions)/);
  // Cold-stored transcripts are not a reason to show a notice.
  expect(palette.textContent).not.toContain("Archived sessions");
  expect(palette.textContent).toContain("zzidlequery old skill");
  expect(palette.textContent).toContain("zzidlequery old model");
  expect(palette.textContent).toContain("zzidlequery plugin");
  const initialReads = request.mock.calls.length;
  for (let update = 0; update < 3; update++) {
    harness.emit("chat.metadata.changed", {
      modelCatalogChanged: false,
      authChanged: false,
      commandsChanged: false,
    });
    await vi.advanceTimersByTimeAsync(200);
    await palette.updateComplete;
  }
  expect(input.value).toBe("zzidlequery");
  expect(request.mock.calls).toHaveLength(initialReads);
  expect(list).toHaveBeenCalledTimes(1);
  expect(palette.textContent).not.toContain("Searching commands");
  expect(palette.querySelector('[role="listbox"]')?.getAttribute("aria-busy")).not.toBe("true");
  expect(request.mock.calls.filter(([method]) => method === "sessions.search")).toHaveLength(1);
  skillName = "zzidlequery skill";
  harness.emit("chat.metadata.changed", { modelCatalogChanged: false, authChanged: false });
  await expect.poll(() => request.mock.calls.length).toBeGreaterThan(initialReads);

  await expect.poll(() => palette.textContent).toContain("zzidlequery skill");
  expect(palette.textContent).not.toContain("zzidlequery old skill");
  expect(request.mock.calls.filter(([method]) => method === "models.list")).toHaveLength(1);
  expect(palette.textContent).toContain("zzidlequery old model");
  const refreshedReads = request.mock.calls.length;
  modelName = "zzidlequery new model";
  harness.emit("chat.metadata.changed", {
    modelCatalogChanged: true,
    commandsChanged: false,
    authChanged: false,
  });
  await expect.poll(() => palette.textContent).toContain(modelName);
  expect(palette.textContent).not.toContain("zzidlequery old model");
  expect(palette.textContent).toContain("zzidlequery skill");
  expect(palette.textContent).toContain("zzidlequery plugin");
  expect(request.mock.calls).toHaveLength(refreshedReads + 1);
});
