import type { OpenClawPluginGatewayEvents } from "openclaw/plugin-sdk/plugin-entry";
import type {
  PluginStateKeyedStore,
  SessionEntryCurrentCheck,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import type { SessionBrowserDashboard } from "./browser-dashboard.types.js";

export type BrowserLoginRequest = {
  id: string;
  sessionKey: string;
  agentId: string;
  tab: { target: "host"; profile: string; targetId: string };
  expectedTarget: Awaited<ReturnType<PluginRuntime["system"]["captureSessionEventTarget"]>>;
  origin: string;
  sending?: boolean;
  submitting?: boolean;
  manual?: boolean;
  closed?: true;
  timer?: ReturnType<typeof setTimeout>;
};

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
  loginRequests?: Map<string, BrowserLoginRequest>;
  activeTabObservers?: Map<AbortController, { targetId: string; inputBrowser?: string }>;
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

export const BROWSER_INPUT_INTERRUPTED = "The user stepped in during browser input.";

export function createBrowserTabObservation(operatorUi = false) {
  const runtime = getOptionalBrowserStateRuntime();
  const controller = new AbortController();
  const isBlocked = (targetId: string) => {
    const login = runtime?.loginRequests?.get(targetId);
    return Boolean(login && (!operatorUi || !login.manual || login.closed));
  };
  return {
    signal: controller.signal,
    isBlocked,
    select(targetId: string) {
      if (isBlocked(targetId)) {
        controller.abort();
      }
      controller.signal.throwIfAborted();
      if (runtime) {
        (runtime.activeTabObservers ??= new Map()).set(controller, { targetId });
      }
    },
    startInput(browser: string) {
      const tab = runtime?.activeTabObservers?.get(controller);
      if (tab) {
        tab.inputBrowser = browser;
      }
    },
    interrupt() {
      controller.abort(BROWSER_INPUT_INTERRUPTED);
      controller.signal.throwIfAborted();
    },
    get interrupted() {
      return controller.signal.reason === BROWSER_INPUT_INTERRUPTED;
    },
    release() {
      runtime?.activeTabObservers?.delete(controller);
    },
  };
}

export function interruptBrowserInput(browser: string, targetId?: string) {
  const runtime = getOptionalBrowserStateRuntime();
  for (const [controller, tab] of runtime?.activeTabObservers ?? []) {
    if (tab.inputBrowser === browser && (!targetId || tab.targetId === targetId)) {
      controller.abort(BROWSER_INPUT_INTERRUPTED);
    }
  }
}

export function stopBrowserTabObservations(runtime: BrowserStateRuntime, targetId: string) {
  for (const [controller, selected] of runtime.activeTabObservers ?? []) {
    if (selected.targetId === targetId) {
      controller.abort();
    }
  }
}

export function browserLoginForTab(targetId: string, runtime = getOptionalBrowserStateRuntime()) {
  return runtime?.loginRequests?.get(targetId);
}

export function browserLoginForSession(
  sessionKey: string,
  runtime = getOptionalBrowserStateRuntime(),
) {
  for (const login of runtime?.loginRequests?.values() ?? []) {
    if (login.sessionKey === sessionKey) {
      return login;
    }
  }
  return undefined;
}

export function settleBrowserLogin(runtime: BrowserStateRuntime, login: BrowserLoginRequest) {
  const requests = runtime.loginRequests;
  if (requests?.get(login.tab.targetId) !== login) {
    return;
  }
  if (login.timer) {
    clearTimeout(login.timer);
    login.timer = undefined;
  }
  stopBrowserTabObservations(runtime, login.tab.targetId);
  requests.delete(login.tab.targetId);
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
