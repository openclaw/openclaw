/* @vitest-environment jsdom */
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createConnectedShellOwner as createShellOwner } from "./app-host-solid.test-support.ts";
import { resetAppHostTestGlobals } from "./app-host.test-support.ts";
import { bootstrapApplication } from "./bootstrap.ts";
import { setNativeControlHost } from "./native-web-chrome.ts";
import {
  handleNavDrawerKeydown,
  NAV_DRAWER_TOGGLE_REGISTRATION,
  visibleNavDrawerToggle,
} from "./navigation-surface.ts";
import { registerRouteElement, RouteElements, type RouteElementEvent } from "./route-elements.ts";

afterEach(resetAppHostTestGlobals);

function keydown(init: KeyboardEventInit) {
  return new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
}

function frameScheduler() {
  let nextId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++nextId;
    frames.set(id, callback);
    return id;
  });
  const cancel = vi.fn((id: number) => frames.delete(id));
  vi.stubGlobal("cancelAnimationFrame", cancel);
  return {
    cancel,
    pending: () => frames.size,
    flush() {
      const batch = [...frames.values()];
      frames.clear();
      batch.forEach((frame) => frame(0));
    },
  };
}

function focusableShell() {
  const shell = createShellOwner();
  document.body.append(shell.element);
  shell.element.innerHTML =
    '<main class="content" tabindex="-1"><textarea></textarea></main><button></button>';
  const trigger = shell.element.querySelector("button")!;
  Object.defineProperty(trigger, "checkVisibility", { value: () => true });
  const composer = shell.element.querySelector("textarea")!;
  const content = shell.element.querySelector("main")!;
  Object.defineProperty(content, "checkVisibility", { value: () => true });
  shell.contentElement = content;
  composer.focus();
  onTestFinished(() => shell.element.remove());
  return { shell, trigger, composer, content };
}

function navigationEvents(mobile = true) {
  const navigation = Object.assign(new EventTarget(), {
    currentEntry: { key: "chat-entry", index: 2, url: window.location.href },
  });
  vi.stubGlobal("navigation", navigation);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: mobile }));
  return {
    navigation,
    attempt({
      index = 1,
      sameDocument = true,
      navigationType = "traverse",
      userInitiated = true,
      cancelable = true,
      prevented = false,
      url = window.location.href,
    } = {}) {
      const event = Object.assign(new Event("navigate", { cancelable }), {
        navigationType,
        userInitiated,
        destination: { index, sameDocument, url },
      });
      if (prevented) {
        event.preventDefault();
      }
      navigation.dispatchEvent(event);
      return event;
    },
  };
}

it.each(["closed", "direct", "shortcut", "new-session"])("restores drawer focus via %s", (via) => {
  const open = via !== "closed";
  const frames = frameScheduler();
  const { shell, trigger, composer } = focusableShell();
  Object.assign(shell, { navDrawerOpen: open, navDrawerTrigger: open ? trigger : null });
  if (via === "new-session") {
    trigger.focus();
    const runtime = bootstrapApplication();
    onTestFinished(() => runtime.stop());
    shell.runtime = runtime;
    vi.spyOn(runtime.context, "navigate").mockImplementation(() => composer.focus());
    shell.shellNavigation.openNewSession("main");
  } else if (via === "shortcut") {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const mac = navigator.platform.startsWith("Mac");
    const event = keydown({ key: "b", code: "KeyB", ctrlKey: !mac, metaKey: mac });
    composer.dispatchEvent(event);
  } else {
    shell.closeNavDrawer({ restoreFocus: true });
  }
  frames.flush();
  expect(document.activeElement).toBe(open && via !== "new-session" ? trigger : composer);
  expect(shell.navDrawerOpen).toBe(false);
});

it("cancels a backward browser traversal without suppressing other listeners", () => {
  const vendor = vi.spyOn(navigator, "vendor", "get").mockReturnValue("Google Inc.");
  onTestFinished(() => vendor.mockRestore());
  const events = navigationEvents();
  const frames = frameScheduler();
  const { shell, trigger } = focusableShell();
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  const observed = vi.fn();
  events.navigation.addEventListener("navigate", observed);

  const event = events.attempt();
  expect(event.defaultPrevented).toBe(true);
  expect(observed).toHaveBeenCalledExactlyOnceWith(event);
  expect(shell.navDrawerOpen).toBe(false);
  expect(frames.pending()).toBe(1);
  frames.flush();
  expect(document.activeElement).toBe(trigger);
  expect(frames.pending()).toBe(0);
  frames.cancel.mockClear();
  events.attempt({ navigationType: "replace" });
  expect(frames.cancel).not.toHaveBeenCalled();
});

it("lets Apple browser Back commit without restoring drawer focus", () => {
  const vendor = vi.spyOn(navigator, "vendor", "get").mockReturnValue("Apple Computer, Inc.");
  onTestFinished(() => vendor.mockRestore());
  const events = navigationEvents();
  const frames = frameScheduler();
  const { shell, trigger, composer } = focusableShell();
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  const observed = vi.fn();
  events.navigation.addEventListener("navigate", observed);

  const event = events.attempt();
  expect(event.defaultPrevented).toBe(false);
  expect(observed).toHaveBeenCalledExactlyOnceWith(event);
  expect(shell.navDrawerOpen).toBe(false);
  expect(frames.pending()).toBe(0);
  frames.flush();
  expect(document.activeElement).toBe(composer);
});

