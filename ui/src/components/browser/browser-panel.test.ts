import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { stubResizeObserver } from "../../test-helpers/resize-observer.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import "./browser-panel.ts";
import {
  stubBrowserPanelTestStageBounds,
  createBrowserClient,
  createBrowserPanelTestMetrics,
  createBrowserPanelTestTab,
  stubScreenshotMedia,
  openBrowserActions,
  flushBrowserResponses as flush,
  type BrowserRequestEnvelope,
} from "./browser-panel-controller-test-support.ts";
import { browserRequestActions, minted } from "./browser-panel-stream.test-support.ts";
import { screencastFrame, TestScreencastSocket } from "./browser-screencast-test-support.ts";
import {
  bareNameAddress,
  normalizeBrowserUrlDraft,
  resolveBrowserAddressInput,
} from "./browser-url.ts";
import { createBrowserPageClient } from "./test-helpers/browser-page.ts";

type Panel = HTMLElementTagNameMap["openclaw-browser-panel"];
function persistedDock() {
  localStorage.setItem(
    "openclaw.browser.panel.v1",
    JSON.stringify({ open: true, dock: "right", height: 420, width: 560 }),
  );
}
function mountPanel(properties: Partial<Panel> = {}) {
  const panel = document.createElement("openclaw-browser-panel");
  Object.assign(panel, { available: true, embedded: true, presented: true }, properties);
  const mounted = mountSolid(() => panel);
  return { panel, mounted };
}
function toggle(panel: Panel, detail: { open: boolean; newTab?: boolean; url?: string }) {
  panel.handleToggleRequest(new CustomEvent("openclaw:browser-toggle", { detail }));
}
async function annotate(panel: Panel) {
  (await openBrowserActions(panel))
    .querySelector<HTMLElement>('[role="menuitem"][aria-label="Annotate page"]')!
    .click();
  await panel.updateComplete;
}
function attachAnnotationOverlay(panel: HTMLElement) {
  const stage = panel.querySelector<HTMLElement>(".bp-stage")!;
  stubBrowserPanelTestStageBounds(stage);
  const overlay = stage.querySelector("canvas")!;
  const capturedPointers = new Set<number>();
  overlay.setPointerCapture = vi.fn((pointerId) => capturedPointers.add(pointerId));
  overlay.hasPointerCapture = vi.fn((pointerId) => capturedPointers.has(pointerId));
  overlay.releasePointerCapture = vi.fn((pointerId) => capturedPointers.delete(pointerId));

  const dispatchPointer = (
    type: "pointerdown" | "pointermove" | "pointerup",
    clientX: number,
    clientY: number,
  ) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
    Object.defineProperty(event, "pointerId", { configurable: true, value: 7 });
    overlay.dispatchEvent(event);
  };
  return { capturedPointers, dispatchPointer };
}

