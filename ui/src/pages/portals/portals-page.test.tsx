/* @vitest-environment jsdom */
import type * as Protocol from "@openclaw/gateway-protocol";
import { lazy, Loading } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { ShellLayoutOwner } from "../../app/shell-layout-owner.ts";
import { ShellLayoutProvider } from "../../app/shell-layout-traits-solid.tsx";
import type { ConfirmDialogOptions } from "../../components/confirm-dialog.ts";
import type { PortalPanelToggleDetail } from "../../components/panel-toggle-contract.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  createApplicationGateway,
  createSolidApplicationContextProvider,
} from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { PortalReachability } from "./portal-reachability.ts";
const probePortalReachable = vi.hoisted(() => vi.fn<() => Promise<PortalReachability>>());
const showConfirmDialog = vi.hoisted(() =>
  vi.fn<(options: ConfirmDialogOptions) => Promise<boolean>>(),
);
// mock-isolation: The shared confirmation owns its own dialog tests; here only its answer matters.
vi.mock("../../components/confirm-dialog.ts", () => ({ showConfirmDialog }));
// mock-isolation: Drive reachability results without issuing network probes from page fixtures.
vi.mock("./portal-reachability.ts", () => ({ probePortalReachable }));
import { restorePropertyDescriptor } from "../../test-helpers/property-descriptor.ts";
import { PortalsPage, type PortalsPageProps } from "./portals-page.tsx";
import { portalsRouteSearch, readPortalsRoute } from "./portals-route-search.ts";
const portal = {
  id: "p3000",
  title: "Seeded app",
  port: 3000,
  listenPort: 43_123,
  tokenQuery: "openclaw_portal=secret-token",
  url: "https://preview.example.test:8443/context/app?view=one%2Ftwo&openclaw_portal=secret-token#section",
  publicUrl: "https://preview.example.test:8443/context/app?view=one%2Ftwo#section",
  description: "Use the seeded test account.",
  createdAtMs: 1_000,
} satisfies Protocol.PortalSummary;
type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;
function createContext(methods: string[] | null, request: Request, scopes = ["operator.write"]) {
  const requestMock = vi.fn(request);
  const { gateway, publish, publishEvent } = createApplicationGateway();
  const hello = gatewayHelloForMethods(methods ?? [], scopes);
  if (!methods) {
    hello.features = undefined;
  }
  const updateSnapshot = (update: Partial<ApplicationGatewaySnapshot>) =>
    publish(Object.assign(gateway.snapshot, update));
  updateSnapshot({
    client: { request: requestMock } as unknown as GatewayBrowserClient,
    phase: "connected",
    hello,
    sessionKey: "main",
  });
  gateway.connection.gatewayUrl = "wss://gateway.example.test:18789/control";
  const navigate = vi.fn();
  const replace = vi.fn();
  // The rail preference store: pins are written through it and published back.
  const navigationListeners = new Set<(snapshot: { sidebarEntries: string[] }) => void>();
  const navigation = {
    snapshot: { sidebarEntries: [] as string[] },
    update: vi.fn((patch: { sidebarEntries: string[] }) => {
      navigation.snapshot = { ...navigation.snapshot, ...patch };
      navigationListeners.forEach((listener) => listener(navigation.snapshot));
    }),
    subscribe: (listener: (snapshot: { sidebarEntries: string[] }) => void) => {
      navigationListeners.add(listener);
      return () => navigationListeners.delete(listener);
    },
  };
  return {
    context: { gateway, navigate, replace, navigation } as unknown as ApplicationContext,
    navigate,
    replace,
    navigation,
    updateSnapshot,
    emitPortals(portals: Protocol.PortalSummary[]) {
      publishEvent({ type: "event", event: "portal.changed", payload: { portals } });
    },
    request: requestMock,
  };
}
type Source = ReturnType<typeof createContext>;
type Page = HTMLElementTagNameMap["openclaw-portals-page"];
const frameOf = (page: Page) => page.querySelector("iframe");
const expectText = (page: Page) => expect(page.textContent);
const buttonOf = (page: Page, label: string) =>
  page.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const menuItem = (page: Page, label: string) =>
  page.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${label}"]`);
const waitForText = (page: Page, text: string) =>
  waitForSolid(() => expectText(page).toContain(text));
const waitForFrame = (page: Page) => waitForSolid(() => expect(frameOf(page)).not.toBeNull());
const waitForTitle = (page: Page, title: string) =>
  waitForSolid(() => expect(frameOf(page)?.title).toBe(`${title} portal preview`));
const toggle = (page: Page, detail: PortalPanelToggleDetail) =>
  page.handleToggleRequest(
    new CustomEvent("openclaw:portal-toggle", { detail: { open: true, ...detail } }),
  );
const usePollingTimers = () => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
const machine = (
  id: string,
  status: Protocol.EnvironmentSummary["status"] = "starting",
): Protocol.EnvironmentSummary => ({ id, type: "worker", status });
const portalResponse = (value: Protocol.PortalSummary = portal) => ({ portals: [value] });
const callsTo = (source: Source, method: string) =>
  source.request.mock.calls.filter(([name]) => name === method);
const waitForRequest = (source: Source, method: string, params: unknown) =>
  waitForSolid(() => expect(source.request).toHaveBeenCalledWith(method, params));
const expectReceipt = (source: Source, requestId: string, status: string, reason: string) =>
  expect(source.request).toHaveBeenCalledWith("ui.command.result", {
    requestId,
    presentation: { portalId: portal.id, status, reason },
  });
const updatePage = (page: Page, props: Partial<PortalsPageProps>) =>
  Object.assign(page, props).updateComplete;
async function expectNoPolling(source: Source) {
  const reads = source.request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(6_000);
  expect(source.request).toHaveBeenCalledTimes(reads);
}
const closeContext = (result: Promise<unknown> | { closed: boolean }) =>
  createContext(["portal.list", "portal.close"], async (name) =>
    name === "portal.list" ? portalResponse() : result,
  );
