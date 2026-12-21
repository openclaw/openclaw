import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import {
  type BrowserLoginRequest,
  browserLoginForTab,
  browserLoginForSession,
  settleBrowserLogin,
  stopBrowserTabObservations,
  getBrowserStateRuntime,
  getOptionalBrowserStateRuntime,
  getPendingBrowserDashboardRegistrations,
  isBrowserStateRuntimeCurrent,
} from "./browser-runtime-state.js";
import { isBrowserInputPaused } from "./browser-tool.operator-control.js";
import type { BrowserTab, BrowserTabsResult } from "./browser/client.types.js";
import { getBrowserRequestScope } from "./browser/request-scope.js";
import { resolveBrowserSessionKey } from "./browser/session-tab-identity.js";
import { touchSessionBrowserTab } from "./browser/session-tab-registry.js";
import {
  findRetainedBrowserDashboardTab,
  readBrowserDashboardTabs,
} from "./browser/session-tab-store.js";
import { resolveTargetIdFromTabs } from "./browser/target-id.js";

const logger = createSubsystemLogger("browser");
const LOGIN_REQUEST_TTL_MS = 15 * 60_000;

export function resolveBrowserPanelSessionKey(key?: string) {
  return key && key.trim().length <= 512 ? resolveBrowserSessionKey(key) : undefined;
}

export function refreshBrowserLoginTimeout(login: BrowserLoginRequest) {
  if (login.timer) {
    clearTimeout(login.timer);
  }
  login.timer = setTimeout(() => {
    if (browserLoginForTab(login.tab.targetId) === login) {
      void closeBrowserLogin(login.tab.targetId, "expired");
    }
  }, LOGIN_REQUEST_TTL_MS);
  login.timer.unref?.();
}

export async function requestBrowserLogin(params: {
  agentId: string;
  sessionKey: string;
  profile: string;
  targetId?: string;
  targetUrl?: string;
  listTabs: (profile: string) => Promise<BrowserTabsResult>;
  signal?: AbortSignal;
}) {
  const { agentId, profile, targetId, signal } = params;
  const sessionKey = resolveBrowserPanelSessionKey(params.sessionKey);
  const runtime = getBrowserStateRuntime();
  const system = runtime.system;
  if (!system || !sessionKey) {
    throw new Error("Ask for sign-in from a conversation with the Browser panel.");
  }
  const previous = browserLoginForSession(sessionKey, runtime);
  const { tabs } = await params.listTabs(profile);
  const url = params.targetUrl && URL.parse(params.targetUrl)?.href;
  let tab: BrowserTab | undefined;
  if (targetId) {
    const resolved = resolveTargetIdFromTabs(targetId, tabs);
    if (resolved.ok) {
      tab = tabs.find((entry) => entry.targetId === resolved.targetId);
    }
  } else if (url) {
    const matches = tabs.filter((entry) => URL.parse(entry.url)?.href === url);
    tab = matches.length === 1 ? matches[0] : undefined;
  }
  const origin = tab && URL.parse(tab.url)?.origin;
  if (!tab || !origin || !/^https?:/.test(origin) || tab.urlUnavailableReason) {
    throw new Error("Use action=tabs and select one website tab by targetId for sign-in.");
  }
  if (params.targetUrl && url !== URL.parse(tab.url)?.href) {
    throw new Error(
      "The tab and URL don’t match. List the open tabs and select the one for sign-in.",
    );
  }
  if (
    [...(runtime.sessionDashboards?.values() ?? [])].some(
      (dashboard) => dashboard.page?.targetId === tab.targetId,
    ) ||
    getPendingBrowserDashboardRegistrations(runtime, tab.targetId, undefined).length > 0 ||
    findRetainedBrowserDashboardTab(
      tab.targetId,
      undefined,
      await readBrowserDashboardTabs(undefined, { runtime }),
    )
  ) {
    throw new Error(
      "Sign-in is unavailable on dashboard tabs. Open the site in a regular browser tab.",
    );
  }
  if (previous && !previous.sending && previous.tab.profile !== profile) {
    await params.listTabs(previous.tab.profile);
  }
  const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey);
  signal?.throwIfAborted();
  getBrowserRequestScope()?.assertInvocationCurrent?.();
  if (!isBrowserStateRuntimeCurrent(runtime)) {
    throw new Error("The browser restarted. Request sign-in again.");
  }
  const requests = (runtime.loginRequests ??= new Map<string, BrowserLoginRequest>());
  const pending = browserLoginForSession(sessionKey, runtime);
  if (
    pending &&
    (pending.closed ||
      pending.sending ||
      pending.agentId !== agentId ||
      pending.tab.targetId !== tab.targetId ||
      pending.tab.profile !== profile)
  ) {
    throw new Error(
      "There’s already a sign-in request in this conversation. Continue other work until it finishes.",
    );
  }
  if (!pending && requests.has(tab.targetId)) {
    throw new Error("Sign-in is already in progress on this tab.");
  }
  const login: BrowserLoginRequest = pending ?? {
    id: randomUUID(),
    sessionKey,
    agentId,
    expectedTarget,
    origin,
    tab: { target: "host" as const, profile, targetId: tab.targetId },
  };
  if (!pending) {
    requests.set(tab.targetId, login);
    refreshBrowserLoginTimeout(login);
    stopBrowserTabObservations(runtime, tab.targetId);
    try {
      runtime.gatewayEvents?.emit("login_requested", sessionKey, { scope: "operator.admin" });
    } catch {
      logger.warn("Could not show the sign-in request in chat.");
    }
  }
  return {
    status: "login_requested",
    targetId: tab.targetId,
    tabId: tab.tabId,
    label: tab.label,
    profile,
    message:
      "The card asks the user to sign in. End your turn without another message and wait for the browser to notify you.",
  };
}

