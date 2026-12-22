import { expect, it, onTestFinished } from "vitest";
import { createPluginLanding } from "./bootstrap-location.ts";
import { createBrowserHistory } from "./browser.ts";

const fallback = { pathname: "/tools/chat/main", search: "", hash: "" };
function start(path: string, setupDecision = Promise.resolve()) {
  const original = window.location.href;
  const app = new AbortController();
  const owner = new AbortController();
  const history = createBrowserHistory();
  onTestFinished(() => {
    app.abort();
    window.history.replaceState(null, "", original);
  });
  window.history.replaceState(null, "", path);
  const landing = createPluginLanding({
    basePath: "/tools",
    startup: history.location(),
    history,
    initialRoutingLocation: fallback,
    setupDecision,
    resolveInitialLocation: async () => fallback,
    signal: app.signal,
    replace: (_, location) =>
      history.replace({
        pathname: location?.pathname ?? "",
        search: location?.search ?? "",
        hash: location?.hash ?? "",
      }),
  });
  const page = {
    route: "plugin" as const,
    pathname: "/tools/plugin",
    search: "?plugin=review&id=page",
    signal: owner.signal,
  };
  return { history, owner, landing, offer: () => landing?.offer(page) };
}

it.each([
  "/tools/chat",
  "/tools/chat/main",
  "/tools/?session=x",
  "/tools/#focus",
  "/tools/index.html",
])("protects explicit entry %s", (path) => {
  expect(start(path).landing).toBeUndefined();
});

it("replaces just the bare entry and returns to the built-in route if the page fails", async () => {
  const { history, owner, offer } = start("/tools/");
  history.replace(fallback);
  const depth = window.history.length;
  await offer();
  expect(history.location().pathname).toBe("/tools/plugin");
  owner.abort();
  expect(history.location()).toEqual(fallback);
  expect(window.history.length).toBe(depth);
});

it("leaves a navigation alone even if history returns to the same path before activation finishes", async () => {
  const { history, offer } = start("/tools");
  const pending = offer();
  history.replace(fallback);
  window.dispatchEvent(new PopStateEvent("popstate"));
  await pending;
  expect(history.location()).toEqual(fallback);
});

it("does not recover over navigation away from an automatic page", async () => {
  const { history, owner, offer, landing } = start("/tools/");
  await offer();
  expect(history.location().pathname).toBe("/tools/plugin");
  landing?.cancel();
  history.replace({ ...fallback, pathname: "/tools/new" });
  owner.abort();
  expect(history.location().pathname).toBe("/tools/new");
});

it("waits for the asynchronous setup decision before replacing a default route", async () => {
  const decision = Promise.withResolvers<void>();
  const { history, offer } = start("/tools/", decision.promise);
  const pending = offer();
  await Promise.resolve();
  expect(history.location().pathname).toBe("/tools/");
  const setup = { pathname: "/tools/settings/model-providers", search: "?firstRun=1", hash: "" };
  history.replace(setup);
  decision.resolve();
  await pending;
  expect(history.location()).toEqual(setup);
});
