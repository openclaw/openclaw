/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadDragPreview } from "../app/drag-preview.ts";
import { setShellSidebarWidth } from "../lib/right-dock-width.ts";
import { cleanupSolid, mountSolid } from "../test-helpers/mount-solid.ts";
import { flush } from "../test-helpers/solid-settle.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { DockResizer } from "./dock-layout-solid.tsx";
import { createDockLayout, type DockLayout } from "./dock-layout.ts";
import { createDockPanelLayout, type DockPanelPlacement } from "./dock-panel-layout.ts";

function createLayout(
  defaultDock: Exclude<DockPanelPlacement, "main">,
  options: Partial<Parameters<typeof createDockPanelLayout<DockPanelPlacement>>[0]> = {},
) {
  return createDockPanelLayout({
    storageKey: `test.dock-panel.${defaultDock}`,
    minHeight: 140,
    minWidth: 320,
    defaultDock,
    supportedDocks: ["bottom", "left", "right"],
    defaultHeight: 320,
    defaultWidth: 520,
    ...options,
  });
}

function createDock(
  reservationPrefix: string,
  options: Partial<Parameters<typeof createDockLayout<DockPanelPlacement>>[0]> = {},
) {
  return createDockLayout({
    notify: vi.fn(),
    layout: createLayout("right"),
    isAvailable: () => true,
    ...options,
    reservationPrefix,
  });
}

function save(key: string, value: unknown) {
  localStorage.setItem(`test.dock-panel.${key}`, JSON.stringify(value));
}

function reserve(prefix: string, side = "right") {
  return document.documentElement.style.getPropertyValue(`--oc-${prefix}-reserve-${side}`);
}

function keydown(separator: HTMLElement, key: string) {
  separator.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }));
}

async function separatorIn(container: HTMLElement) {
  flush();
  const separator = container.querySelector("resizable-divider")!;
  await separator.updateComplete;
  return separator;
}

