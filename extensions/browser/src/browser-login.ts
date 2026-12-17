import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { z } from "zod";
import {
  type BrowserLoginReservation,
  type BrowserLoginRequest,
  browserLoginForTab,
  browserLoginForSession,
  settleBrowserLogin,
  getBrowserStateRuntime,
  getOptionalBrowserStateRuntime,
  getPendingBrowserDashboardRegistrations,
  isBrowserStateRuntimeCurrent,
} from "./browser-runtime-state.js";
import { PRIVATE_INPUT_TYPES } from "./browser-tool-action-facts.js";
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

export function resolveBrowserPanelSessionKey(key?: string) {
  return key && key.trim().length <= 512 ? resolveBrowserSessionKey(key) : undefined;
}

export function createBrowserToolTabGuard() {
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
      if (login !== undefined) {
        cancelled = login.cancelled === true || login.closed === true;
        controller.abort();
      }
      controller.signal.throwIfAborted();
      if (runtime) {
        (runtime.activeToolTabs ??= new Map()).set(controller, targetId);
      }
    },
    release() {
      runtime?.activeToolTabs?.delete(controller);
    },
  };
}

const privateFields = z
  .array(
    z.strictObject({
      label: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
      type: z.enum(PRIVATE_INPUT_TYPES),
      secret: z.boolean(),
    }),
  )
  .min(1);

export function privateFormInstruction(call: string, inputs?: string[]) {
  const details = inputs?.length
    ? `This page needs exactly ${inputs.length} field(s) in order: ${inputs.map((type) => (type === "one-time-code" ? "text (one-time code)" : type)).join(", ")}.`
    : "Use the fields shown on this page, in order.";
  return `${details} Call browser with ${call} and add fields, an array of objects with label (short description), type (HTML input type) and secret (boolean). Never include answers.`;
}

function fieldRequest(login: BrowserLoginRequest, inputs: string[]) {
  return (
    "Continue the private form on the reserved tab. Omit targetId and URL. " +
    privateFormInstruction(
      JSON.stringify({ action: "requestLogin", target: "host", profile: login.tab.profile }),
      inputs,
    )
  );
}

function presentLogin(login: BrowserLoginRequest, fields: unknown) {
  const step = login.form;
  const alreadyShown = Boolean(step?.fields);
  if (step && !step.fields) {
    const parsed = privateFields.safeParse(fields);
    if (
      parsed.success &&
      parsed.data.length === step.inputs.length &&
      parsed.data.every((field, i) => {
        const input = step.inputs[i];
        return (
          input === "text" ||
          input === "one-time-code" ||
          input === "password" ||
          field.type === input ||
          field.type === "text"
        );
      })
    ) {
      step.fields = parsed.data.map((field, index) => ({
        label: field.label,
        type: field.type,
        secret:
          field.secret ||
          field.type === "password" ||
          step.inputs[index] === "password" ||
          step.inputs[index] === "one-time-code",
      }));
    }
  }
  try {
    if (!alreadyShown) {
      getBrowserStateRuntime().gatewayEvents?.emit("login_requested", login.sessionKey, {
        scope: "operator.admin",
      });
    }
  } catch {
    logger.warn("Could not show the sign-in request in chat.");
  }
  if (step && !step.fields) {
    return {
      status: "login_fields_required",
      targetId: login.tab.targetId,
      message: fieldRequest(login, step.inputs),
    };
  }
  return {
    status: "login_requested",
    targetId: login.tab.targetId,
    profile: login.tab.profile,
    message:
      "The user has the private form. Do other work or end your turn. Only request another card when prompted. Leave this tab alone until the Browser sign-in completed event. No answers are returned.",
  };
}

export async function nextBrowserLoginForm(
  login: BrowserLoginRequest,
  step: NonNullable<BrowserLoginRequest["form"]>,
) {
  const system = getBrowserStateRuntime().system;
  if (
    !system ||
    login.closed ||
    login.sending ||
    browserLoginForSession(login.sessionKey) !== login
  ) {
    throw new Error("This sign-in request has ended.");
  }
  login.form = step;
  const receipt = system.enqueueSessionEvent(fieldRequest(login, step.inputs), {
    agentId: login.agentId,
    sessionKey: login.sessionKey,
    expectedTarget: login.expectedTarget,
    idempotencyKey: randomUUID(),
    presentation: "internal",
  });
  const accepted = await receipt.accepted;
  if (!accepted.ok) {
    throw new Error("Couldn’t continue sign-in.");
  }
}

