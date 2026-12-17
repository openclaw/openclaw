import { afterEach, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { readShellView, type ShellViewHost } from "../app/app-shell-view-state.ts";
import { mountShell } from "../app/app-shell-view.test-support.ts";
import { setShellSidebarWidth } from "../lib/right-dock-width.ts";
import { nativeDockPanelCss as dockStyles } from "./dock-panel-styles.ts";
import assistantStyles from "../styles/assistant-panel.css?inline";
import layoutStyles from "../styles/layout.css?inline";
import browserStyles from "./browser/browser-panel.css?inline";
import desktopStyles from "./desktop/desktop-panel.css?inline";

afterEach(() => document.body.replaceChildren());

function applyContentStyle(content: HTMLElement, owner: ShellViewHost) {
  for (const [property, value] of Object.entries(readShellView(owner).contentStyle)) {
    if (value === undefined) {
      content.style.removeProperty(property);
    } else {
      content.style.setProperty(property, value);
    }
  }
}

function saveBrowserWidth(width: number) {
  const key = "openclaw.browser.panel.v1";
  const previous = localStorage.getItem(key);
  localStorage.setItem(key, JSON.stringify({ open: true, dock: "right", width }));
  onTestFinished(() => {
    if (previous === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, previous);
    }
  });
}

function useViewport(width: number, height: number) {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  return page.viewport(width, height);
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

it("releases the previous page's right dock before laying out a session", async () => {
  const { owner } = await mountShell(false);
  const style = document.createElement("style");
  style.textContent = layoutStyles;
  const shell = document.createElement("div");
  shell.className = "shell";
  shell.style.width = "820px";
  shell.style.setProperty("--oc-browser-reserve-right", "380px");
  const content = document.createElement("main");
  content.className = "content";
  shell.append(content);
  document.body.append(style, shell);
  expect(content.offsetWidth).toBe(440);
  shell.classList.add("shell--session");
  applyContentStyle(content, owner);
  shell.style.setProperty("--oc-browser-reserve-right", "0px");
  expect(content.offsetWidth).toBe(820);
});

it("reserves the restored width immediately until the Browser publishes its own size", async () => {
  await useViewport(1280, 930);
  const { owner } = await mountShell(false);
  saveBrowserWidth(1230);
  owner.routeState = { routeId: "new-session" };
  const style = document.createElement("style");
  style.textContent = layoutStyles;
  const shell = document.createElement("div");
  shell.className = "shell";
  shell.style.width = "1280px";
  shell.style.setProperty("--shell-nav-width", "52px");
  const content = document.createElement("main");
  content.className = "content";
  shell.append(content);
  document.body.append(style, shell);
  expect(content.offsetWidth).toBe(1280);
  applyContentStyle(content, owner);
  expect(content.style.transitionProperty).toBe("margin-bottom");
  shell.style.setProperty("--oc-browser-reserve-right", "748px");
  expect(content.clientWidth).toBe(480);
  shell.style.setProperty("--oc-browser-reserve-right", "648px");
  expect(content.clientWidth).toBe(580);
});

it("keeps the drawer layout's main frame anchored as Chat takes over the topbar", async () => {
  await useViewport(820, 930);
  const { owner } = await mountShell(false);
  saveBrowserWidth(380);
  owner.routeState = { routeId: "new-session" };
  const style = document.createElement("style");
  style.textContent = layoutStyles;
  const shell = document.createElement("div");
  shell.className = "shell shell--mobile-nav shell--chat";
  shell.style.cssText =
    "width:820px;--shell-content-height:930px;--shell-nav-width:0px;--shell-topbar-height:58px;--oc-browser-reserve-right:380px";
  const content = document.createElement("main");
  content.className = "content content--chat content--new-session";
  applyContentStyle(content, owner);
  shell.append(content);
  document.body.append(style, shell);
  const before = content.getBoundingClientRect();
  expect(content.clientHeight).toBe(872);
  expect(content.clientWidth).toBe(440);
  shell.classList.add("shell--session", "shell--merged-chat-chrome");
  content.classList.remove("content--new-session");
  owner.routeState = { routeId: "chat" };
  applyContentStyle(content, owner);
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