async function mountPage(
  context: ApplicationContext,
  portalId?: string,
  environmentId?: string,
  route: Pick<PortalsPageProps, "routePortalId" | "expanded"> = {
    routePortalId: null,
    expanded: false,
  },
) {
  const page = Object.assign(document.createElement("openclaw-portals-page"), {
    embedded: Boolean(portalId || environmentId),
    requestedPortalId: portalId ?? null,
    requestedEnvironmentId: environmentId ?? null,
    ...route,
  });
  const provider = createApplicationContextProvider(context);
  provider.append(page);
  mountSolid(() => provider);
  await page.updateComplete;
  return { page, provider };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
beforeEach(() => {
  probePortalReachable.mockReset().mockResolvedValue("reachable");
  showConfirmDialog.mockReset().mockResolvedValue(true);
});
it.each(["portal", "environment"] as const)("retries initial %s read", async (kind) => {
  const isPortal = kind === "portal",
    method = isPortal ? "portal.list" : "environments.status";
  const loading = isPortal ? "Loading" : "Starting your device";
  const error = isPortal
    ? "Synthetic portal list unavailable"
    : "Synthetic environment unavailable";
  const first = createDeferred<Protocol.PortalListResult | Protocol.EnvironmentSummary>();
  const retry = createDeferred<Protocol.PortalListResult | Protocol.EnvironmentSummary>();
  const source = createContext([method], async () => retry.promise);
  source.request.mockReturnValueOnce(first.promise);
  const { page } = await mountPage(
    source.context,
    isPortal ? portal.id : undefined,
    isPortal ? undefined : "pending-machine",
  );
  await waitForText(page, loading);
  if (isPortal) {
    await updatePage(page, { presented: false });
    await updatePage(page, { presented: true });
    await waitForText(page, loading);
  }
  first.reject(new Error(error));
  await waitForText(page, error);
  if (!isPortal) {
    expectText(page).toContain("Couldn’t check this device’s status.");
    expectText(page).not.toContain("Couldn’t start this device");
  }
  const retryButton = isPortal
    ? page.querySelector<HTMLButtonElement>('[role="alert"] button')!
    : [...page.querySelectorAll("button")].find((button) => button.textContent === "Check again")!;
  expect(retryButton.textContent).toBe(isPortal ? "Retry" : "Check again");
  retryButton.click();
  await waitForSolid(() => expect(callsTo(source, method)).toHaveLength(2));
  await waitForText(page, loading);
  expectText(page).not.toContain(error);
  retry.resolve(isPortal ? portalResponse() : machine("pending-machine", "available"));
  if (isPortal) {
    await waitForFrame(page);
  } else {
    await waitForText(page, "Waiting for your app");
    expect(frameOf(page)).toBeNull();
  }
});
it.each(["catalogued", "uncatalogued", "unsupported"])(
  "waits for ready empty state (%s)",
  async (mode) => {
    const methods = mode === "unsupported" ? [] : ["portal.list"];
    const source = createContext(
      mode === "uncatalogued" ? null : methods,
      async () => ({ portals: [] }),
      ["operator.read"],
    );
    const hello = source.context.gateway.snapshot.hello;
    source.updateSnapshot({ phase: "reconnecting", hello: null });
    const { page } = await mountPage(source.context);
    expectText(page).not.toContain("Ask the agent to start a portal:");
    expect(source.request).not.toHaveBeenCalled();
    source.updateSnapshot({ phase: "connected", hello });
    await waitForText(page, "Ask the agent to start a portal:");
    if (mode === "unsupported") {
      expectText(page).toContain("Show me in a portal.");
      expectText(page).toContain("Start the application in a portal.");
      expectText(page).toContain("Make the server available in a portal.");
      expectText(page).toContain("This Gateway doesn’t support portals.");
      expect(source.request).not.toHaveBeenCalled();
    } else {
      await waitForRequest(source, "portal.list", {});
      expect(source.request).toHaveBeenCalledOnce();
    }
  },
);
it.each(["client", "account", "recovery"] as const)("reconnect vs new %s", async (identity) => {
  const selected = {
    ...portal,
    id: identity === "client" ? "p4000" : portal.id,
    title: "Selected app",
  };
  const defaultPortal = { ...portal, id: "other" };
  const initial = [defaultPortal, selected];
  const refreshed = createDeferred<Protocol.PortalListResult>();
  const replacement = createDeferred<Protocol.PortalListResult>();
  const methods = identity === "client" ? ["portal.list", "portal.close"] : ["portal.list"];
  const hello = gatewayHelloForMethods(methods);
  hello.auth = { ...hello.auth, recoveryScope: "first-scope" };
  const source = createContext(methods, async () => replacement.promise);
  source.request.mockResolvedValueOnce({ portals: initial }).mockReturnValueOnce(refreshed.promise);
  source.updateSnapshot({ hello, selfUser: { id: "first-user", name: "First user" } });
  const { page } = await mountPage(source.context);
  await waitForFrame(page);
  const selectedButton = page.querySelectorAll<HTMLButtonElement>(".portals-rail__item")[1]!;
  selectedButton.click();
  await waitForTitle(page, selected.title);
  const frame = frameOf(page)!;
  source.updateSnapshot({ phase: "reconnecting", hello: null });
  await page.updateComplete;
  expect(frameOf(page)).toBe(frame);
  expect(selectedButton.getAttribute("aria-current")).toBe("true");
  expect(page.querySelector<HTMLButtonElement>(".portals-preview__close")?.disabled).toBe(true);
  expect(source.request).toHaveBeenCalledOnce();
  source.updateSnapshot({ phase: "connected", hello });
  await waitForSolid(() => expect(source.request).toHaveBeenCalledTimes(2));
  expect(frameOf(page)).toBe(frame);
  refreshed.resolve({
    portals: [defaultPortal, { ...selected, title: "Refreshed selection" }],
  });
  await waitForSolid(() => expect(frame.title).toBe("Refreshed selection portal preview"));
  expect(frameOf(page)).toBe(frame);
  source.updateSnapshot(
    identity === "client"
      ? { client: createTestGatewayClient(() => replacement.promise) }
      : identity === "account"
        ? { selfUser: { id: "second-user", name: "Second user" } }
        : { hello: { ...hello, auth: { ...hello.auth, recoveryScope: "second-scope" } } },
  );
  await page.updateComplete;
  expect(frameOf(page)).toBeNull();
  replacement.resolve({
    portals: identity === "client" ? initial : [{ ...selected, title: "Replacement app" }],
  });
  await waitForTitle(page, identity === "client" ? "Seeded app" : "Replacement app");
  expect(frameOf(page)).not.toBe(frame);
});
it("keeps an explicit portal address and its preview together when the Gateway client changes", async () => {
  const second = { ...portal, id: "p4000", title: "Second app" };
  const portals = [portal, second];
  const source = createContext(["portal.list"], async () => ({ portals }));
  const { page } = await mountPage(source.context, undefined, undefined, {
    routePortalId: second.id,
    expanded: false,
  });
  await waitForTitle(page, second.title);
  const replacement = createDeferred<Protocol.PortalListResult>();
  source.updateSnapshot({ client: createTestGatewayClient(() => replacement.promise) });
  await waitForSolid(() => expect(frameOf(page)).toBeNull());
  replacement.resolve({ portals });
  await waitForTitle(page, second.title);
  expect(source.replace).not.toHaveBeenCalled();
});
it("shows the loading notice for a new portal target while reconnecting", async () => {
  const other = { ...portal, id: "other", title: "Other application" };
  const source = createContext(["portal.list"], async () => ({ portals: [portal, other] }));
  const { page } = await mountPage(source.context);
  await waitForFrame(page);
  const hello = source.context.gateway.snapshot.hello;
  source.updateSnapshot({ phase: "reconnecting", hello: null });
  await page.updateComplete;
  toggle(page, { portalId: other.id });
  await waitForText(page, "Loading portals");
  expect(frameOf(page)).toBeNull();
  expect(probePortalReachable).toHaveBeenCalledOnce();
  source.updateSnapshot({ phase: "connected", hello });
  await waitForTitle(page, other.title);
  expect(probePortalReachable).toHaveBeenCalledTimes(2);
});
it("refreshes the embedded frame and keeps Portal actions scoped across desktop and mobile", async () => {
  let listed: Protocol.PortalSummary[] = [portal];
  const methods = ["portal.list", "portal.close"];
  const source = createContext(methods, async (method) => {
    if (method === "portal.close") {
      listed = [];
      return { closed: true };
    }
    return { portals: listed };
  });
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    const { page } = await mountPage(source.context, portal.id);
    await waitForFrame(page);
    const original = frameOf(page)!;
    expect(page.querySelector(".portals-embedded__origin")?.textContent).toBe(
      "https://preview.example.test:8443",
    );
    const pending = createDeferred<"reachable" | "unreachable" | "blocked">();
    probePortalReachable.mockReturnValueOnce(pending.promise);
    const refresh = buttonOf(page, "Refresh")!;
    refresh.click();
    await waitForSolid(() => expect(frameOf(page)).toBeNull());
    expect(refresh.disabled).toBe(true);
    pending.resolve("reachable");
    await pending.promise;
    await waitForFrame(page);
    const replacement = frameOf(page)!;
    expect(replacement).not.toBe(original);
    expect(replacement.src).toBe(portal.url);
    expect(replacement.getAttribute("sandbox")).toBe(original.getAttribute("sandbox"));
    expect(probePortalReachable).toHaveBeenCalledTimes(2);
    const openOptions = async () => {
      buttonOf(page, "Portal options")!.click();
      await waitForSolid(() =>
        expect(page.querySelector('[role="menu"]')?.getAttribute("data-state")).toBe("open"),
      );
    };
    await openOptions();
    menuItem(page, "Copy link")!.click();
    await waitForSolid(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(portal.publicUrl));
    expect(writeText.mock.calls[0]?.[0]).not.toContain("openclaw_portal");
    page.mobile = true;
    await page.updateComplete;
    expect(buttonOf(page, "Refresh")).toBeNull();
    await openOptions();
    expect(menuItem(page, "Copy link")).toBeNull();
    expect(menuItem(page, "Open in browser")?.getAttribute("href")).toBe(portal.url);
    source.updateSnapshot({ hello: gatewayHelloForMethods(methods, ["operator.read"]) });
    await page.updateComplete;
    const denied = menuItem(page, "Close portal")!;
    expect(denied.getAttribute("aria-disabled")).toBe("true");
    denied.click();
    expect(callsTo(source, "portal.close")).toHaveLength(0);
    source.updateSnapshot({ hello: gatewayHelloForMethods(methods, ["operator.write"]) });
    await page.updateComplete;
    menuItem(page, "Close portal")!.click();
    await waitForRequest(source, "portal.close", { id: portal.id });
    await waitForSolid(() => expect(frameOf(page)).toBeNull());
  } finally {
    restorePropertyDescriptor(navigator, "clipboard", clipboard);
  }
});
it.each([undefined, "pending-machine"])("retires unreadable state (%s)", async (environmentId) => {
  usePollingTimers();
  const methods = ["portal.list", "environments.status"];
  const source = createContext(methods, async () =>
    environmentId ? machine(environmentId) : portalResponse(),
  );
  const { page } = await mountPage(source.context, undefined, environmentId);
  await waitForSolid(() => expect(source.request).toHaveBeenCalledTimes(1));
  source.updateSnapshot({ phase: "reconnecting" });
  await page.updateComplete;
  expectText(page).not.toContain("You need read access to view portals.");
  source.updateSnapshot({
    phase: "connected",
    hello: gatewayHelloForMethods(methods, ["operator.sessions.read"]),
  });
  await page.updateComplete;
  source.emitPortals([portal]);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(source.request).toHaveBeenCalledTimes(1);
  expectText(page).toContain(
    "You need read access to view portals. Ask a Gateway admin for access.",
  );
  expect(frameOf(page)).toBeNull();
  expectText(page).not.toContain("Starting your device");
});
it("admits the initial pending environment for a lazy Solid portal", async () => {
  const environment = machine("pending-machine");
  const source = createContext(["environments.status", "portal.list"], async (method) =>
    method === "environments.status" ? environment : portalResponse(),
  );
  const application = createSolidApplicationContextProvider(source.context);
  const LazyPortals = lazy(() => import("./portals-page.tsx"), { export: "PortalsPage" });
  const mounted = mountSolid(
    () => (
      <Loading>
        <LazyPortals embedded presented requestedEnvironmentId={environment.id} />
      </Loading>
    ),
    { wrapper: application.wrapper },
  );
  try {
    await waitForRequest(source, "environments.status", { environmentId: environment.id });
    expect(mounted.container.textContent).toContain("Starting your device");
    expect(callsTo(source, "portal.list")).toHaveLength(0);
  } finally {
    mounted.unmount();
  }
});
it("waits for machine startup and an explicitly opened app", async () => {
  usePollingTimers();
  let environment = machine("pending-machine");
  const source = createContext(["environments.status", "portal.list"], async (method) =>
    method === "environments.status" ? environment : portalResponse(),
  );
  const { page } = await mountPage(source.context, undefined, environment.id);
  await waitForRequest(source, "environments.status", { environmentId: environment.id });
  expectText(page).toContain("Starting your device");
  expect(frameOf(page)).toBeNull();
  expect(callsTo(source, "portal.list")).toHaveLength(0);
  environment = { ...environment, status: "available" };
  await vi.advanceTimersByTimeAsync(2_000);
  await page.updateComplete;
  expectText(page).toContain("Waiting for your app");
  await expectNoPolling(source);
  expect(frameOf(page)).toBeNull();
  toggle(page, { portalId: portal.id });
  await waitForTitle(page, "Seeded app");
  expect(page.requestedEnvironmentId).toBeNull();
});
it.each(["unavailable", "stopping", "error"] as const)(
  "describes a reported %s device without promising a restart",
  async (status) => {
    const environment = machine("pending-machine", status);
    const source = createContext(["environments.status"], async () => environment);
    const { page } = await mountPage(source.context, undefined, environment.id);
    await waitForText(
      page,
      status === "stopping" ? "This device is stopping." : "This device is unavailable.",
    );
    expectText(page).not.toContain("Couldn’t start this device");
    const refresh = [...page.querySelectorAll("button")].find(
      (button) => button.textContent === "Check again",
    )!;
    refresh.click();
    await waitForSolid(() => expect(callsTo(source, "environments.status")).toHaveLength(2));
    expect(source.request.mock.calls.every(([method]) => method === "environments.status")).toBe(
      true,
    );
  },
);
it("pauses machine startup polling in a hidden browser tab and catches up on return", async () => {
  usePollingTimers();
  let environment = machine("pending-machine");
  let visibility: DocumentVisibilityState = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  const source = createContext(["environments.status"], async () => environment);
  const { page } = await mountPage(source.context, undefined, environment.id);
  await waitForText(page, "Starting your device");
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await expectNoPolling(source);
  environment = { ...environment, status: "available" };
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await waitForText(page, "Waiting for your app");
  expect(callsTo(source, "environments.status")).toHaveLength(2);
  await expectNoPolling(source);
  page.remove();
});
it("loads only the final environment from same-turn target writes", async () => {
  const environment = machine("final-machine", "available");
  const source = createContext(["portal.list", "environments.status"], async (method) =>
    method === "portal.list" ? portalResponse() : environment,
  );
  const { page } = await mountPage(source.context, portal.id);
  await waitForFrame(page);
  source.request.mockClear();
  for (const environmentId of ["intermediate-machine", environment.id]) {
    toggle(page, { environmentId });
  }
  await waitForSolid(() => {
    expect(source.request.mock.calls).toEqual([
      ["environments.status", { environmentId: environment.id }],
    ]);
    expectText(page).toContain("Waiting for your app");
    expect(frameOf(page)).toBeNull();
  });
});
it.each(["success", "failure"] as const)("retired %s keeps current polling", async (outcome) => {
  usePollingTimers();
  const retired = createDeferred<Protocol.EnvironmentSummary>();
  let replacement = machine("new-machine");
  const source = createContext(
    outcome === "success" ? ["environments.status", "portal.list"] : ["environments.status"],
    async (method, params) =>
      method === "portal.list"
        ? portalResponse()
        : params.environmentId === "old-machine"
          ? retired.promise
          : replacement,
  );
  const { page } = await mountPage(source.context, undefined, "old-machine");
  await updatePage(page, { requestedEnvironmentId: replacement.id });
  await waitForSolid(() => expect(source.request).toHaveBeenCalledTimes(2));
  await source.request.mock.results[1]?.value;
  await waitForSolid(() =>
    expect(source.request).toHaveBeenLastCalledWith("environments.status", {
      environmentId: replacement.id,
    }),
  );
  await waitForText(page, "Starting your device");
  if (outcome === "success") {
    await updatePage(page, { presented: false });
    retired.resolve(machine("old-machine", "available"));
    await expectNoPolling(source);
    expectText(page).toContain("Starting your device");
    replacement = { ...replacement, status: "error" };
    await updatePage(page, { presented: true });
    await waitForText(page, "This device is unavailable");
  } else {
    retired.reject(new Error("Previous machine failed"));
    await retired.promise.catch(() => undefined);
    await page.updateComplete;
    expectText(page).not.toContain("Previous machine failed");
    replacement = { ...replacement, status: "available" };
    await vi.advanceTimersByTimeAsync(2_000);
    await page.updateComplete;
    expectText(page).toContain("Waiting for your app");
  }
  expect(frameOf(page)).toBeNull();
  page.remove();
  await expectNoPolling(source);
});
it("retains the embedded iframe document through custom element presentation changes", async () => {
  let title = portal.title;
  const source = createContext(["portal.list", "ui.command.result"], async (method) =>
    method === "portal.list" ? portalResponse({ ...portal, title }) : { ok: true },
  );
  const { page } = await mountPage(source.context, portal.id);
  await waitForFrame(page);
  const frame = frameOf(page)!;
  expect(frame.getAttribute("src")).toBe(portal.url);
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.getAttribute("sandbox")).toBe(
    "allow-forms allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts",
  );
  const writes = vi.spyOn(frame, "setAttribute");
  const sourceWrites = vi.spyOn(frame, "src", "set");
  await updatePage(page, { presented: false });
  expect(page.querySelector("iframe"), "frame after hiding").toBe(frame);
  title = "Refreshed app";
  toggle(page, { portalId: portal.id, requestId: "show-again" });
  await updatePage(page, { presented: true });
  await waitForTitle(page, "Refreshed app");
  expect(frameOf(page)).toBe(frame);
  expect(writes.mock.calls.filter(([name]) => name === "src")).toEqual([]);
  expect(sourceWrites).not.toHaveBeenCalled();
  expect(probePortalReachable).toHaveBeenCalledTimes(1);
  expectReceipt(source, "show-again", "unverified", "network-reachable");
});
it.each(["success", "failure"] as const)("keeps replacement close locked (%s)", async (outcome) => {
  const retired = createDeferred<{ closed: boolean }>();
  const current = createDeferred<{ closed: boolean }>();
  const source = closeContext(retired.promise);
  const replacement = closeContext(current.promise);
  const { page } = await mountPage(source.context);
  const closeButton = () => page.querySelector<HTMLButtonElement>(".portals-preview__close")!;
  await waitForSolid(() => expect(closeButton()).not.toBeNull());
  closeButton().click();
  await waitForSolid(() => expect(closeButton().disabled).toBe(true));
  source.updateSnapshot({ client: replacement.context.gateway.snapshot.client });
  await waitForSolid(() => expect(closeButton()?.disabled).toBe(false));
  closeButton().click();
  await waitForSolid(() => expect(closeButton().disabled).toBe(true));
  try {
    if (outcome === "success") {
      retired.resolve({ closed: true });
    } else {
      retired.reject(new Error("Retired close failed"));
    }
    await retired.promise.catch(() => undefined);
    await page.updateComplete;
    expect(closeButton().disabled).toBe(true);
    expectText(page).not.toContain("Retired close failed");
    closeButton().click();
    expect(callsTo(replacement, "portal.close")).toHaveLength(1);
  } finally {
    current.resolve({ closed: true });
    await current.promise;
  }
  await waitForSolid(() => expect(closeButton().disabled).toBe(false));
});
it.each(["success", "failure"] as const)(
  "closes other portals during a held %s",
  async (outcome) => {
    const other = { ...portal, id: "second-worker", title: "Second app" };
    const firstClose = createDeferred<{ closed: boolean }>();
    const staleList = createDeferred<Protocol.PortalListResult>();
    let portals = [portal, other];
    const source = createContext(["portal.list", "portal.close"], async (method, params) => {
      if (method === "portal.list") {
        return { portals };
      }
      if (params.id === portal.id) {
        await firstClose.promise;
      }
      portals = portals.filter((entry) => entry.id !== params.id);
      return { closed: true };
    });
    const { page } = await mountPage(source.context);
    await waitForFrame(page);
    const close = () => page.querySelector<HTMLButtonElement>(".portals-preview__close")!;
    close().click();
    close().click();
    await waitForSolid(() => expect(close().disabled).toBe(true));
    page.querySelectorAll<HTMLButtonElement>(".portals-rail__item")[1]!.click();
    await waitForTitle(page, other.title);
    // A list sampled before the second close must not be its final reconciliation.
    source.request.mockReturnValueOnce(staleList.promise);
    source.emitPortals(portals);
    await waitForSolid(() => expect(callsTo(source, "portal.list")).toHaveLength(2));
    close().click();
    await waitForRequest(source, "portal.close", { id: other.id });
    await waitForTitle(page, portal.title);
    staleList.resolve({ portals: [portal, other] });
    await staleList.promise;
    await page.updateComplete;
    expect(close().disabled).toBe(true);
    expectText(page).not.toContain(other.title);
    expect(callsTo(source, "portal.close").map(([, params]) => params.id)).toEqual([
      portal.id,
      other.id,
    ]);
    if (outcome === "failure") {
      firstClose.reject(new Error("First app still open"));
      await waitForText(page, "First app still open");
      expect(close().disabled).toBe(false);
    } else {
      firstClose.resolve({ closed: true });
      await waitForText(page, "Ask the agent to start a portal:");
    }
    expectText(page).not.toContain(other.title);
  },
);
it("requires write access instead of opening a portal without credentials", async () => {
  const source = createContext(
    ["portal.list"],
    async () => portalResponse({ ...portal, tokenQuery: undefined, url: undefined }),
    ["operator.read"],
  );
  const { page } = await mountPage(source.context);
  await waitForText(page, "You need write access to view this portal.");
  expect(frameOf(page)).toBeNull();
  expect(page.querySelector(".portals-preview__url")).toBeNull();
  expect(probePortalReachable).not.toHaveBeenCalled();
});
it("shows an unreachable notice without mounting the iframe and retries", async () => {
  const pending = createDeferred<PortalReachability>();
  probePortalReachable.mockResolvedValueOnce("unreachable").mockReturnValueOnce(pending.promise);
  const source = closeContext({ closed: true });
  const { page } = await mountPage(source.context);
  await waitForText(page, "Portal isn’t reachable");
  expect(frameOf(page)).toBeNull();
  page.querySelector<HTMLButtonElement>(".portals-preview__close")?.click();
  await waitForRequest(source, "portal.close", { id: portal.id });
  const retry = [...page.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Retry",
  );
  expect(retry).toBeDefined();
  retry?.click();
  await waitForText(page, "Loading portal");
  expectText(page).not.toContain("Portal isn’t reachable");
  expect(frameOf(page)).toBeNull();
  pending.resolve("reachable");
  await waitForFrame(page);
  expect(probePortalReachable).toHaveBeenCalledTimes(2);
});
it("does not publish a late probe from the previous Gateway", async () => {
  const oldProbe = createDeferred<"reachable">();
  probePortalReachable
    .mockImplementationOnce(() => oldProbe.promise)
    .mockResolvedValueOnce("unreachable");
  const first = createContext(["portal.list"], async () => portalResponse());
  const { page, provider } = await mountPage(first.context);
  await waitForSolid(() => expect(probePortalReachable).toHaveBeenCalledTimes(1));
  const second = createContext(["portal.list"], async () => portalResponse());
  provider.setContext(second.context);
  await page.updateComplete;
  await waitForText(page, "Portal isn’t reachable");
  oldProbe.resolve("reachable");
  await page.updateComplete;
  expect(frameOf(page)).toBeNull();
  expectText(page).toContain("Portal isn’t reachable");
  expect(probePortalReachable).toHaveBeenCalledTimes(2);
});
it.each([
  ["http://127.0.0.1:43123/", "reachable", "blocked", "remote-ingress-required"],
  ["http://preview.example.test:43123/", "reachable", "new-tab-required", "new-tab-required"],
  ["https://preview.example.test/", "unreachable", "blocked", "network-unreachable"],
  ["https://preview.example.test/", "blocked", "unverified", "probe-blocked"],
] as const)("reports %s/%s as %s (%s)", async (url, probe, status, reason) => {
  probePortalReachable.mockResolvedValue(probe);
  const source = createContext(["portal.list", "ui.command.result"], async (method) =>
    method === "portal.list"
      ? portalResponse({ ...portal, publicUrl: url, url: url + "?openclaw_portal=synthetic" })
      : { ok: true },
  );
  const { page } = await mountPage(source.context, portal.id);
  toggle(page, { portalId: portal.id, requestId: "request-one" });
  await waitForSolid(() => expectReceipt(source, "request-one", status, reason));
  expect(callsTo(source, "ui.command.result")).toHaveLength(1);
});
describe("expanded view", () => {
  const other = { ...portal, id: "p4000", title: "Other app", port: 4000, createdAtMs: 2_000 };
  const expandedSource = (portals: Protocol.PortalSummary[] = [portal, other]) =>
    createContext(["portal.list", "portal.close"], async () => ({ portals }));
  const section = (page: Page) => page.querySelector<HTMLElement>(".portals-preview");

  it("fills the content area with the routed portal and restores by button or Escape", async () => {
    const source = expandedSource();
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: other.id,
      expanded: true,
    });
    await waitForTitle(page, other.title);
    const frame = frameOf(page);
    expect(section(page)?.hasAttribute("data-expanded")).toBe(true);
    // The page header and the portal list step aside; nothing covers the shell around the page.
    expect(page.querySelector(".hub-page-header")).toBeNull();
    expect(page.querySelector(".portals-rail")).toBeNull();
    expect(section(page)?.hasAttribute("popover")).toBe(false);
    expect(page.querySelector(".portals-preview__title")?.textContent).toBe(other.title);
    buttonOf(page, "Show all portals")?.click();
    expect(source.replace).toHaveBeenLastCalledWith("portals", { search: "?portal=p4000" });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(source.replace).toHaveBeenCalledTimes(2);
    await updatePage(page, { expanded: false });
    await waitForSolid(() => expect(page.querySelector(".portals-rail")).not.toBeNull());
    // The same frame stays mounted, so restoring the list never reloads the app.
    expect(frameOf(page)).toBe(frame);
    expect(page.querySelector(".hub-page-header")).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(source.replace).toHaveBeenCalledTimes(2);
  });

  it("expands with a history entry and routes list selection", async () => {
    const source = expandedSource();
    const { page } = await mountPage(source.context);
    await waitForTitle(page, portal.title);
    buttonOf(page, `Expand ${portal.title}`)?.click();
    expect(source.navigate).toHaveBeenCalledWith("portals", {
      search: "?portal=p3000&view=expanded",
    });
    const rail = [...page.querySelectorAll<HTMLButtonElement>(".portals-rail__item")];
    rail[1]?.click();
    expect(source.replace).toHaveBeenCalledWith("portals", { search: "?portal=p4000" });
    await waitForTitle(page, other.title);
  });

  it("pins and unpins through the rail preference", async () => {
    const source = expandedSource();
    const { page } = await mountPage(source.context);
    await waitForTitle(page, portal.title);
    buttonOf(page, "Pin")?.click();
    expect(source.navigation.update).toHaveBeenLastCalledWith({ sidebarEntries: ["portal:p3000"] });
    await waitForSolid(() => expect(buttonOf(page, "Unpin")).not.toBeNull());
    buttonOf(page, "Unpin")?.click();
    expect(source.navigation.update).toHaveBeenLastCalledWith({ sidebarEntries: [] });
    await waitForSolid(() => expect(buttonOf(page, "Pin")).not.toBeNull());
  });

  it("keeps generated IDs distinct from permanent names, even when a bookmarked app is gone", async () => {
    const named = { ...other, permanent: { name: portal.id } };
    const source = expandedSource([named, portal]);
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: portal.id,
      expanded: true,
    });
    await waitForTitle(page, portal.title);
    await updatePage(page, { routePortalId: ".p3000" });
    await waitForTitle(page, other.title);
    buttonOf(page, "Pin")!.click();
    expect(source.navigation.snapshot.sidebarEntries).toEqual(["portal:.p3000"]);
    await updatePage(page, { routePortalId: "gone" });
    await waitForSolid(() => expect(frameOf(page)).toBeNull());
    buttonOf(page, "Show all portals")!.click();
    expect(source.replace).toHaveBeenCalledWith("portals", { search: "" });
  });

  it("lets a read-only visitor leave an unpinned expanded portal without launching it", async () => {
    const source = expandedSource([{ ...portal, tokenQuery: undefined, url: undefined }]);
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: portal.id,
      expanded: true,
    });
    await waitForText(page, "Write access required");
    expect(frameOf(page)).toBeNull();
    buttonOf(page, "Show all portals")!.click();
    expect(source.replace).toHaveBeenCalledWith("portals", { search: "?portal=p3000" });
  });

  it("keeps the new-tab decision when expanded", async () => {
    const http = {
      ...portal,
      url: "http://preview.example.test:43123/?openclaw_portal=synthetic",
      publicUrl: "http://preview.example.test:43123/",
    };
    const source = expandedSource([http]);
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: http.id,
      expanded: true,
    });
    await waitForText(page, "Open this HTTP portal in a new tab");
    expect(section(page)?.hasAttribute("data-expanded")).toBe(true);
    expect(frameOf(page)).toBeNull();
  });

  it("marks permanent portals and addresses them by config name", async () => {
    const permanent = { ...other, permanent: { name: "notes" } };
    const source = expandedSource([portal, permanent]);
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: "notes",
      expanded: true,
    });
    await waitForTitle(page, other.title);
    expect(section(page)?.hasAttribute("data-expanded")).toBe(true);
    buttonOf(page, "Pin")?.click();
    // The pin uses the config name, which survives a port change.
    expect(source.navigation.update).toHaveBeenLastCalledWith({ sidebarEntries: ["portal:notes"] });
    await updatePage(page, { expanded: false });
    await waitForSolid(() =>
      expect(page.querySelector(".portals-rail__permanent")?.getAttribute("title")).toBe(
        "Kept open by Gateway config. If closed, it comes back when the Gateway restarts or when you reopen it.",
      ),
    );
    expect(page.querySelectorAll(".portals-rail__permanent")).toHaveLength(1);
  });

  it("shows only the app for a pinned portal, with no bar and nothing that closes it", async () => {
    const source = expandedSource();
    source.navigation.snapshot.sidebarEntries = ["portal:p4000"];
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: other.id,
      expanded: true,
    });
    await waitForTitle(page, other.title);
    expect(section(page)?.hasAttribute("data-expanded")).toBe(true);
    expect(page.querySelector(".portals-preview__header")).toBeNull();
    expect(page.querySelector(".portals-preview__close")).toBeNull();
    expect(buttonOf(page, "Unpin")).toBeNull();
    expect(buttonOf(page, "Show all portals")).toBeNull();
    // Nothing in the view takes focus but the app, so Tab and Shift+Tab move between it and the shell.
    expect(section(page)?.querySelectorAll("button, a[href], [tabindex]")).toHaveLength(0);
    expect(frameOf(page)?.hasAttribute("tabindex")).toBe(false);
    // Escape belongs to the shell's own controls; it no longer leaves a pinned portal.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(source.replace).not.toHaveBeenCalled();
    // Unpinning elsewhere (the rail or the Portals list) brings back the unpinned bar in place.
    const frame = frameOf(page);
    source.navigation.update({ sidebarEntries: [] });
    await waitForSolid(() => expect(buttonOf(page, "Pin")).not.toBeNull());
    expect(page.querySelector(".portals-preview__title")?.textContent).toBe(other.title);
    expect(page.querySelector(".portals-preview__close")).toBeNull();
    expect(page.querySelector(".portals-preview__url")).toBeNull();
    // Pinning from that bar removes it again without reloading the app.
    buttonOf(page, "Pin")!.click();
    await waitForSolid(() => expect(page.querySelector(".portals-preview__header")).toBeNull());
    expect(frameOf(page)).toBe(frame);
  });

  it.each([
    ["needs a new tab", "new-tab", "Open this HTTP portal in a new tab"],
    ["is unreachable", "unreachable", "Portal isn’t reachable"],
    ["needs write access", "write", "Write access required"],
  ] as const)("keeps the message when a pinned portal %s", async (_name, kind, message) => {
    const target =
      kind === "new-tab"
        ? {
            ...other,
            url: "http://preview.example.test:43123/?openclaw_portal=synthetic",
            publicUrl: "http://preview.example.test:43123/",
          }
        : kind === "write"
          ? { ...other, tokenQuery: undefined, url: undefined }
          : other;
    if (kind === "unreachable") {
      probePortalReachable.mockResolvedValue("unreachable");
    }
    const source = expandedSource([target]);
    source.navigation.snapshot.sidebarEntries = ["portal:p4000"];
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: other.id,
      expanded: true,
    });
    await waitForText(page, message);
    expect(section(page)?.hasAttribute("data-expanded")).toBe(true);
    expect(page.querySelector(".portals-preview__header")).toBeNull();
    expect(frameOf(page)).toBeNull();
  });

  it("asks before closing; Cancel changes nothing and the confirmation closes", async () => {
    const source = expandedSource();
    const { page } = await mountPage(source.context);
    await waitForTitle(page, portal.title);
    showConfirmDialog.mockResolvedValueOnce(false);
    buttonOf(page, `Close ${portal.title}`)!.click();
    await waitForSolid(() => expect(showConfirmDialog).toHaveBeenCalledOnce());
    expect(showConfirmDialog.mock.calls[0]![0]).toMatchObject({
      title: "Close Seeded app?",
      message: "Its link stops working immediately. The agent or an operator has to open it again.",
      confirmLabel: "Close portal",
      danger: true,
    });
    await page.updateComplete;
    expect(callsTo(source, "portal.close")).toHaveLength(0);
    expect(frameOf(page)).not.toBeNull();
    buttonOf(page, `Close ${portal.title}`)!.click();
    await waitForRequest(source, "portal.close", { id: portal.id });
    expect(showConfirmDialog).toHaveBeenCalledTimes(2);
  });

  it("asks before closing from the side panel menu", async () => {
    const source = createContext(["portal.list", "portal.close"], async (method) =>
      method === "portal.list" ? portalResponse() : { closed: true },
    );
    const { page } = await mountPage(source.context, portal.id);
    await waitForTitle(page, portal.title);
    showConfirmDialog.mockResolvedValueOnce(false);
    buttonOf(page, "Portal options")!.click();
    await waitForSolid(() => expect(menuItem(page, "Close portal")).not.toBeNull());
    menuItem(page, "Close portal")!.click();
    await waitForSolid(() => expect(showConfirmDialog).toHaveBeenCalledOnce());
    await page.updateComplete;
    expect(callsTo(source, "portal.close")).toHaveLength(0);
    expect(frameOf(page)).not.toBeNull();
  });

  it("lists a closed permanent portal and reopens it in place, also behind its pin", async () => {
    const permanent = { ...other, permanent: { name: "notes" } };
    const closedPermanent = [{ name: "notes", title: other.title, port: other.port }];
    let open = true;
    const source = createContext(["portal.list", "portal.close", "portal.open"], async (method) => {
      if (method === "portal.close") {
        open = false;
        return { closed: true };
      }
      if (method === "portal.open") {
        open = true;
        return permanent;
      }
      return open ? { portals: [portal, permanent] } : { portals: [portal], closedPermanent };
    });
    const { page } = await mountPage(source.context, undefined, undefined, {
      routePortalId: "notes",
      expanded: false,
    });
    await waitForTitle(page, other.title);
    buttonOf(page, "Close Other app until the Gateway restarts")!.click();
    await waitForRequest(source, "portal.close", { id: permanent.id });
    expect(showConfirmDialog.mock.calls[0]![0].message).toBe(
      "Its link stops working immediately. It’s declared in Gateway config, so it comes back when the Gateway restarts, or you can reopen it from Portals.",
    );
    // The route still names it: the Reopen view, never the other portal.
    await waitForText(page, "Other app is closed");
    expect(frameOf(page)).toBeNull();
    const closedItem = page.querySelector<HTMLButtonElement>(".portals-rail__item--closed");
    expect(closedItem?.getAttribute("aria-current")).toBe("true");
    expect(closedItem?.textContent).toContain("Closed");
    // Its rail pin opens the same view filling the content area, without a bar.
    await updatePage(page, { expanded: true });
    await waitForSolid(() =>
      expect(section(page)?.closest(".portals-layout--expanded")).not.toBeNull(),
    );
    expect(page.querySelector(".portals-rail")).toBeNull();
    expect(page.querySelector(".portals-preview__header")).toBeNull();
    const reopen = [...page.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Reopen",
    )!;
    reopen.click();
    await waitForRequest(source, "portal.open", { port: other.port });
    await waitForTitle(page, other.title);
    expectText(page).not.toContain("Other app is closed");
  });

  it("keeps a closed permanent portal's header aligned with its view beside the sidebar", async () => {
    const closed = { name: "notes", title: other.title, port: other.port };
    const source = createContext(["portal.list", "portal.open"], async () => ({
      portals: [portal],
      closedPermanent: [closed],
    }));
    const application = createSolidApplicationContextProvider(source.context);
    const layout = {
      owner: new ShellLayoutOwner(),
      host: document.body,
      sidebarAlongsidePage: true,
    };
    const { container } = mountSolid(
      () => (
        <ShellLayoutProvider value={layout}>
          <PortalsPage presented routePortalId={closed.name} />
        </ShellLayoutProvider>
      ),
      { wrapper: application.wrapper },
    );
    await waitForSolid(() => {
      expect(container.textContent).toContain(`${closed.title} is closed`);
      expect(container.querySelector(".hub-page-header--wide h1")?.textContent).toBe(closed.title);
      expect(container.querySelector(".hub-page-header--wide .page-subtitle")?.textContent).toBe(
        `Port ${closed.port}`,
      );
    });
  });

  it("reads deep links", () => {
    expect(readPortalsRoute({ search: "?portal=%20p3000%20&view=expanded" })).toEqual({
      portalId: "p3000",
      expanded: true,
    });
    expect(readPortalsRoute({ search: "?view=expanded" })).toEqual({
      portalId: null,
      expanded: false,
    });
    expect(portalsRouteSearch({ portalId: "a b", expanded: false })).toBe("?portal=a+b");
  });
});
it("opens the Portals page expanded from the desktop side panel", async () => {
  const source = createContext(["portal.list"], async () => portalResponse());
  const { page } = await mountPage(source.context, portal.id);
  await waitForTitle(page, portal.title);
  buttonOf(page, "Portal options")!.click();
  await waitForSolid(() =>
    expect(page.querySelector('[role="menu"]')?.getAttribute("data-state")).toBe("open"),
  );
  menuItem(page, `Expand ${portal.title}`)?.click();
  expect(source.navigate).toHaveBeenCalledWith("portals", {
    search: "?portal=p3000&view=expanded",
  });
});