describe("Browser panel", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("innerWidth", 1440);
    stubResizeObserver();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it("rejects empty and non-http(s) inputs", () => {
    expect(normalizeBrowserUrlDraft("   ")).toBeNull();
    expect(normalizeBrowserUrlDraft("javascript:alert(1)")).toBeNull();
    expect(normalizeBrowserUrlDraft("file:///etc/passwd")).toBeNull();
  });

  it("searches address-bar text that is not an address", () => {
    const search = "https://www.google.com/search?q=";
    expect(resolveBrowserAddressInput(" openclaw browser panel ")).toBe(
      `${search}openclaw+browser+panel`,
    );
    expect(resolveBrowserAddressInput("openclaw")).toBe(`${search}openclaw`);
    expect(resolveBrowserAddressInput("note: buy milk")).toBe(`${search}note%3A+buy+milk`);
    expect(resolveBrowserAddressInput("example.com")).toBe("https://example.com/");
    expect(resolveBrowserAddressInput("localhost:3000/app")).toBe("https://localhost:3000/app");
    expect(resolveBrowserAddressInput("localhost")).toBe("https://localhost/");
    expect(resolveBrowserAddressInput("devbox:8080")).toBe("https://devbox:8080/");
    expect(resolveBrowserAddressInput("http://127.0.0.1:5173/")).toBe("http://127.0.0.1:5173/");
    expect(resolveBrowserAddressInput("[::1]:3000")).toBe("https://[::1]:3000/");
    expect(resolveBrowserAddressInput("javascript:alert(1)")).toBeNull();
    expect(resolveBrowserAddressInput("   ")).toBeNull();
  });

  it("offers the old address only for bare names that now search", () => {
    expect(bareNameAddress("devbox")).toBe("https://devbox/");
    expect(bareNameAddress("devbox/wiki")).toBe("https://devbox/wiki");
    expect(bareNameAddress("example.com")).toBeNull();
    expect(bareNameAddress("devbox:8080")).toBeNull();
    expect(bareNameAddress("openclaw docs")).toBeNull();
    expect(bareNameAddress("javascript:alert(1)")).toBeNull();
  });

  it("keeps opening addresses whose path or query has spaces, or an explicit default port", () => {
    expect(resolveBrowserAddressInput("https://example.com/a b")).toBe("https://example.com/a%20b");
    expect(resolveBrowserAddressInput("example.com/a b")).toBe("https://example.com/a%20b");
    expect(resolveBrowserAddressInput("example.com/find?q=a b")).toBe(
      "https://example.com/find?q=a%20b",
    );
    expect(resolveBrowserAddressInput("localhost:3000/a b")).toBe("https://localhost:3000/a%20b");
    expect(resolveBrowserAddressInput("devbox:443")).toBe("https://devbox/");
    expect(resolveBrowserAddressInput("devbox:443/a")).toBe("https://devbox/a");
  });

  it("restores persisted open state when a mounted tag upgrades lazily", async () => {
    persistedDock();
    const tagName = `test-lazy-browser-panel-${crypto.randomUUID()}`;
    const element = document.createElement(tagName) as HTMLElement & { available: boolean };
    element.available = true;
    mountSolid(() => element);

    const BrowserPanel = customElements.get("openclaw-browser-panel");
    if (!BrowserPanel) {
      throw new Error("expected browser panel registration");
    }
    class LazyUpgradeBrowserPanel extends BrowserPanel {}
    customElements.define(tagName, LazyUpgradeBrowserPanel);
    const panel = element as unknown as HTMLElement & {
      browserPanelIsOpen(): boolean;
      updateComplete: Promise<unknown>;
    };
    await panel.updateComplete;
    expect(panel.browserPanelIsOpen()).toBe(true);
  });

  it("keeps initial browser failure details collapsed beside the recovery action", async () => {
    const { panel } = mountPanel({
      client: createBrowserClient(async () => {
        throw new Error("Synthetic initial browser failure");
      }).client,
    });
    await waitForSolid(() =>
      expect(panel.querySelector(".empty-state__description")?.textContent).toBe(
        "Couldn’t complete the browser action. Try again.",
      ),
    );
    const details = panel.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("Synthetic initial browser failure");
    expect(panel.querySelector(".empty-state__title")?.textContent).toBe(
      "Couldn’t load the browser view",
    );
    expect(panel.querySelector(".empty-state button")?.textContent).toContain("Refresh");
  });

  it("requires release before handback and cancels when the tab disappears", async () => {
    stubScreenshotMedia();
    const account = createBrowserPanelTestTab("account", "https://example.test/a", "Account");
    const other = createBrowserPanelTestTab("other", "https://example.test/b", "Other");
    const tab = { target: "host" as const, profile: "openclaw", targetId: account.targetId };
    vi.stubGlobal("WebSocket", function (url: string) {
      const socket = new TestScreencastSocket(url);
      queueMicrotask(() => {
        socket.receive(JSON.stringify({ type: "ready", ...account }));
        socket.receive(screencastFrame(account.url));
      });
      return socket;
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-frame");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let held = true;
    let pending = true;
    let tabs = [account, other];
    const { client } = createBrowserClient(
      async ({ method, path, query }) => {
        if (path === "/tabs") {
          return { running: true, tabs };
        }
        if (path === "/screencast") {
          return { ...minted, targetId: account.targetId, url: account.url };
        }
        if (path === "/control") {
          if (method === "DELETE") {
            held = false;
          }
          return {
            available: true,
            controlled: held,
            byYou: held,
            login: pending ? { id: "request", tab } : undefined,
          };
        }
        if (path === "/login" && method === "DELETE") {
          pending = false;
          return { ok: true };
        }
        const selected = query?.targetId === "other" ? other : account;
        return path === "/screenshot"
          ? { path: "/fresh.png", targetId: selected.targetId, url: selected.url }
          : createBrowserPanelTestMetrics(selected.url);
      },
      { screencast: true },
    );
    const { panel, mounted } = mountPanel({
      client,
      sessionKey: "agent:main:chat",
      preferredTab: { tab, revision: "1" },
    });
    const button = (name: string) => mounted.getByRole("button", { name });
    const handback = () => button("I’m done");
    await waitForSolid(() => expect(button("Release control")).toBeTruthy());
    expect(handback().hasAttribute("disabled")).toBe(true);
    button("Release control").click();
    await waitForSolid(() => expect(handback().hasAttribute("disabled")).toBe(false));
    expect(pending).toBe(true);
    panel.selectHostedTab("other");
    await waitForSolid(() => expect(panel.activeHostedTabId).toBe("other"));
    panel.presented = false;
    await panel.updateComplete;
    tabs = [other];
    panel.presented = true;
    await waitForSolid(() => expect(button("Cancel")).toBeTruthy());
    expect(mounted.queryByRole("button", { name: "I’m done" })).toBeNull();
    button("Cancel").click();
    await waitForSolid(() => expect(pending).toBe(false));
  });

  it("shows an unconfirmed Take control reply in the Browser alert details", async () => {
    stubScreenshotMedia();
    const url = "https://example.test/page";
    const { client } = createBrowserClient(async ({ method, path }) => {
      switch (path) {
        case "/tabs":
          return { running: true, tabs: [createBrowserPanelTestTab("tab-a", url, "Page")] };
        case "/screenshot":
          return { path: "/fresh.png", targetId: "raw-tab-a", url };
        case "/act":
          return createBrowserPanelTestMetrics(url, "Page");
        case "/control":
          return method === "GET"
            ? { available: true, controlled: false, byYou: false }
            : { available: true, controlled: true };
        default:
          throw new Error(`Unexpected browser route: ${path}`);
      }
    });
    const { panel, mounted } = mountPanel({ client });
    await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
    mounted.getByRole("button", { name: "Take control" }).click();
    await waitForSolid(() =>
      expect(mounted.getByRole("alert").querySelector("details")?.textContent).toContain(
        "Couldn’t confirm who has control of the browser.",
      ),
    );
  });

  it("renders async page loads and retains the page and focus through successful and failed refreshes", async () => {
    stubScreenshotMedia();
    const response = createDeferred<unknown>();
    let refreshed = false;
    let tabsReply = response.promise;
    const url = "https://example.test/page";
    const client = createBrowserClient(async (envelope) => {
      if (envelope.path === "/tabs") {
        return tabsReply;
      }
      if (envelope.path === "/screenshot") {
        return { path: refreshed ? "/fresh.png" : "/old.png", targetId: "raw-tab-a", url };
      }
      if (envelope.path === "/act") {
        return createBrowserPanelTestMetrics(url, refreshed ? "Updated page" : "First page");
      }
      throw new Error(`Unexpected browser route: ${envelope.path}`);
    }).client;
    const { panel } = mountPanel({ client });
    await waitForSolid(() => {
      expect(panel.querySelector("openclaw-panel-loading-skeleton")).not.toBeNull();
      expect(panel.querySelector(".bp-viewport")?.getAttribute("aria-busy")).toBe("true");
    });

    response.resolve({
      running: true,
      tabs: [createBrowserPanelTestTab("tab-a", url, "First page")],
    });
    await waitForSolid(() => {
      expect(panel.querySelector("openclaw-panel-loading-skeleton")).toBeNull();
      expect(panel.querySelector(".bp-shot")?.getAttribute("alt")).toBe("First page");
    });
    const stage = panel.querySelector(".bp-stage");
    const image = panel.querySelector(".bp-shot");
    const input = panel.querySelector(".bp-input");
    const previousSource = image?.getAttribute("src");
    refreshed = true;
    toggle(panel, { open: true });
    await waitForSolid(() => {
      expect(image?.getAttribute("src")).not.toBe(previousSource);
      expect(image?.getAttribute("alt")).toBe("Updated page");
    });
    expect(panel.querySelector(".bp-stage")).toBe(stage);
    expect(panel.querySelector(".bp-shot")).toBe(image);
    expect(panel.querySelector(".bp-input")).toBe(input);

    const failure = createDeferred<unknown>();
    tabsReply = failure.promise;
    const preview = panel.querySelector(".bp-shot");

    panel.querySelector<HTMLTextAreaElement>(".bp-input")?.focus();
    toggle(panel, { open: true });
    await panel.updateComplete;

    expect(panel.querySelector(".bp-shot")).toBe(preview);
    expect(panel.querySelector("openclaw-panel-loading-skeleton")).toBeNull();
    const reload = panel.querySelector('button[aria-label="Reload"]');
    expect(reload?.getAttribute("aria-busy")).toBe("true");
    expect(panel.querySelector(".bp-viewport")?.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(input);

    failure.reject(new Error("Refresh connection interrupted"));
    await waitForSolid(() => expect(reload?.getAttribute("aria-busy")).not.toBe("true"));

    expect(panel.querySelector("openclaw-panel-loading-skeleton")).toBeNull();
    expect(panel.querySelector(".bp-shot")).toBe(preview);
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(
      "Refresh connection interrupted",
    );
  });

  it("withdraws the open Browser reservation when the same panel becomes embedded", async () => {
    persistedDock();
    const { panel } = mountPanel({ embedded: false });
    await panel.updateComplete;
    const reserve = () =>
      document.documentElement.style.getPropertyValue("--oc-browser-reserve-right");
    expect(reserve()).toBe("560px");
    panel.embedded = true;
    await panel.updateComplete;
    expect(reserve()).toBe("0px");
    panel.embedded = false;
    await panel.updateComplete;
    expect(reserve()).toBe("560px");
  });

  it("keeps an open dock's reservation while an embedded panel renders and unmounts", async () => {
    persistedDock();
    const dock = document.createElement("openclaw-browser-panel");
    const embedded = document.createElement("openclaw-browser-panel");
    embedded.setAttribute("embedded", "");
    dock.available = embedded.available = true;
    mountSolid(() => [dock, embedded]);
    await Promise.all([dock.updateComplete, embedded.updateComplete]);
    const reservation = () =>
      document.documentElement.style.getPropertyValue("--oc-browser-reserve-right");
    expect(reservation()).toBe("560px");

    embedded.presented = true;
    await embedded.updateComplete;
    expect(reservation()).toBe("560px");
    embedded.remove();
    expect(reservation()).toBe("560px");

    toggle(dock, { open: false });
    expect(reservation()).toBe("0px");
  });

  it.each([false, true])(
    "restores a suppressed dock only once available: %s",
    async (available) => {
      persistedDock();
      const gateway = createBrowserClient(async () => ({}));
      const { panel } = mountPanel({
        embedded: false,
        presented: false,
        suppressed: true,
        available,
        client: gateway.client,
      });
      await panel.updateComplete;
      await Promise.resolve();
      expect(panel.browserPanelIsOpen()).toBe(false);
      expect(gateway.request).not.toHaveBeenCalled();
      panel.suppressed = false;
      if (!available) {
        await panel.updateComplete;
        expect(panel.browserPanelIsOpen()).toBe(false);
        panel.available = true;
      }
      await waitForSolid(() => expect(panel.browserPanelIsOpen()).toBe(true));
    },
  );

  it("undoes one annotation and clears the rest across retained panel updates", async () => {
    stubScreenshotMedia();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { panel } = mountPanel({ client: createBrowserPageClient("target-1").client });
    await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
    await annotate(panel);
    const buttons = [...panel.querySelectorAll<HTMLButtonElement>(".bp-annotatebar button")];
    const undo = buttons[0]!;
    const clear = buttons[1]!;
    const { dispatchPointer } = attachAnnotationOverlay(panel);
    expect(undo.disabled).toBe(true);
    expect(clear.disabled).toBe(true);
    for (const x of [10, 30]) {
      dispatchPointer("pointerdown", x, 20);
      dispatchPointer("pointermove", x + 10, 40);
      dispatchPointer("pointerup", x + 10, 40);
    }
    await panel.updateComplete;
    expect(undo.disabled).toBe(false);
    expect(clear.disabled).toBe(false);
    panel.tabsInHeader = true;
    await panel.updateComplete;
    expect([...panel.querySelectorAll(".bp-annotatebar button")]).toEqual(buttons);
    undo.click();
    await panel.updateComplete;
    expect(undo.disabled).toBe(false);
    expect(clear.disabled).toBe(false);
    clear.click();
    await panel.updateComplete;
    expect(undo.disabled).toBe(true);
    expect(clear.disabled).toBe(true);
  });

  it.each(["close", "suppress", "disconnect"] as const)(
    "ends an active annotation gesture on panel %s",
    async (transition) => {
      persistedDock();
      stubScreenshotMedia();
      const paint = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
      const { panel } = mountPanel({
        embedded: false,
        presented: false,
        client: createBrowserPageClient("target-1").client,
      });
      await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
      await annotate(panel);
      const { capturedPointers, dispatchPointer } = attachAnnotationOverlay(panel);
      dispatchPointer("pointerdown", 10, 20);
      expect(capturedPointers.has(7)).toBe(true);

      if (transition === "close") {
        toggle(panel, { open: false });
      } else if (transition === "suppress") {
        panel.suppressed = true;
        await panel.updateComplete;
      } else {
        panel.remove();
        await waitForSolid(() => expect(capturedPointers.has(7)).toBe(false));
      }

      expect(capturedPointers.has(7)).toBe(false);
      paint.mockClear();
      dispatchPointer("pointermove", 30, 40);
      expect(paint).not.toHaveBeenCalled();
    },
  );

  it("settles a pending render when the panel is disposed", async () => {
    const { panel, mounted } = mountPanel();
    await panel.updateComplete;
    panel.tabsInHeader = true;
    const pending = panel.updateComplete;
    mounted.unmount();
    await expect(pending).resolves.toBe(false);
  });

  it.each([
    [undefined, "about:blank"],
    ["", "about:blank"],
    ["   ", "about:blank"],
    [" example.test ", "https://example.test/"],
  ])("opens the requested new tab for URL %j", async (url, expected) => {
    stubScreenshotMedia();
    const { client, request } = createBrowserPageClient("target-1");
    const { panel } = mountPanel({ client });
    await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
    toggle(panel, { open: true, newTab: true, url });
    expect(request).toHaveBeenCalledWith(
      "browser.request",
      expect.objectContaining({
        path: "/tabs/open",
        body: { url: expected },
      }),
    );
  });

  it("keeps an explicitly reselected parent in front while a new tab opens", async () => {
    stubScreenshotMedia();
    const parent = createBrowserPanelTestTab("parent", "https://example.test/parent", "Parent");
    const blank = createBrowserPanelTestTab("blank", "about:blank", "");
    const opening = createDeferred<typeof blank>();
    const tabs = [parent];
    const { client } = createBrowserClient(async ({ path, body }) => {
      if (path === "/tabs/open") {
        const tab = await opening.promise;
        tabs.push(tab);
        return tab;
      }
      if (path === "/tabs") {
        return { running: true, tabs: [...tabs] };
      }
      const tab = tabs.find((entry) => entry.tabId === body?.targetId) ?? parent;
      if (path === "/screenshot") {
        return { path: "/fresh.png", targetId: tab.targetId, url: tab.url };
      }
      if (path === "/act") {
        return createBrowserPanelTestMetrics(tab.url, tab.title);
      }
      return { ok: true };
    });
    const { panel } = mountPanel({ client, tabsInHeader: false });
    await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
    toggle(panel, { open: true, newTab: true });
    panel.querySelector<HTMLButtonElement>('[data-tab-value="parent"]')!.click();
    opening.resolve(blank);
    await waitForSolid(() => expect(panel.hostedTabs).toHaveLength(2));
    expect(panel.activeHostedTabId).toBe("parent");
    expect(panel.querySelector<HTMLInputElement>(".bp-url")!.value).toBe(parent.url);
  });

  it("opens a requested sign-in after leaving a new tab draft in an empty panel", async () => {
    stubScreenshotMedia();
    const account = createBrowserPanelTestTab("account", "https://example.test/account", "Account");
    const tab = { target: "host" as const, profile: "openclaw", targetId: account.targetId };
    let requested = false;
    const { client } = createBrowserClient(async ({ path }) => {
      if (path === "/tabs") {
        return { running: true, tabs: requested ? [account] : [] };
      }
      if (path === "/control" || path === "/login") {
        return { available: true, login: requested ? { id: "request", tab } : null };
      }
      return path === "/screenshot"
        ? { path: "/fresh.png", targetId: account.targetId, url: account.url }
        : createBrowserPanelTestMetrics(account.url);
    });
    const { panel, mounted } = mountPanel({ client, sessionKey: "agent:main:chat" });
    await panel.updateComplete;
    await flush();
    toggle(panel, { open: true, newTab: true });
    await panel.updateComplete;
    await Promise.resolve();
    const address = panel.querySelector<HTMLInputElement>(".bp-url")!;
    expect(document.activeElement).toBe(address);
    address.blur();
    requested = true;
    toggle(panel, { open: true });
    await waitForSolid(() =>
      expect(mounted.getByRole("button", { name: "I’m done" })).toBeTruthy(),
    );
    expect(panel.activeHostedTabId).toBe("account");
  });

  it("directs disabled element inspection to page annotation", async () => {
    stubScreenshotMedia();
    const { client, request } = createBrowserPageClient("target-1");
    const { panel } = mountPanel({ client });
    await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
    const { dispatchPointer } = attachAnnotationOverlay(panel);
    const inspect = async () =>
      (await openBrowserActions(panel)).querySelector<HTMLButtonElement>(
        '[role="menuitem"][aria-label="Inspect element"]',
      )!;

    const available = await inspect();
    expect(available.disabled).toBe(false);
    expect(available.title).toBe("Inspect element");
    available.click();
    await waitForSolid(() => expect(panel.querySelector(".bp-overlay--inspect")).not.toBeNull());
    request.mockRejectedValueOnce(
      new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Synthetic evaluation rejection",
        details: { code: "ACT_EVALUATE_DISABLED" },
      }),
    );
    dispatchPointer("pointermove", 10, 20);
    await waitForSolid(() => expect(panel.querySelector(".bp-overlay--inspect")).toBeNull());

    const disabled = await inspect();
    const copy =
      "Element inspection is turned off in OpenClaw. Use Annotate page to mark an area instead.";
    expect({
      alert: panel.querySelector('.bp-note--error[role="alert"]')?.textContent,
      title: disabled.title,
      label: disabled.textContent,
      disabled: disabled.disabled,
    }).toEqual({ alert: copy, title: copy, label: "Inspect element", disabled: true });
    await annotate(panel);
    await waitForSolid(() => expect(panel.querySelector(".bp-annotatebar")).not.toBeNull());
  });

  describe("text entry", () => {
    function paste(text: string, types = ["text/plain"]) {
      const event = new Event("paste", { bubbles: true, composed: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          types,
          getData: (type: string) => (type === "text/plain" ? text : "<b>ignored</b>"),
        },
      });
      return event;
    }

    function sendInput(
      input: HTMLTextAreaElement,
      type: "beforeinput" | "input",
      inputType: string,
      data: string | null = null,
      options: InputEventInit = {},
    ) {
      return input.dispatchEvent(
        new InputEvent(type, {
          inputType,
          data,
          bubbles: true,
          cancelable: type === "beforeinput",
          ...options,
        }),
      );
    }

    function key(input: HTMLTextAreaElement, options: KeyboardEventInit) {
      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...options }));
    }
    async function action(panel: HTMLElement, label: string) {
      return (await openBrowserActions(panel)).querySelector<HTMLElement>(
        `[role="menuitem"][aria-label="${label}"]`,
      )!;
    }

    beforeEach(() => vi.useFakeTimers());

    async function mountForm({ evaluateDisabled = false, clickable = false } = {}) {
      stubScreenshotMedia();
      const request = vi.fn(
        async (_method: string, _params?: BrowserRequestEnvelope): Promise<unknown> => ({
          ok: true,
        }),
      );
      const url = "https://example.test/page";
      const gateway = createBrowserClient(async (envelope) => {
        if (envelope.path === "/tabs") {
          return {
            running: true,
            tabs: [
              createBrowserPanelTestTab("form-tab", url, "Form"),
              createBrowserPanelTestTab("previous-tab", url, "Other"),
            ],
          };
        }
        if (envelope.path === "/screenshot") {
          return { path: "/fresh.png", targetId: envelope.body?.targetId, url };
        }
        if (envelope.path === "/act" && envelope.body?.kind === "evaluate") {
          if (evaluateDisabled) {
            throw new GatewayRequestError({
              code: "UNAVAILABLE",
              message: "Evaluation disabled",
              details: { code: "ACT_EVALUATE_DISABLED" },
            });
          }
          return createBrowserPanelTestMetrics(url, "Form");
        }
        if (envelope.path === "/tabs/focus") {
          return { ok: true };
        }
        if (envelope.path === "/control") {
          return { available: false, controlled: false, byYou: false };
        }
        return request("browser.request", envelope);
      });
      const { panel } = mountPanel({
        client: gateway.client,
        preferredTab: {
          tab: { profile: "work", target: "node", node: "browser-node", targetId: "form-tab" },
          revision: "initial",
        },
      });
      await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
      const input = panel.querySelector<HTMLTextAreaElement>(".bp-input")!;
      if (clickable) {
        vi.spyOn(panel.querySelector(".bp-stage")!, "getBoundingClientRect").mockReturnValue(
          new DOMRect(0, 0, 100, 100),
        );
      }
      return {
        panel,
        request,
        input,
        actions: () => request.mock.calls.flatMap(([, p]) => browserRequestActions(p)),
      };
    }

    it("selects a visible dropdown option without clicking through the preview", async () => {
      const { panel, input, request } = await mountForm({ clickable: true });
      request.mockResolvedValueOnce({
        sent: 1,
        selectMenu: {
          id: "month",
          options: [
            { index: 0, label: "Choose month", selected: true },
            { index: 1, label: "May" },
          ],
        },
      });
      input.click();
      await waitForSolid(() =>
        expect(
          panel.querySelector<HTMLSelectElement>("select[size]")?.options[1]?.textContent,
        ).toBe("May"),
      );
      const list = panel.querySelector<HTMLSelectElement>("select[size]")!;
      list.value = "1";
      list.options[1]!.click();
      await flush();
      expect(
        request.mock.calls
          .filter(([, envelope]) => envelope?.path === "/operator/input")
          .map(([, envelope]) => envelope?.body?.inputs),
      ).toEqual([
        [{ kind: "clickCoords", x: 0, y: 0 }],
        [{ kind: "selectOption", menuId: "month", index: 1 }],
      ]);
    });

    it("lets Tab leave the picker and dismisses Chrome's menu when focus moves", async () => {
      const { panel, input, request } = await mountForm({ clickable: true });
      request.mockResolvedValueOnce({
        sent: 1,
        selectMenu: {
          id: "month",
          options: [{ index: 0, label: "May", selected: true }],
        },
      });
      input.click();
      await waitForSolid(() => expect(panel.querySelector("select[size]")).not.toBeNull());
      const list = panel.querySelector<HTMLSelectElement>("select[size]")!;
      const tab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      expect(list.dispatchEvent(tab)).toBe(true);
      const next = panel.querySelector<HTMLInputElement>(".bp-url")!;
      next.focus();
      await waitForSolid(() => expect(panel.querySelector("select[size]")).toBeNull());
      expect(document.activeElement).toBe(next);
      expect(request).toHaveBeenCalledWith(
        "browser.request",
        expect.objectContaining({
          path: "/operator/input",
          body: {
            targetId: "form-tab",
            inputs: [{ kind: "selectOption", menuId: "month", index: null }],
          },
        }),
      );
    });

    it.each([
      { outcome: "accepted", text: "  hello 🦞\n世界 <b>text</b>\t  " },
      { outcome: "failed", text: "synthetic password" },
      { outcome: "fallback failed", text: "synthetic fallback password" },
      { outcome: "fallback refused", text: "synthetic unsupported password" },
    ])("consumes paste and redacts $outcome errors", async ({ outcome, text }) => {
      const { panel, request } = await mountForm({ evaluateDisabled: true });
      expect((await action(panel, "Inspect element")).getAttribute("aria-disabled")).toBe("true");
      const fallback = outcome === "fallback failed" || outcome === "fallback refused";
      if (fallback) {
        request.mockRejectedValueOnce(unsupported());
      }
      if (outcome === "fallback refused") {
        const message = `Unsupported insertText: ${text}`;
        request.mockRejectedValueOnce(
          new GatewayRequestError({
            code: "UNAVAILABLE",
            message,
            details: { code: "ACT_EXISTING_SESSION_UNSUPPORTED", error: message },
          }),
        );
      } else if (outcome !== "accepted") {
        request.mockRejectedValueOnce(new Error(`ACT_EXISTING_SESSION_UNSUPPORTED: ${text}`));
      }
      const event = paste(text, ["text/plain", "text/html"]);
      const bubbled = vi.fn();
      panel.addEventListener("paste", bubbled);
      panel.querySelector(".bp-viewport")!.dispatchEvent(event);
      await flush();

      expect(event.defaultPrevented).toBe(true);
      expect(bubbled).not.toHaveBeenCalled();
      const sent = {
        method: "POST",
        path: "/operator/input",
        target: "node",
        node: "browser-node",
        query: { operatorInput: true, profile: "work" },
        body: { targetId: "form-tab", inputs: [{ kind: "insertText", text }] },
      };
      expect(request).toHaveBeenNthCalledWith(1, "browser.request", sent);
      if (fallback) {
        expect(request).toHaveBeenNthCalledWith(2, "browser.request", {
          ...sent,
          path: "/act",
          body: { targetId: "form-tab", kind: "insertText", text },
        });
      }
      expect(request).toHaveBeenCalledTimes(fallback ? 2 : 1);
      await panel.updateComplete;
      if (outcome === "accepted") {
        expect(panel.querySelector('[role="alert"]')).toBeNull();
      } else {
        const alert = await waitForSolid(() => {
          const notice = panel.querySelector('[role="alert"]');
          expect(notice).not.toBeNull();
          return notice;
        });
        expect(alert?.firstElementChild?.textContent).toBe(
          outcome === "fallback refused"
            ? "This browser doesn’t support inserting text this way. Use a browser managed by OpenClaw instead."
            : "OpenClaw couldn’t confirm the text reached the page. Check the field before entering it again.",
        );
        expect(alert?.querySelector("details")?.open).toBe(false);
        expect(alert?.querySelector("details code")?.textContent).toBe(
          outcome === "fallback refused"
            ? "No text was inserted by this action."
            : "The text may already be in the field, even if the preview looks empty.",
        );
        expect(panel.textContent).not.toContain(text);
      }
    });

    it("forwards soft-keyboard text and editing without printable keydown events", async () => {
      const { input, actions } = await mountForm();
      for (const [inputType, data] of [
        ["insertText", "hello 🦞"],
        ["deleteContentBackward", null],
        ["insertLineBreak", null],
      ]) {
        key(input, { key: "Unidentified", keyCode: 229 });
        sendInput(input, "beforeinput", inputType!, data);
        await flush();
      }
      expect(actions()).toMatchObject([
        { kind: "insertText", targetId: "form-tab", text: "hello 🦞" },
        { kind: "press", targetId: "form-tab", key: "Backspace" },
        { kind: "press", targetId: "form-tab", key: "Enter" },
      ]);
      expect(input.value).toBe("");
    });

    it("sends every delete from Android keyboards that skip an empty field", async () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
      const { input, actions } = await mountForm();
      const pressDelete = async (characters = 1) => {
        const caret = input.selectionStart;
        for (let left = Math.min(characters, caret); left > 0; left -= 1) {
          if (sendInput(input, "beforeinput", "deleteContentBackward")) {
            input.setRangeText("", input.selectionStart - 1, input.selectionStart, "end");
            sendInput(input, "input", "deleteContentBackward");
          }
          await flush();
        }
        expect(input.selectionStart).not.toBe(caret);
      };
      await pressDelete();
      sendInput(input, "beforeinput", "insertText", "hi", { cancelable: false });
      input.setRangeText("hi", input.selectionStart, input.selectionEnd, "end");
      sendInput(input, "input", "insertText");
      await flush();
      await pressDelete();
      await pressDelete(2);
      await pressDelete(2);
      expect(actions()).toMatchObject([
        { kind: "press", key: "Backspace" },
        { kind: "insertText", text: "hi" },
        ...Array.from({ length: 5 }, () => ({ kind: "press", key: "Backspace" })),
      ]);
    });

    it.each(["Android", "X11; Linux x86_64"])(
      "keeps zero-width spaces that belong to inserted text on %s",
      async (userAgent) => {
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
        const { input, actions } = await mountForm();
        const insertAt = async (start: number, end: number) => {
          input.setSelectionRange(start, end);
          sendInput(input, "beforeinput", "insertFromPaste", null, { cancelable: false });
          input.setRangeText("a\u200bb", start, end, "end");
          sendInput(input, "input", "insertFromPaste");
          await flush();
        };
        const { length } = input.value;
        await insertAt(length, length);
        await insertAt(Math.floor(length / 2), Math.floor(length / 2));
        await insertAt(0, length);
        const inserted = { kind: "insertText", text: "a\u200bb" };
        expect(actions()).toMatchObject([inserted, inserted, inserted]);
      },
    );

    it.each(["copy", "cut"])("leaves the clipboard alone on %s", async (type) => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
      const { input } = await mountForm();
      input.select();
      const event = new Event(type, { bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });

    it("keeps the word an Android keyboard is composing when the panel updates", async () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android");
      const { panel, input, actions } = await mountForm();
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.setRangeText("hel", input.selectionStart, input.selectionEnd, "end");
      const composing = input.value;
      panel.mobilePresentation = true;
      await flush();
      expect(input.value).toBe(composing);
      input.dispatchEvent(new CompositionEvent("compositionend", { data: "help", bubbles: true }));
      await flush();
      expect(actions()).toMatchObject([{ kind: "insertText", text: "help" }]);
    });

    it("does not append a local autocorrection to text already sent remotely", async () => {
      const { panel, request, input } = await mountForm();
      sendInput(input, "beforeinput", "insertText", "teh");
      await flush();
      input.value = "the";
      sendInput(input, "input", "insertReplacementText", "the");
      await flush();
      await panel.updateComplete;
      expect(request).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("");
      expect(input.getAttribute("autocorrect")).toBe("off");
      expect(panel.querySelector('[role="status"]')?.textContent).toContain(
        "Edit the text directly",
      );
    });

    it.each(["committed", "route changed", "capture mode"])("commits IME: %s", async (outcome) => {
      const { panel, request, input, actions } = await mountForm();
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      key(input, { key: "a", isComposing: true });
      input.value = "に";
      sendInput(input, "input", "insertCompositionText", "に", { isComposing: true });
      expect(input.value).toBe("に");
      expect(request).not.toHaveBeenCalled();
      if (outcome === "route changed") {
        panel.sessionKey = "replacement-session";
        panel.handleToggleRequest(
          new CustomEvent("openclaw:browser-toggle", { detail: { open: false } }),
        );
      } else if (outcome === "capture mode") {
        (await action(panel, "Annotate page")).click();
      }
      input.value = "日本語";
      input.dispatchEvent(
        new CompositionEvent("compositionend", { data: "日本語", bubbles: true }),
      );
      sendInput(input, "beforeinput", "insertFromComposition", "日本語");
      sendInput(input, "input", "insertFromComposition", "日本語");
      await flush();
      expect(input.value).toBe("");
      if (outcome === "committed") {
        expect(request.mock.calls[0]?.[0]).toBe("browser.request");
        expect(actions()).toEqual([{ kind: "insertText", text: "日本語", targetId: "form-tab" }]);
      } else {
        expect(request).not.toHaveBeenCalled();
      }
    });

    it("uses input for uncancelable commits and preserves text/edit order across async requests", async () => {
      const { request, input, actions } = await mountForm();
      const insert = createDeferred<unknown>();
      request.mockImplementationOnce(async () => insert.promise);
      sendInput(input, "beforeinput", "insertText", "hello", { cancelable: false });
      expect(request).not.toHaveBeenCalled();
      input.value = "hello";
      sendInput(input, "input", "insertText", "hello");
      sendInput(input, "beforeinput", "deleteContentBackward");
      expect(input.value).toBe("");
      expect(request).toHaveBeenCalledTimes(1);
      insert.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions()).toMatchObject([
        { kind: "insertText", text: "hello" },
        { kind: "press", key: "Backspace" },
      ]);
    });

    it.each([false, true])(
      "sends keys typed during an in-flight burst as one burst (navigated: %s)",
      async (navigated) => {
        const { panel, request, input } = await mountForm();
        const first = createDeferred<unknown>();
        request.mockImplementationOnce(async () => first.promise);
        for (const value of ["a", "b", "c"]) {
          key(input, { key: value, cancelable: true });
        }
        expect(request).toHaveBeenCalledTimes(1);
        first.resolve({ ok: true, sent: 1, ...(navigated ? { navigated: true } : {}) });
        await vi.advanceTimersByTimeAsync(0);
        await panel.updateComplete;
        const bursts = request.mock.calls.map(([, envelope]) => envelope?.body?.inputs);
        if (navigated) {
          expect(bursts).toEqual([[{ kind: "press", key: "a" }]]);
          expect(panel.querySelector('[role="status"]')?.textContent).toContain(
            "input typed before it loaded was not sent",
          );
        } else {
          expect(bursts).toEqual([
            [{ kind: "press", key: "a" }],
            [
              { kind: "press", key: "b" },
              { kind: "press", key: "c" },
            ],
          ]);
        }
      },
    );

    it.each(["failure", "route change", "new click"])(
      "paste waits for click: %s",
      async (outcome) => {
        const { panel, request, input, actions } = await mountForm({ clickable: true });
        const click = createDeferred<unknown>();
        request.mockImplementationOnce(async () => click.promise);
        input.click();
        input.dispatchEvent(paste("for the clicked field"));
        expect(request).toHaveBeenCalledTimes(1);
        expect(actions()[0]).toMatchObject({ kind: "clickCoords" });
        if (outcome === "route change") {
          panel.sessionKey = "replacement-session";
          await panel.updateComplete;
        }
        if (outcome === "new click") {
          input.click();
        }
        if (outcome === "failure") {
          click.reject(new Error("Click failed"));
        } else {
          click.resolve({ ok: true });
        }
        await vi.advanceTimersByTimeAsync(0);
        const insertions = actions().filter((body) => body?.kind === "insertText");
        expect(insertions).toHaveLength(outcome === "new click" ? 1 : 0);
        if (outcome === "new click") {
          expect(actions()).toMatchObject([
            { kind: "clickCoords" },
            { kind: "insertText", text: "for the clicked field" },
            { kind: "clickCoords" },
          ]);
        }
      },
    );

    it.each([false, true])(
      "queues clicks before typing (pending text: %s)",
      async (pendingText) => {
        const { request, input, actions } = await mountForm({ clickable: true });
        const precedingText = createDeferred<unknown>();
        const firstClick = createDeferred<unknown>();
        if (pendingText) {
          request.mockImplementationOnce(async () => precedingText.promise);
        }
        request.mockImplementationOnce(async () => firstClick.promise);
        if (pendingText) {
          input.dispatchEvent(paste("previous field"));
        }
        input.click();
        input.click();
        key(input, { key: "a", cancelable: true });
        expect(request).toHaveBeenCalledTimes(1);
        precedingText.resolve({ ok: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(request).toHaveBeenCalledTimes(pendingText ? 2 : 1);
        firstClick.resolve({ ok: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(actions()).toMatchObject([
          ...(pendingText ? [{ kind: "insertText", text: "previous field" }] : []),
          { kind: "clickCoords" },
          { kind: "clickCoords" },
          { kind: "press", key: "a" },
        ]);
      },
    );

    it("requires a successful click after a settled focus failure before pasting", async () => {
      const { request, input, actions } = await mountForm({ clickable: true });
      request.mockRejectedValueOnce(new Error("Click failed"));
      input.click();
      await vi.advanceTimersByTimeAsync(0);
      input.dispatchEvent(paste("do not send to the previous field"));
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledTimes(1);

      input.click();
      await vi.advanceTimersByTimeAsync(0);
      input.dispatchEvent(paste("correct field"));
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledTimes(3);
      expect(actions()[2]).toMatchObject({ kind: "insertText", text: "correct field" });
    });

    const unsupported = () =>
      new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Operator input sessions need a Playwright-managed Chromium profile.",
        details: { code: "OPERATOR_INPUT_UNSUPPORTED" },
      });
    const paths = (request: { mock: { calls: unknown[][] } }) =>
      request.mock.calls.map(([, envelope]) => (envelope as { path?: string })?.path);

    it("notices input withheld from the burst that navigated", async () => {
      const { panel, request, input } = await mountForm();
      const first = createDeferred<unknown>();
      request.mockImplementationOnce(async () => first.promise);
      request.mockImplementationOnce(async () => ({ ok: true, sent: 1, navigated: true }));
      for (const value of ["a", "b", "c"]) {
        key(input, { key: value, cancelable: true });
      }
      first.resolve({ ok: true, sent: 1 });
      await vi.advanceTimersByTimeAsync(0);
      await panel.updateComplete;
      expect(request).toHaveBeenCalledTimes(2);
      expect(panel.querySelector('[role="status"]')?.textContent).toContain(
        "input typed before it loaded was not sent",
      );
    });

    it("keeps typing out of the old field when a dialog drops a queued click", async () => {
      const { request, input, actions } = await mountForm({ clickable: true });
      const burst = createDeferred<unknown>();
      request.mockImplementationOnce(async () => burst.promise);
      key(input, { key: "a", cancelable: true });
      input.click();
      burst.resolve({ ok: true, sent: 1, blockedByDialog: true });
      await vi.advanceTimersByTimeAsync(0);
      key(input, { key: "x", cancelable: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions()).toMatchObject([{ kind: "press", key: "a" }]);
    });

    it("keeps typing out of the old field when a dialog stops the click", async () => {
      const { panel, request, input, actions } = await mountForm({ clickable: true });
      request.mockImplementationOnce(async () => ({
        ok: true,
        sent: 0,
        blockedByDialog: true,
        browserState: { dialogs: { pending: [{ type: "alert" }] } },
      }));
      input.click();
      await vi.advanceTimersByTimeAsync(0);
      key(input, { key: "x", cancelable: true });
      await vi.advanceTimersByTimeAsync(0);
      await panel.updateComplete;
      expect(actions()).toMatchObject([{ kind: "clickCoords" }]);
      expect(panel.querySelector('[role="status"]')?.textContent).toContain(
        "The page opened a dialog",
      );
    });

    it("types again after a queued click recovers from a failed click", async () => {
      const { request, input, actions } = await mountForm({ clickable: true });
      const failedClick = createDeferred<unknown>();
      request.mockImplementationOnce(async () => failedClick.promise);
      input.click();
      input.click();
      failedClick.reject(new Error("Click failed"));
      await vi.advanceTimersByTimeAsync(0);
      key(input, { key: "x", cancelable: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions()).toMatchObject([
        { kind: "clickCoords" },
        { kind: "clickCoords" },
        { kind: "press", key: "x" },
      ]);
    });

    it("stops per-action fallback input once the panel no longer owns it", async () => {
      const { panel, request, input, actions } = await mountForm();
      const first = createDeferred<unknown>();
      request.mockImplementationOnce(async () => first.promise);
      key(input, { key: "a", cancelable: true });
      key(input, { key: "b", cancelable: true });
      key(input, { key: "c", cancelable: true });
      const fallbackB = createDeferred<unknown>();
      first.reject(unsupported());
      request.mockImplementationOnce(async () => ({ ok: true }));
      request.mockImplementationOnce(async () => fallbackB.promise);
      await vi.advanceTimersByTimeAsync(0);
      expect(actions().map((body) => body?.key)).toEqual(["a", "a", "b"]);
      (await action(panel, "Annotate page")).click();
      fallbackB.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions().map((body) => body?.key)).toEqual(["a", "a", "b"]);
    });

    it("asks a new browser route for operator input after an unsupported one", async () => {
      const { panel, request, input } = await mountForm();
      request.mockImplementationOnce(async () => {
        throw unsupported();
      });
      key(input, { key: "a", cancelable: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(paths(request)).toEqual(["/operator/input", "/act"]);
      panel.sessionKey = "replacement-session";
      await waitForSolid(() => expect(panel.querySelector(".bp-shot")).not.toBeNull());
      key(panel.querySelector<HTMLTextAreaElement>(".bp-input")!, { key: "b", cancelable: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(paths(request).at(-1)).toBe("/operator/input");
    });

    it.each(["empty", "files", "disconnected", "changing tab", "captured view"])(
      "does not send %s clipboard input",
      async (reason) => {
        const { panel, request } = await mountForm();
        if (reason === "disconnected") {
          panel.remove();
        }
        if (reason === "changing tab") {
          panel.selectHostedTab("previous-tab");
        }
        if (reason === "captured view") {
          (await action(panel, "Annotate page")).click();
          await panel.updateComplete;
          expect(panel.querySelector(".bp-input")).toBeNull();
        }
        const text = reason === "empty" ? "" : "ignored";
        const types = reason === "files" ? ["Files"] : ["text/plain"];
        panel.querySelector(".bp-viewport")!.dispatchEvent(paste(text, types));
        expect(request).not.toHaveBeenCalled();
      },
    );
  });
});