function mountResizer<TDock extends DockPanelPlacement>(
  host: { notify: ReturnType<typeof vi.fn> },
  controller: DockLayout<TDock>,
) {
  return mountSolid(() => {
    const [revision, setRevision] = createSignal(0);
    host.notify.mockImplementation(() => setRevision((value) => value + 1));
    return (
      <DockResizer controller={(revision(), controller)} classPrefix="test" label="Resize panel" />
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("localStorage", createStorageMock());
});

afterEach(() => {
  cleanupSolid();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each([
  [undefined, false, "right", 520],
  ["{invalid", false, "right", 520],
  [{ open: true, dock: "bottom", height: 100, width: Number.NaN }, true, "bottom", 520],
  [{ open: true, dock: "left", height: 320, width: 420 }, true, "right", 420],
])("loads %j layout storage", (stored, open, dock, width) => {
  const layout = createLayout("right", { supportedDocks: ["bottom", "right"] });
  if (typeof stored === "string") {
    localStorage.setItem("test.dock-panel.right", stored);
  } else if (stored) {
    save("right", stored);
  }
  expect(layout.load()).toEqual({ open, dock, height: 320, width });
});

it.each(["missing", "invalid", "inaccessible"])("bounds defaults when storage is %s", (state) => {
  vi.stubGlobal("innerHeight", 400);
  const layout = createLayout("bottom", { defaultHeight: 420 });
  if (state === "invalid") {
    localStorage.setItem("test.dock-panel.bottom", "{invalid");
  } else if (state === "inaccessible") {
    vi.spyOn(localStorage, "getItem").mockImplementationOnce(() => {
      throw new Error("storage unavailable");
    });
  }
  expect(layout.load(400)).toEqual({ open: false, dock: "bottom", height: 320, width: 400 });
});

it.each(["suppression", "disconnect"])(
  "restores the resized dock after %s interrupts a drag",
  (reason) => {
    vi.stubGlobal("innerHeight", 800);
    const layout = createLayout("bottom");
    let available = true;
    const dock = createDock("test-suppression", { layout, isAvailable: () => available });
    dock.connect();
    try {
      dock.setOpen(true);
      dock.resize(new CustomEvent("resize", { detail: { splitRatio: 0.5 } }));
      if (reason === "suppression") {
        dock.setSuppressed(true);
      } else {
        available = false;
        dock.hideWithoutPersisting();
      }
      dock.finishResize();
      expect(layout.load()).toMatchObject({ open: true, height: 400 });
      available = true;
      expect(reason === "suppression" ? dock.setSuppressed(false) : dock.restoreOpenState()).toBe(
        true,
      );
      expect(dock.open).toBe(true);
      dock.setSuppressed(true);
      dock.setOpen(false);
      expect(dock.setSuppressed(false)).toBe(false);
    } finally {
      dock.dispose();
    }
  },
);

it("reads saved intent once per attachment and preserves explicit choices across suppression", () => {
  const layout = createLayout("right");
  layout.save({ ...layout.defaults, open: true });
  const load = vi.spyOn(layout, "load");
  let available = false;
  const controller = createDock("test-intent", { layout, isAvailable: () => available });
  controller.connect();
  expect(controller.open).toBe(false);
  controller.setSuppressed(true);
  available = true;
  expect(controller.restoreOpenState()).toBe(false);
  expect(controller.setSuppressed(false)).toBe(true);
  expect(controller.open).toBe(true);
  controller.hideWithoutPersisting();
  expect(controller.restoreOpenState()).toBe(true);
  controller.setOpen(false);
  expect(controller.restoreOpenState()).toBe(false);
  controller.setSuppressed(true);
  expect(controller.setSuppressed(false)).toBe(false);
  expect(controller.restoreOpenState()).toBe(false);
  expect(load).toHaveBeenCalledOnce();
  controller.setOpen(true);
  controller.hideWithoutPersisting();
  expect(controller.restoreOpenState()).toBe(true);
  controller.dispose();
  layout.save({ ...layout.defaults, open: false });
  controller.connect();
  expect(controller.open).toBe(false);
  expect(controller.restoreOpenState()).toBe(false);
  expect(load).toHaveBeenCalledTimes(2);
  controller.dispose();
});

it("clamps to viewport changes only while attached", () => {
  let width = 520;
  const layout = createLayout("right");
  vi.spyOn(layout, "maxWidth").mockImplementation(() => width);
  const dock = createDock("test-resize-lifetime", { layout });
  dock.connect();
  dock.setOpen(true);
  width = 420;
  window.dispatchEvent(new Event("resize"));
  expect(dock.width).toBe(420);
  expect(reserve("test-resize-lifetime")).toBe("420px");
  dock.dispose();
  width = 320;
  window.dispatchEvent(new Event("resize"));
  expect(dock.width).toBe(420);
  expect(reserve("test-resize-lifetime")).toBe("0px");
});

it("lets only the standalone bottom dock own the shared reservation", () => {
  const layout = createLayout("right");
  layout.save({ ...layout.defaults, open: true, dock: "bottom" });
  const standalone = createDock("test-shared", { layout });
  const embedded = createDock("test-shared", { isEmbedded: () => true, layout });
  const reservation = () => ({
    bottom: reserve("test-shared", "bottom"),
    right: reserve("test-shared"),
  });
  const cleared = { bottom: "0px", right: "0px" };
  standalone.connect();
  embedded.connect();
  standalone.syncReservation();
  embedded.syncReservation();
  expect(reservation()).toEqual({ bottom: "320px", right: "0px" });
  standalone.setOpen(false);
  embedded.syncReservation();
  expect(reservation()).toEqual(cleared);
  standalone.setOpen(true);
  embedded.dispose();
  expect(reservation()).toEqual({ bottom: "320px", right: "0px" });
  standalone.dispose();
  expect(reservation()).toEqual(cleared);
});

it("keeps the page usable when a second right dock opens and restores the preferred width", async () => {
  vi.stubGlobal("innerWidth", 1540);
  setShellSidebarWidth(52);
  const layout = createLayout("right", { minWidth: 380 });
  layout.save({ ...layout.defaults, open: true, width: 1230 });
  const host = { notify: vi.fn() };
  const browser = createDock("browser", { layout, ...host });
  const home = { width: 400, minWidth: 360, maxWidth: 480, persist: vi.fn() };
  const assistant = createDock("assistant", {
    layout: createLayout("bottom"),
    rightSidebar: () => home,
  });
  try {
    browser.connect();
    browser.syncReservation();
    expect(reserve("browser")).toBe("1008px");
    assistant.connect();
    assistant.setOpen(true);
    expect(reserve("browser")).toBe("648px");
    expect(reserve("assistant")).toContain("360px");
    const { container } = mountResizer(host, browser);
    keydown(await separatorIn(container), "ArrowLeft");
    expect(layout.load().width).toBe(1230);
    expect(browser.width).toBe(648);
    assistant.setOpen(false);
    expect(reserve("browser")).toBe("1008px");
    assistant.setOpen(true);
    expect(reserve("browser")).toBe("648px");
    keydown(await separatorIn(container), "ArrowRight");
    expect(layout.load().width).toBeCloseTo(617.2);
    browser.setDock("bottom");
    expect(reserve("assistant")).toContain("400px");
    expect(home.width).toBe(400);
    browser.setDock("right");
    expect(browser.width).toBe(608);
    vi.stubGlobal("innerWidth", 1024);
    window.dispatchEvent(new Event("resize"));
    expect(browser.width).toBe(380);
    expect(reserve("assistant")).toContain("360px");
  } finally {
    assistant.dispose();
    browser.dispose();
    setShellSidebarWidth(0);
  }
});

it.each(["embedded", "fullscreen"])(
  "releases the viewport when a mounted dock becomes %s",
  (mode) => {
    vi.stubGlobal("innerWidth", 1540);
    setShellSidebarWidth(52);
    let hosted = false;
    const layout = createLayout("right", { minWidth: 380 });
    layout.save({ ...layout.defaults, open: true, width: 1230 });
    const browser = createDock("browser", {
      layout,
      isEmbedded: () => hosted && mode === "embedded",
      isFullscreen: () => hosted && mode === "fullscreen",
    });
    const home = createDock("assistant", {
      layout: createLayout("bottom"),
      rightSidebar: () => ({ width: 400, minWidth: 360, maxWidth: 480, persist: vi.fn() }),
    });
    const root = document.documentElement.style;
    try {
      browser.connect();
      browser.syncReservation();
      home.connect();
      home.setOpen(true);
      expect(reserve("assistant")).toContain("360px");
      hosted = true;
      browser.syncReservation();
      expect(reserve("assistant")).toContain("400px");
      expect(reserve("browser")).toBe("0px");
      expect(browser.width).toBe(1230);
      root.setProperty("--oc-browser-reserve-right", "17px");
      setShellSidebarWidth(72);
      window.dispatchEvent(new Event("resize"));
      expect(reserve("browser")).toBe("17px");
      hosted = false;
      browser.syncReservation();
      expect(reserve("browser")).toBe("588px");
      hosted = true;
      browser.dispose();
      expect(reserve("browser")).toBe("0px");
    } finally {
      browser.dispose();
      home.dispose();
      setShellSidebarWidth(0);
    }
  },
);

it("only refits peers whose rendered width changes during divider input", async () => {
  vi.stubGlobal("innerWidth", 1540);
  const host = { notify: vi.fn() };
  const browser = createDock("browser", host);
  const fit = vi.fn();
  const terminal = createDock("terminal", {
    onResize: fit,
    layout: createLayout("right", { storageKey: "test.terminal", defaultWidth: 460 }),
  });
  try {
    browser.connect();
    browser.setOpen(true);
    terminal.connect();
    terminal.setOpen(true);
    const { container } = mountResizer(host, browser);
    const divider = await separatorIn(container);
    fit.mockClear();
    keydown(divider, "ArrowLeft");
    expect(browser.width).toBeCloseTo(550.8);
    expect(terminal.width).toBe(460);
    expect(fit).not.toHaveBeenCalled();
    keydown(await separatorIn(container), "End");
    expect(terminal.width).toBe(460);
    keydown(await separatorIn(container), "Home");
    expect(terminal.width).toBe(320);
    expect(fit).toHaveBeenCalledOnce();
    vi.stubGlobal("innerWidth", 1800);
    window.dispatchEvent(new Event("resize"));
    expect(terminal.width).toBe(460);
    expect(reserve("terminal")).toBe("460px");
  } finally {
    browser.dispose();
    terminal.dispose();
  }
});

it("resizes and restores a width without reserving the global viewport", async () => {
  const layout = createLayout("right", {
    storageKey: "test.dock-panel.inline",
    minWidth: 260,
    supportedDocks: ["right"],
    defaultWidth: 280,
  });
  vi.spyOn(layout, "maxWidth").mockReturnValue(420);
  const reservation = "--oc-test-inline-reserve-right";
  document.documentElement.style.setProperty(reservation, "17px");
  const host = { notify: vi.fn(), isEmbedded: () => true };
  const controller = createDock("test-inline", { ...host, layout });
  controller.connect();
  const { container, unmount } = mountResizer(host, controller);
  const separator = await separatorIn(container);
  separator.dispatchEvent(
    new CustomEvent("resize", {
      bubbles: true,
      detail: { splitRatio: 1 - 380 / window.innerWidth },
    }),
  );
  expect(controller.width).toBe(380);
  expect(localStorage.getItem("test.dock-panel.inline")).toBeNull();
  separator.dispatchEvent(new CustomEvent("resize-end", { bubbles: true }));
  expect(JSON.parse(localStorage.getItem("test.dock-panel.inline") ?? "{}")).toMatchObject({
    width: 380,
  });
  expect(document.documentElement.style.getPropertyValue(reservation)).toBe("17px");
  const restored = createDock("test-inline", { ...host, layout, notify: vi.fn() });
  restored.connect();
  expect(restored.width).toBe(380);
  restored.dispose();
  controller.dispose();
  unmount();
  document.documentElement.style.removeProperty(reservation);
});

it("exposes keyboard-operable separator semantics for right and bottom docks", async () => {
  const host = { notify: vi.fn() };
  const controller = createDock("test-keyboard", host);
  controller.connect();
  const { container, unmount } = mountResizer(host, controller);
  flush();
  expect(container.querySelector("resizable-divider")).toBeNull();
  controller.setOpen(true);
  let separator = await separatorIn(container);
  expect(separator.getAttribute("aria-orientation")).toBe("vertical");
  keydown(separator, "ArrowRight");
  expect(controller.width).toBeLessThan(520);
  controller.setDock("bottom", false);
  separator = await separatorIn(container);
  expect(separator.getAttribute("aria-orientation")).toBe("horizontal");
  keydown(separator, "ArrowUp");
  expect(controller.height).toBeGreaterThan(320);
  controller.setOpen(false);
  flush();
  expect(container.querySelector("resizable-divider")).toBeNull();
  controller.dispose();
  unmount();
});

it("previews a drag on reservation readers and writes <html> once on release", async () => {
  vi.stubGlobal("innerWidth", 1600);
  const home = createDock("assistant", {
    rightSidebar: () => ({ width: 400, minWidth: 360, maxWidth: 480, persist: vi.fn() }),
  });
  home.connect();
  home.setOpen(true, false);
  const root = document.documentElement.style;
  root.setProperty("--oc-browser-reserve-right", "100px");
  document.body.insertAdjacentHTML(
    "beforeend",
    `<div class="shell"><main class="content"></main></div>
     <openclaw-browser-panel></openclaw-browser-panel><section class="assistant-panel"></section>`,
  );
  const content = document.querySelector<HTMLElement>(".content")!;
  const browser = document.querySelector<HTMLElement>("openclaw-browser-panel")!;
  const assistant = document.querySelector<HTMLElement>(".assistant-panel")!;
  await loadDragPreview();
  const host = { notify: vi.fn() };
  const controller = createDock("terminal", host);
  controller.connect();
  controller.setOpen(true, false);
  const { container, unmount } = mountResizer(host, controller);
  const separator = await separatorIn(container);
  const setRoot = vi.spyOn(root, "setProperty");
  for (const width of [480, 400]) {
    separator.dispatchEvent(
      new CustomEvent("resize", {
        bubbles: true,
        detail: { splitRatio: 1 - width / window.innerWidth },
      }),
    );
    controller.syncReservation();
  }
  flush();
  expect(setRoot).not.toHaveBeenCalled();
  expect(reserve("terminal")).toBe("520px");
  expect(getComputedStyle(content).marginRight).toContain("400px");
  expect(getComputedStyle(browser).getPropertyValue("--oc-terminal-reserve-right")).toBe("400px");
  expect(getComputedStyle(assistant).getPropertyValue("--oc-terminal-reserve-right")).toBe("400px");

  separator.dispatchEvent(new CustomEvent("resize-end", { bubbles: true }));
  expect(reserve("terminal")).toBe("400px");
  expect(setRoot).toHaveBeenCalledTimes(2);
  flush();
  expect(document.querySelector("style[data-drag-preview]")).toBeNull();
  expect(getComputedStyle(content).marginRight).not.toContain("400px");
  setRoot.mockRestore();
  home.dispose();
  controller.dispose();
  unmount();
  document.body.replaceChildren();
  root.removeProperty("--oc-browser-reserve-right");
  root.removeProperty("--oc-terminal-reserve-right");
  root.removeProperty("--oc-terminal-reserve-bottom");
});

it("refits a neighboring right dock while a drag previews a constrained width", async () => {
  vi.stubGlobal("innerWidth", 1540);
  setShellSidebarWidth(52);
  const layout = createLayout("right", { minWidth: 380 });
  layout.save({ ...layout.defaults, open: true, width: 560 });
  const host = { notify: vi.fn() };
  const browser = createDock("browser", { layout, ...host });
  const home = { width: 400, minWidth: 360, maxWidth: 480, persist: vi.fn() };
  const assistant = createDock("assistant", {
    layout: createLayout("bottom"),
    rightSidebar: () => home,
  });
  await loadDragPreview();
  const { container, unmount } = mountResizer(host, browser);
  try {
    browser.connect();
    browser.syncReservation();
    assistant.connect();
    assistant.setOpen(true);
    expect(reserve("browser")).toBe("560px");
    expect(reserve("assistant")).toContain("400px");
    const separator = await separatorIn(container);
    const drag = (width: number) =>
      separator.dispatchEvent(
        new CustomEvent("resize", {
          bubbles: true,
          detail: { splitRatio: 1 - width / window.innerWidth },
        }),
      );
    drag(600);
    expect(reserve("browser")).toBe("560px");
    expect(reserve("assistant")).toContain("400px");
    drag(700);
    expect(reserve("browser")).toBe("648px");
    expect(reserve("assistant")).toContain("360px");
    drag(560);
    expect(reserve("browser")).toBe("560px");
    expect(reserve("assistant")).toContain("400px");
    separator.dispatchEvent(new CustomEvent("resize-end", { bubbles: true }));
    expect(reserve("browser")).toBe("560px");
    expect(reserve("assistant")).toContain("400px");
    expect(document.querySelector("style[data-drag-preview]")).toBeNull();
  } finally {
    unmount();
    assistant.dispose();
    browser.dispose();
    setShellSidebarWidth(0);
  }
});

it("shares the page budget with a pending Browser until its live reservation takes over", () => {
  vi.stubGlobal("innerWidth", 1540);
  const terminal = createDock("terminal");
  const browser = createDock("browser", {
    layout: createLayout("right", { minWidth: 380, defaultWidth: 1230 }),
  });
  try {
    setShellSidebarWidth(52, 1230);
    expect(reserve("browser")).toBe("1008px");
    vi.stubGlobal("innerWidth", 1530);
    setShellSidebarWidth(52, 1230);
    expect(reserve("browser")).toBe("998px");
    vi.stubGlobal("innerWidth", 1540);
    setShellSidebarWidth(52, 1230);
    terminal.connect();
    terminal.setOpen(true, false);
    expect(reserve("terminal")).toBe("520px");
    expect(reserve("browser")).toBe("488px");
    browser.connect();
    browser.setOpen(true, false);
    expect(reserve("browser")).toBe("488px");
    expect(reserve("terminal")).toBe("520px");
    terminal.dispose();
    expect(reserve("browser")).toBe("1008px");
  } finally {
    terminal.dispose();
    browser.dispose();
    setShellSidebarWidth(0);
  }
});

it("replaces a disposed Browser's zero reservation on remount and clears a cancelled restore", () => {
  vi.stubGlobal("innerWidth", 1540);
  const browser = createDock("browser");
  try {
    browser.connect();
    browser.setOpen(true, false);
    browser.dispose();
    expect(reserve("browser")).toBe("0px");
    setShellSidebarWidth(52, 1230);
    expect(reserve("browser")).toBe("1008px");
    setShellSidebarWidth(52);
    expect(reserve("browser")).toBe("");
  } finally {
    browser.dispose();
    setShellSidebarWidth(0);
  }
});
