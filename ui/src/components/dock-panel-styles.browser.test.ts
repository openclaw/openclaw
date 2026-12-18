import { createRoot, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { shellContentStyle } from "../app/shell-content-style.ts";
import { setShellSidebarWidth } from "../lib/right-dock-width.ts";
import { createDockLayout } from "./dock-layout.ts";
import { assistantPanelLayout, browserPanelLayout } from "./dock-panel-layout.ts";
import { nativeDockPanelCss as dockStyles } from "./dock-panel-styles.ts";
import { shellDockReservationReader, shellDockReservations } from "./dock-reservation-preview.ts";
import assistantStyles from "../styles/assistant-panel.css?inline";
import layoutStyles from "../styles/layout.css?inline";
import browserStyles from "./browser/browser-panel.css?inline";
import desktopStyles from "./desktop/desktop-panel.css?inline";

afterEach(() => document.body.replaceChildren());

it("keeps Home and the browser side by side while dragging either divider", async () => {
  await page.viewport(1600, 900);
  const content = document.createElement("main");
  const shell = document.createElement("div");
  applyShellDockReservations(shell);
  shell.innerHTML = "<style>main { margin-right: var(--shell-dock-reserve-right); }</style>";
  shell.append(content);
  document.body.append(shell);
  const dispose = createRoot((stop) => {
    shellDockReservationReader((side, total) => ({ [`margin-${side}`]: total }))(content);
    return stop;
  });
  const sidebar = { width: 400, minWidth: 360, maxWidth: 480, persist: vi.fn() };
  const common = { notify: () => {}, isAvailable: () => true };
  const home = createDockLayout({
    ...common,
    layout: assistantPanelLayout,
    reservationPrefix: "assistant",
    rightSidebar: () => sidebar,
  });
  const browser = createDockLayout({
    ...common,
    layout: browserPanelLayout,
    reservationPrefix: "browser",
  });
  try {
    home.setDock("bottom", false);
    home.setOpen(true, false);
    browser.setOpen(true, false);
    home.resize(new CustomEvent("resize", { detail: { splitRatio: 0 } }));
    flush();
    expect(getComputedStyle(content).marginRight).toBe("1040px");
    home.finishResize();
    flush();
    expect(getComputedStyle(content).marginRight).toBe("1040px");
    expect(sidebar.persist).toHaveBeenCalledOnce();
    browser.resize(new CustomEvent("resize", { detail: { splitRatio: 1 } }));
    flush();
    expect(getComputedStyle(content).marginRight).toBe("860px");
    browser.finishResize();
    flush();
    expect(getComputedStyle(content).marginRight).toBe("860px");
  } finally {
    browser.dispose();
    home.dispose();
    dispose();
  }
});

function applyShellDockReservations(shell: HTMLElement) {
  for (const [name, value] of Object.entries(shellDockReservations)) {
    shell.style.setProperty(name, value);
  }
}

function applyContentStyle(
  content: HTMLElement,
  state: Partial<Parameters<typeof shellContentStyle>[0]>,
) {
  const styles = shellContentStyle({
    newSession: false,
    mobileNavLayout: false,
    floatingHeader: false,
    nativeWebChrome: false,
    readOnlyConfigNotice: false,
    browserRestoreWidth: 0,
    sessionRoute: false,
    ...state,
  });
  for (const [property, value] of Object.entries(styles)) {
    if (value === undefined) {
      content.style.removeProperty(property);
    } else {
      content.style.setProperty(property, value);
    }
  }
}

it("keeps embedded panels in flow when another panel injects shared dock styles", () => {
  for (const [tag, styles] of [
    ["openclaw-browser-panel", browserStyles],
    ["openclaw-desktop-panel", desktopStyles],
    ["openclaw-terminal-panel", ""],
  ] as const) {
    const host = document.createElement(tag);
    const style = document.createElement("style");
    style.textContent = `${dockStyles}\n${styles}`;
    host.append(style);
    if (tag !== "openclaw-terminal-panel") {
      const panel = document.createElement("section");
      panel.className = "bp bp--embedded";
      host.append(panel);
    }
    document.body.append(host);
  }

  expect(
    [...document.querySelectorAll(".bp--embedded")].map(
      (panel) => getComputedStyle(panel).position,
    ),
  ).toEqual(["relative", "relative"]);
});

it("releases the previous page's right dock before laying out a session", () => {
  const style = document.createElement("style");
  style.textContent = layoutStyles;
  const shell = document.createElement("div");
  shell.className = "shell";
  shell.style.width = "820px";
  shell.style.setProperty("--oc-browser-reserve-right", "380px");
  applyShellDockReservations(shell);
  const content = document.createElement("main");
  content.className = "content";
  shell.append(content);
  document.body.append(style, shell);
  expect(content.offsetWidth).toBe(440);
  shell.classList.add("shell--session");
  applyContentStyle(content, { sessionRoute: true });
  shell.style.setProperty("--oc-browser-reserve-right", "0px");
  expect(content.offsetWidth).toBe(820);
});

it("reserves the restored width immediately until the Browser publishes its own size", () => {
  const style = document.createElement("style");
  style.textContent = layoutStyles;
  const shell = document.createElement("div");
  shell.className = "shell";
  shell.style.width = "1280px";
  applyShellDockReservations(shell);
  shell.style.setProperty("--shell-nav-width", "52px");
  const content = document.createElement("main");
  content.className = "content";
  shell.append(content);
  document.body.append(style, shell);
  expect(content.offsetWidth).toBe(1280);
  applyContentStyle(content, { browserRestoreWidth: 1230 });
  shell.style.setProperty("--oc-browser-reserve-right", "748px");
  expect(content.clientWidth).toBe(480);
  shell.style.setProperty("--oc-browser-reserve-right", "648px");
  expect(content.clientWidth).toBe(580);
});

it("keeps the drawer layout's main frame anchored as Chat takes over the topbar", () => {
  const style = document.createElement("style");
  style.textContent = layoutStyles;
  const shell = document.createElement("div");
  shell.className = "shell shell--mobile-nav shell--chat";
  shell.style.cssText =
    "width:820px;--shell-content-height:930px;--shell-nav-width:0px;--shell-topbar-height:58px;--oc-browser-reserve-right:380px";
  applyShellDockReservations(shell);
  const content = document.createElement("main");
  content.className = "content content--chat content--new-session";
  applyContentStyle(content, {
    newSession: true,
    mobileNavLayout: true,
    browserRestoreWidth: 380,
  });
  shell.append(content);
  document.body.append(style, shell);
  const before = content.getBoundingClientRect();
  expect(content.clientHeight).toBe(872);
  expect(content.clientWidth).toBe(440);
  shell.classList.add("shell--session", "shell--merged-chat-chrome");
  content.classList.remove("content--new-session");
  applyContentStyle(content, { mobileNavLayout: true, sessionRoute: true });
  shell.style.setProperty("--shell-topbar-height", "0px");
  shell.style.setProperty("--oc-browser-reserve-right", "0px");
  expect(content.clientHeight).toBe(930);
  expect(content.clientWidth).toBe(820);
  expect(content.getBoundingClientRect().top).toBe(before.top);
});

it("offsets Home by the same restored Browser width as the page before mount", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1540, 930);
  const style = document.createElement("style");
  style.textContent = layoutStyles + assistantStyles;
  const shell = document.createElement("div");
  shell.className = "shell shell--browser-restore";
  shell.style.cssText = "width:1540px;--shell-nav-width:52px;--oc-assistant-reserve-right:400px";
  applyShellDockReservations(shell);
  const content = document.createElement("main");
  content.className = "content";
  const home = document.createElement("section");
  home.className = "assistant-panel assistant-panel--right";
  home.style.width = "400px";
  shell.append(content, home);
  document.body.append(style, shell);
  try {
    setShellSidebarWidth(52, 608);
    expect(content.clientWidth).toBe(480);
    expect(home.getBoundingClientRect().left).toBe(532);
  } finally {
    setShellSidebarWidth(0);
    await page.viewport(innerWidth, innerHeight);
  }
});
