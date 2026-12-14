import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-contract.js";
import { installBrowserHistoryIsolation } from "../test-helpers/browser-history.ts";
import { canGoBackInNativeEmbed, createBrowserHistory, resolveControlUiPaths } from "./browser.ts";
import { trackMainPaneScroll } from "./main-pane-scroll.ts";

afterEach(() => {
  document.documentElement.removeAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE);
});

describe("Control UI route and resource bases", () => {
  it("uses a configured Gateway mount for both routes and resources", () => {
    document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, "/openclaw");

    expect(resolveControlUiPaths("/openclaw/new")).toEqual(["/openclaw", "/openclaw"]);
  });

  it("retains pathname inference when no Gateway mount is declared", () => {
    expect(resolveControlUiPaths("/portable/new")).toEqual(["/portable", "/portable"]);
  });

  it("keeps an explicit root mount for a cold trailing-slash plugin link", () => {
    document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, "");

    expect(resolveControlUiPaths("/reports/")).toEqual(["", ""]);
  });

  it.each(["/__openclaw__", "/portable"])(
    "keeps inferred %s routes separate from an explicit root resource mount",
    (basePath) => {
      document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, "");

      expect(resolveControlUiPaths(`${basePath}/new`)).toEqual([basePath, ""]);
    },
  );
});

describe("Control UI browser entry lifecycle", () => {
  installBrowserHistoryIsolation();

  const location = (pathname: string) => ({ pathname, search: "", hash: "" });

  it("publishes distinct entries before routing and restores scroll after remount", async () => {
    window.history.replaceState({ client: { selected: "roles" } }, "", "/settings/roles");
    const history = createBrowserHistory();
    const entries = history.entries;
    assert(entries);
    const pane = document.createElement("main");
    pane.style.overflowY = "auto";
    document.body.append(pane);
    onTestFinished(() => pane.remove());
    pane.scrollTop = 200;
    const readOutlet = () => ({ presentationSettled: true });
    const scroll = trackMainPaneScroll(entries, pane, readOutlet);
    onTestFinished(scroll.stop);
    const firstKey = entries.currentKey();
    assert(firstKey);
    const firstState: unknown = window.history.state;
    expect(firstState).toMatchObject({ client: { selected: "roles" } });
    const order: string[] = [];
    const changes = vi.fn<Parameters<typeof entries.subscribeBeforeNavigation>[0]>((change) => {
      order.push(change.kind);
      expect(entries.currentKey()).toBe(change.arrivingKey);
    });
    onTestFinished(history.listen(() => order.push("route")));
    onTestFinished(entries.subscribeBeforeNavigation(changes));

    history.push(location("/settings/roles"));
    const secondKey = entries.currentKey();
    assert(secondKey);
    expect(secondKey).not.toBe(firstKey);
    const keyedState: unknown = window.history.state;
    assert(keyedState && typeof keyedState === "object");
    const extraState = { ...keyedState, client: { selected: "editor" } };
    window.history.replaceState(extraState, "");
    history.replace({ ...location("/settings/roles"), search: "?role=reviewer" });
    expect(entries.currentKey()).toBe(secondKey);
    expect(window.history.state).toEqual(extraState);

    await vi.waitFor(() => expect(pane.scrollTop).toBe(0));
    scroll.stop();
    pane.scrollTop = 300;
    onTestFinished(trackMainPaneScroll(entries, pane, readOutlet).stop);
    window.history.replaceState(firstState, "", "/settings/roles");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(order).toEqual(["push", "pop", "route"]);
    expect(changes.mock.calls).toEqual([
      [{ kind: "push", departingKey: firstKey, arrivingKey: secondKey }],
      [{ kind: "pop", departingKey: secondKey, arrivingKey: firstKey }],
    ]);
    await vi.waitFor(() => expect(pane.scrollTop).toBe(200));
  });

  it.each([
    { key: "Shift", expected: 200 },
    { key: "PageDown", expected: 0 },
  ])("handles $key while a history position is pending", async ({ key, expected }) => {
    window.history.replaceState(null, "", "/settings/updates");
    const history = createBrowserHistory();
    const entries = history.entries;
    assert(entries);
    const pane = document.createElement("main");
    pane.style.overflowY = "auto";
    document.body.append(pane);
    onTestFinished(() => pane.remove());
    pane.scrollTop = 200;
    const scroll = trackMainPaneScroll(entries, pane, () => ({ presentationSettled: true }));
    onTestFinished(scroll.stop);
    const firstState: unknown = window.history.state;
    history.push(location("/settings/roles"));
    await vi.waitFor(() => expect(pane.scrollTop).toBe(0));
    window.history.replaceState(firstState, "", "/settings/updates");
    window.dispatchEvent(new PopStateEvent("popstate"));
    window.dispatchEvent(new KeyboardEvent("keydown", { key }));
    await new Promise<number>((resolve) => {
      requestAnimationFrame(resolve);
    });
    expect(pane.scrollTop).toBe(expected);
  });

  it("reports unowned entries as null and detaches a standalone subscription", () => {
    window.history.replaceState(null, "", "/settings/roles");
    const history = createBrowserHistory();
    const entries = history.entries;
    assert(entries);
    const report = vi.fn();
    const stop = entries.subscribeBeforeNavigation(report);
    onTestFinished(stop);
    const firstKey = entries.currentKey();
    assert(firstKey);

    window.history.replaceState({ external: true }, "", "/settings/roles#link");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(entries.currentKey()).toBeNull();
    history.replace({ ...location("/settings/roles"), hash: "#anchor" });
    expect(window.history.state).toEqual({ external: true });
    expect(entries.currentKey()).toBeNull();
    history.push(location("/settings/updates"));
    const nextKey = entries.currentKey();
    assert(nextKey);
    stop();
    history.push(location("/settings/roles"));

    expect(report.mock.calls).toEqual([
      [{ kind: "pop", departingKey: firstKey, arrivingKey: null }],
      [{ kind: "push", departingKey: null, arrivingKey: nextKey }],
    ]);
  });

  it("does not expose the web lifecycle in a native embed", () => {
    vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "ios", formFactor: "phone" });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    window.history.replaceState(null, "", "/settings");
    const history = createBrowserHistory();
    expect(history.entries).toBeUndefined();
    expect(canGoBackInNativeEmbed()).toBe(false);
    history.push(location("/settings/updates"));
    history.replace(location("/settings/roles"));
    expect(window.history.state).toEqual({ openclawNativeEmbedDepth: 1 });
    expect(canGoBackInNativeEmbed()).toBe(true);
  });
});