export async function finishBrowserLogin(
  sessionKey: string,
  id: string,
  cancelled: boolean,
  assertCurrent?: () => void,
) {
  const runtime = getBrowserStateRuntime();
  const login = browserLoginForSession(sessionKey, runtime);
  if (!login || login.id !== id || (login.closed && !cancelled) || !runtime.system) {
    throw new Error("This sign-in request has ended.");
  }
  if (login.submitting) {
    throw new Error("Sign-in is in progress.");
  }
  if (login.sending) {
    throw new Error("The agent is already being notified.");
  }
  login.sending = true;
  try {
    if (!cancelled) {
      await touchSessionBrowserTab({
        sessionKey,
        profile: login.tab.profile,
        targetId: login.tab.targetId,
      });
      if (await isBrowserInputPaused(login.tab.profile)) {
        return false;
      }
      if (login.closed || browserLoginForSession(sessionKey) !== login) {
        throw new Error("This sign-in request has ended.");
      }
    }
    assertCurrent?.();
    const tab = JSON.stringify(login.tab);
    const receipt = runtime.system.enqueueSessionEvent(
      cancelled
        ? `Browser sign-in cancelled for ${tab}. Continue only with work that doesn't need this sign-in.`
        : `Browser sign-in returned tab ${tab}. Check whether sign-in succeeded before continuing the original task on that tab.`,
      {
        agentId: login.agentId,
        sessionKey,
        expectedTarget: login.expectedTarget,
        idempotencyKey: login.id,
      },
    );
    const accepted = await receipt.accepted;
    if (!accepted.ok) {
      throw new Error(accepted.error);
    }
    if (!login.closed && login.manual) {
      const { clearLoginInputs } = await import("./browser-login-form.js");
      await clearLoginInputs(login.tab);
    }
    settleBrowserLogin(runtime, login);
    void receipt.settled.then((outcome) => {
      if (outcome.status === "failed") {
        logger.warn("Browser sign-in notification failed after acceptance.");
      }
    });
    return true;
  } finally {
    login.sending = false;
    if (login.closed && browserLoginForTab(login.tab.targetId, runtime) === login) {
      if (cancelled) {
        settleBrowserLogin(runtime, login);
      } else {
        await closeBrowserLogin(login.tab.targetId);
      }
    }
  }
}

export function cancelStoppedBrowserLogins(profile: string) {
  for (const login of getOptionalBrowserStateRuntime()?.loginRequests?.values() ?? []) {
    if (login.tab.profile === profile) {
      void closeBrowserLogin(login.tab.targetId);
    }
  }
}

export async function closeBrowserLogin(targetId: string, reason: "closed" | "expired" = "closed") {
  const runtime = getOptionalBrowserStateRuntime();
  const login = browserLoginForTab(targetId, runtime);
  if (!login || !runtime) {
    return;
  }
  login.closed = true;
  if (reason === "expired" && login.manual) {
    const { clearLoginInputs } = await import("./browser-login-form.js");
    await clearLoginInputs(login.tab);
  }
  if (login.sending || login.submitting) {
    return;
  }
  try {
    await finishBrowserLogin(login.sessionKey, login.id, true);
  } catch {
    logger.warn("Could not notify the agent that the sign-in tab closed.");
    settleBrowserLogin(runtime, login);
  }
}
