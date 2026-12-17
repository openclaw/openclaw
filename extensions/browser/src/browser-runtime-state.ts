import type { OpenClawPluginGatewayEvents } from "openclaw/plugin-sdk/plugin-entry";
import type {
  PluginStateKeyedStore,
  SessionEntryCurrentCheck,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import type { SessionBrowserDashboard } from "./browser-dashboard.types.js";

export type BrowserLoginField = {
  label: string;
  type: string;
  secret: boolean;
};

export type BrowserLoginRequest = {
  cancelled?: false;
  id: string;
  sessionKey: string;
  agentId: string;
  tab: { target: "host"; profile: string; targetId: string };
  expectedTarget: Awaited<ReturnType<PluginRuntime["system"]["captureSessionEventTarget"]>>;
  sending?: boolean;
  submitting?: boolean;
  viewer?: AbortSignal;
  form?: {
    origin: string;
    publicKey: string;
    inputs: string[];
    fields?: BrowserLoginField[];
  };
  closed?: true;
};

export type BrowserLoginReservation =
  | BrowserLoginRequest
  | { cancelled: true; tab: BrowserLoginRequest["tab"] };

export type BrowserDashboardRegistration = {
  kind: "dashboard-registration";
  targetId: string;
  profile: string | undefined;
  closeDispatched?: true;
};
export type BrowserSessionTabOperationKey = string | symbol | BrowserDashboardRegistration;

export type BrowserSessionTabAuthority = {
  runtime?: BrowserStateRuntime;
  assertCurrent?: () => void;
  sessionEntryCurrent?: SessionEntryCurrentCheck;
  dashboardRegistration?: BrowserDashboardRegistration;
};

export type BrowserStateRuntime = {
  sessionTabs: PluginStateKeyedStore<unknown>;
  sessionTabInitialization?: Promise<void>;
  sessionTabOperations: Map<BrowserSessionTabOperationKey, Promise<void>>;
  gateway?: PluginRuntime["gateway"];
  system?: Pick<PluginRuntime["system"], "captureSessionEventTarget" | "enqueueSessionEvent">;
  loginRequests?: Map<string, BrowserLoginReservation>;
  activeTabObservers?: Map<AbortController, string>;
  dashboardOperations: Map<string, Promise<void>>;
  gatewayEvents?: OpenClawPluginGatewayEvents;
  sessionDashboards?: Map<string, SessionBrowserDashboard>;
};

const {
  setRuntime: setBrowserStateRuntime,
  getRuntime: getBrowserStateRuntime,
  tryGetRuntime: getOptionalBrowserStateRuntime,
} = createPluginRuntimeStore<BrowserStateRuntime>({
  pluginId: "browser",
  errorMessage: "Browser state runtime not initialized",
});

export { getBrowserStateRuntime, getOptionalBrowserStateRuntime, setBrowserStateRuntime };

export function createBrowserTabObservation(viewer?: AbortSignal) {
  const runtime = getOptionalBrowserStateRuntime();
  const controller = new AbortController();
  let cancelled = false;
  return {
    signal: controller.signal,
    get cancelled() {
      return cancelled;
    },
    select(targetId: string) {
      const login = runtime?.loginRequests?.get(targetId);
      if (
        login &&
        (login.cancelled || login.closed || !viewer || viewer.aborted || login.viewer !== viewer)
      ) {
        cancelled = login.cancelled === true || login.closed === true;
        controller.abort(new DOMException("This tab is private during sign-in.", "AbortError"));
      }
      controller.signal.throwIfAborted();
      if (runtime) {
        (runtime.activeTabObservers ??= new Map()).set(controller, targetId);
      }
    },
    release() {
      runtime?.activeTabObservers?.delete(controller);
    },
  };
}

export function stopBrowserTabObservations(runtime: BrowserStateRuntime, targetId: string) {
  for (const [controller, selected] of runtime.activeTabObservers ?? []) {
    if (selected === targetId) {
      controller.abort(new DOMException("This tab is private during sign-in.", "AbortError"));
    }
  }
}

export function browserLoginForTab(targetId: string, runtime = getOptionalBrowserStateRuntime()) {
  const login = runtime?.loginRequests?.get(targetId);
  return login?.cancelled ? undefined : login;
}

export function browserLoginForSession(
  sessionKey: string,
  runtime = getOptionalBrowserStateRuntime(),
) {
  for (const login of runtime?.loginRequests?.values() ?? []) {
    if (!login.cancelled && login.sessionKey === sessionKey) {
      return login;
    }
  }
  return undefined;
}

export function settleBrowserLogin(
  runtime: BrowserStateRuntime,
  login: BrowserLoginRequest,
  keepHidden: boolean,
) {
  const requests = runtime.loginRequests;
  if (requests?.get(login.tab.targetId) !== login) {
    return;
  }
  stopBrowserTabObservations(runtime, login.tab.targetId);
  if (keepHidden) {
    requests.set(login.tab.targetId, { cancelled: true, tab: login.tab });
  } else {
    requests.delete(login.tab.targetId);
  }
  try {
    runtime.gatewayEvents?.emit("login_ended", login.id, { scope: "operator.admin" });
  } catch {
    createSubsystemLogger("browser").warn("Could not dismiss sign-in in other Browser panels.");
  }
}

export function assertBrowserSessionTabAuthority(authority: BrowserSessionTabAuthority) {
  const runtime = authority.runtime ?? getBrowserStateRuntime();
  if (getOptionalBrowserStateRuntime() !== runtime) {
    throw new Error("Browser session tab store owner changed");
  }
  authority.assertCurrent?.();
}

export function captureBrowserSessionTabAuthority(
  authority: BrowserSessionTabAuthority = {},
): BrowserSessionTabAuthority {
  return {
    ...authority,
    runtime: authority.runtime ?? getOptionalBrowserStateRuntime() ?? undefined,
  };
}

export function isBrowserStateRuntimeCurrent(
  runtime: BrowserStateRuntime | undefined,
  isCurrent?: () => boolean,
): boolean {
  return (!runtime || getOptionalBrowserStateRuntime() === runtime) && isCurrent?.() !== false;
}

export function getPendingBrowserDashboardRegistrations(
  runtime: BrowserStateRuntime,
  targetId: string | undefined,
  profile: string | undefined,
): Array<{ registration: BrowserDashboardRegistration; settled: Promise<void> }> {
  return [...runtime.sessionTabOperations].flatMap(([key, settled]) =>
    typeof key === "object" &&
    key.kind === "dashboard-registration" &&
    (!targetId || key.targetId === targetId) &&
    (!profile || key.profile === profile)
      ? [{ registration: key, settled }]
      : [],
  );
}