it.each(["push", "replace"])(
  "retains destination focus after a synchronous %s",
  (navigationType) => {
    const events = navigationEvents();
    const frames = frameScheduler();
    const { shell, trigger, content } = focusableShell();
    const runtime = bootstrapApplication();
    onTestFinished(() => runtime.stop());
    shell.runtime = runtime;
    const navigate = vi.spyOn(runtime.context, "navigate").mockImplementation(() => {
      events.attempt({ navigationType });
    });
    Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });

    shell.shellNavigation.navigate("sessions");

    expect(navigate).toHaveBeenCalledExactlyOnceWith("sessions", undefined);
    expect(shell.navDrawerOpen).toBe(false);
    expect(frames.pending()).toBe(1);
    frames.flush();
    expect(document.activeElement).toBe(content);
  },
);

it("keeps destination content focused when its outgoing opener retires", () => {
  const frames = frameScheduler();
  const { shell, trigger, content } = focusableShell();
  const outgoing = document.createElement("section");
  trigger.replaceWith(outgoing);
  outgoing.append(trigger);
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });

  shell.closeNavDrawer({ restoreFocus: "content" });
  frames.flush();
  expect(document.activeElement).toBe(content);
  outgoing.inert = true;
  outgoing.hidden = true;
  outgoing.remove();
  expect(document.activeElement).toBe(content);
});

it("keeps destination focus through a canonical write before the frame", () => {
  const events = navigationEvents();
  const frames = frameScheduler();
  const { shell, trigger, content } = focusableShell();
  const runtime = bootstrapApplication();
  onTestFinished(() => runtime.stop());
  shell.runtime = runtime;
  const source = new URL(window.location.href);
  const destination = new URL("?canonical=1", source);
  let fact: { source: URL; destination: URL } | undefined = { source, destination };
  Object.defineProperty(runtime.context, "canonicalHistoryWrite", { get: () => fact });
  events.navigation.currentEntry.url = source.href;
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  shell.closeNavDrawer({ restoreFocus: "content" });

  events.attempt({ navigationType: "replace", url: destination.href });

  expect(frames.pending()).toBe(1);
  expect(frames.cancel).not.toHaveBeenCalled();
  frames.flush();
  expect(document.activeElement).toBe(content);

  shell.navDrawerOpen = true;
  shell.closeNavDrawer({ restoreFocus: "content" });
  fact = undefined;
  events.attempt({ navigationType: "replace", url: destination.href });
  expect(frames.pending()).toBe(0);
});

it.each(["source", "destination", "push"] as const)(
  "retires pending focus when a continuation mismatches its %s",
  (mismatch) => {
    const events = navigationEvents();
    const frames = frameScheduler();
    const { shell, trigger, composer } = focusableShell();
    const runtime = bootstrapApplication();
    onTestFinished(() => runtime.stop());
    shell.runtime = runtime;
    const source = new URL(window.location.href);
    const destination = new URL("?canonical=1", source);
    Object.defineProperty(runtime.context, "canonicalHistoryWrite", {
      get: () => ({
        source: mismatch === "source" ? new URL("?stale=1", source) : source,
        destination,
      }),
    });
    events.navigation.currentEntry.url = source.href;
    Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
    shell.closeNavDrawer({ restoreFocus: "content" });

    events.attempt({
      navigationType: mismatch === "push" ? "push" : "replace",
      url: mismatch === "destination" ? source.href : destination.href,
    });

    expect(frames.pending()).toBe(0);
    frames.flush();
    expect(document.activeElement).toBe(composer);
  },
);

it("preserves pending drawer focus when a navigation was already vetoed", () => {
  const events = navigationEvents();
  const frames = frameScheduler();
  const { shell, trigger } = focusableShell();
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  shell.closeNavDrawer({ restoreFocus: true });

  events.attempt({ navigationType: "replace", prevented: true });

  expect(frames.pending()).toBe(1);
  expect(frames.cancel).not.toHaveBeenCalled();
  frames.flush();
  expect(document.activeElement).toBe(trigger);
});

it.each([
  { name: "already prevented", prevented: true, remainsOpen: true },
  { name: "same entry", index: 2, remainsOpen: true },
  { name: "cross document", sameDocument: false, remainsOpen: true },
  { name: "push", navigationType: "push", remainsOpen: true },
  { name: "wide layout", mobile: false, remainsOpen: true },
  { name: "native mobile", native: true, remainsOpen: true },
  { name: "noncancelable Back", cancelable: false, remainsOpen: false },
  { name: "script Back", userInitiated: false, remainsOpen: false },
  { name: "Forward", index: 3, remainsOpen: false },
])("preserves the $name navigation contract", (scenario) => {
  const vendor = vi.spyOn(navigator, "vendor", "get").mockReturnValue("Google Inc.");
  onTestFinished(() => vendor.mockRestore());
  const events = navigationEvents(scenario.mobile);
  const frames = frameScheduler();
  const { shell, trigger, composer } = focusableShell();
  if (scenario.native) {
    setNativeControlHost(true);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
    onTestFinished(() => setNativeControlHost(false));
  }
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  const event = events.attempt(scenario);
  expect(event.defaultPrevented).toBe(scenario.prevented === true);
  expect(shell.navDrawerOpen).toBe(scenario.remainsOpen);
  expect(frames.pending()).toBe(0);
  expect(document.activeElement).toBe(composer);
});