export async function requestBrowserLogin(params: {
  fields?: unknown;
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
  if (
    previous &&
    previous.tab.profile === profile &&
    (previous.tab.targetId === targetId || (!targetId && previous.form && !previous.form.fields)) &&
    !params.targetUrl
  ) {
    signal?.throwIfAborted();
    getBrowserRequestScope()?.assertInvocationCurrent?.();
    if (
      previous.closed ||
      previous.sending ||
      previous.submitting ||
      previous.agentId !== agentId
    ) {
      throw new Error("This sign-in request is unavailable.");
    }
    return presentLogin(previous, params.fields);
  }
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
  if (!tab || !/^https?:/.test(tab.url) || tab.urlUnavailableReason) {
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
  const requests = (runtime.loginRequests ??= new Map<string, BrowserLoginReservation>());
  const pending = browserLoginForSession(sessionKey, runtime);
  if (
    pending &&
    (pending.closed || pending.tab.targetId !== tab.targetId || pending.tab.profile !== profile)
  ) {
    throw new Error(
      "There’s already a sign-in request in this conversation. Continue other work until it finishes.",
    );
  }
  if (!pending && requests.has(tab.targetId)) {
    throw new Error("This tab is reserved for sign-in. Use another tab.");
  }
  const login: BrowserLoginRequest = pending ?? {
    id: randomUUID(),
    sessionKey,
    agentId,
    expectedTarget,
    tab: { target: "host" as const, profile, targetId: tab.targetId },
  };
  requests.set(tab.targetId, login);
  for (const [controller, selected] of runtime.activeToolTabs ?? []) {
    if (selected === tab.targetId) {
      controller.abort();
    }
  }
  if (!pending && runtime.gatewayEvents) {
    const { browserLoginForm } = await import("./browser-login-form.js");
    const step = await browserLoginForm(
      sessionKey,
      undefined,
      () => getBrowserRequestScope()?.assertInvocationCurrent?.(),
      signal,
    );
    signal?.throwIfAborted();
    if (browserLoginForSession(sessionKey) !== login || login.closed || login.sending) {
      throw new Error("This sign-in request has ended.");
    }
    if (
      step &&
      "inputs" in step &&
      step.inputs &&
      step.publicKey &&
      step.origin &&
      step.origin === URL.parse(tab.url)?.origin
    ) {
      login.form = { inputs: step.inputs, origin: step.origin, publicKey: step.publicKey };
    }
  }
  return { ...presentLogin(login, params.fields), tabId: tab.tabId, label: tab.label };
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
    throw new Error("Sign-in is still in progress.");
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
        ? `Browser sign-in cancelled for ${tab}. The tab remains unavailable. Continue any remaining work that doesn't need this login.`
        : `Browser sign-in completed. The user handed back tab ${tab}. Resume the original task on that tab.`,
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
    settleBrowserLogin(runtime, login, cancelled && !login.closed);
    void receipt.settled.then((outcome) => {
      if (outcome.status === "failed") {
        logger.warn("Browser sign-in notification failed after acceptance.");
      }
    });
    return true;
  } finally {
    login.sending = false;
  }
}

export function cancelStoppedBrowserLogins(profile: string) {
  for (const login of getOptionalBrowserStateRuntime()?.loginRequests?.values() ?? []) {
    if (login.tab.profile === profile) {
      void closeBrowserLogin(login.tab.targetId);
    }
  }
}

export async function closeBrowserLogin(targetId: string) {
  const requests = getOptionalBrowserStateRuntime()?.loginRequests;
  const login = browserLoginForTab(targetId);
  if (login) {
    login.closed = true;
    if (login.sending || login.submitting) {
      return;
    }
    try {
      await finishBrowserLogin(login.sessionKey, login.id, true);
    } catch {
      logger.warn("Could not notify the agent that the sign-in tab closed.");
      return;
    }
  }
  requests?.delete(targetId);
}
