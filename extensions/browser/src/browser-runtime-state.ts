import type { OpenClawPluginGatewayEvents } from "openclaw/plugin-sdk/plugin-entry";
import type {
  PluginStateKeyedStore,
  SessionEntryCurrentCheck,
} from "openclaw/plugin-sdk/plugin-state-runtime";
// Browser plugin runtime state shared across lazy bundles and duplicate SDK module instances.
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import type { SessionBrowserDashboard } from "./browser-dashboard.types.js";

type BrowserLoginRequest = {
  cancelled?: false;
  id: string;
  sessionKey: string;
  agentId: string;
  tab: { target: "host"; profile: string; targetId: string };
  expectedTarget: Awaited<ReturnType<PluginRuntime["system"]["captureSessionEventTarget"]>>;
  sending?: boolean;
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
  activeToolTabs?: Map<AbortController, string>;
  dashboardOperations: Map<string, Promise<void>>;
  dashboardEvents?: OpenClawPluginGatewayEvents;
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