it.each(["navigation", "reopen", "disconnect"])("cancels deferred drawer focus on %s", (reason) => {
  const events = navigationEvents();
  const frames = frameScheduler();
  const { shell, trigger, composer } = focusableShell();
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  shell.closeNavDrawer({ restoreFocus: true });
  expect(frames.pending()).toBe(1);
  if (reason === "navigation") {
    events.attempt({ navigationType: "replace" });
  } else if (reason === "reopen") {
    const runtime = bootstrapApplication();
    onTestFinished(() => runtime.stop());
    shell.runtime = runtime;
    vi.spyOn(shell, "initialConnectionPending", "get").mockReturnValue(false);
    shell.toggleNavigationSurface(trigger);
    expect(shell.navDrawerOpen).toBe(true);
  } else {
    shell.disconnect();
    Object.assign(shell, { navDrawerOpen: true });
    expect(events.attempt().defaultPrevented).toBe(false);
    expect(shell.navDrawerOpen).toBe(true);
  }
  expect(frames.pending()).toBe(0);
  frames.flush();
  expect(document.activeElement).toBe(composer);
});

it("preserves newer user focus while a drawer close settles", () => {
  const frames = frameScheduler();
  const { shell, trigger } = focusableShell();
  const next = document.body.appendChild(document.createElement("input"));
  onTestFinished(() => next.remove());
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  shell.closeNavDrawer({ restoreFocus: true });
  next.focus();
  frames.flush();
  expect(document.activeElement).toBe(next);
  expect(shell.navDrawerOpen).toBe(false);
});

it("keeps ordinary drawer dismissal available without the Navigation API", () => {
  vi.stubGlobal("navigation", undefined);
  const frames = frameScheduler();
  const { shell, trigger } = focusableShell();
  Object.assign(shell, { navDrawerOpen: true, navDrawerTrigger: trigger });
  window.dispatchEvent(new PopStateEvent("popstate"));
  expect(shell.navDrawerOpen).toBe(true);
  shell.closeNavDrawer({ restoreFocus: true });
  frames.flush();
  expect(shell.navDrawerOpen).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it("wraps Tab across composed drawer controls using the modal focus order", () => {
  const drawer = Object.assign(document.createElement("nav"), { tabIndex: -1 });
  drawer.innerHTML =
    '<div inert><button id="inert"></button></div><button id="skipped" tabindex="-2"></button><button id="first"></button><div></div>';
  const first = drawer.querySelector<HTMLButtonElement>("#first")!;
  const shadow = drawer.lastElementChild!.attachShadow({ mode: "open" });
  const last = shadow.appendChild(document.createElement("button"));
  for (const button of [...drawer.querySelectorAll("button"), last]) {
    Object.defineProperty(button, "checkVisibility", { value: () => true });
  }
  const host = { navDrawerElement: drawer, closeNavDrawer: vi.fn() };
  drawer.addEventListener("keydown", (event) => handleNavDrawerKeydown(host, event));
  document.body.append(drawer);
  onTestFinished(() => drawer.remove());
  for (const [from, to, shiftKey, root] of [
    [last, first, false, document],
    [first, last, true, shadow],
  ] as const) {
    from.focus();
    const event = keydown({ key: "Tab", shiftKey, composed: true });
    from.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(root.activeElement).toBe(to);
  }
});
it("selects live registered drawer toggles in visible DOM order", () => {
  const root = document.body.appendChild(document.createElement("main"));
  const elements = new RouteElements();
  root.addEventListener("openclaw-route-element", (event) =>
    elements.register(event as RouteElementEvent),
  );
  const topbar = root.appendChild(document.createElement("button"));
  const chat = root.appendChild(document.createElement("button"));
  let topbarVisible = true;
  Object.defineProperty(topbar, "checkVisibility", { value: () => topbarVisible });
  Object.defineProperty(chat, "checkVisibility", { value: () => true });
  const releases = [
    registerRouteElement(chat, NAV_DRAWER_TOGGLE_REGISTRATION),
    registerRouteElement(topbar, NAV_DRAWER_TOGGLE_REGISTRATION),
  ];
  const host = { queryRenderedElements: elements.renderedElements.bind(elements) };
  onTestFinished(() => {
    releases.forEach((release) => release?.());
    root.remove();
  });
  expect(visibleNavDrawerToggle(host)).toBe(topbar);
  topbarVisible = false;
  expect(visibleNavDrawerToggle(host)).toBe(chat);
  chat.remove();
  expect(visibleNavDrawerToggle(host)).toBeUndefined();
});
