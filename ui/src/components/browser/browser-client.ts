import type { GatewayClientRequestOptions } from "@openclaw/gateway-client";
import { resolveSafeTimeoutDelayMs } from "@openclaw/gateway-client/browser";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { buildAssistantMediaUrl } from "../../app/assistant-media.ts";
import { fetchControlUiResource } from "../../app/browser-http.ts";
import { t } from "../../i18n/index.ts";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import { readBlobAsDataUrl } from "../../lib/blob-data-url.ts";
import { resolveUiRequestTimeoutMs, resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import { browserInspectScript } from "./browser-inspect-script.ts";
import { browserRouteParams, browserSessionTabScope } from "./browser-session-tab-list.ts";
import {
  readBrowserTabTarget,
  type BrowserRoute,
  type BrowserTabTarget,
} from "./browser-target.ts";

registerBrowserEnglish();

export type BrowserRequestClient = Pick<GatewayBrowserClient, "request">;

type BrowserSessionTabScope = {
  sessionKey: string;
  referencedTabs: readonly BrowserTabTarget[];
};

export type BrowserDashboardTarget = {
  sessionKey: string;
  agentId?: string;
  name: string;
  instanceId: string;
  sessionScoped?: boolean;
};

export type BrowserDashboard = Awaited<ReturnType<typeof requestBrowserDashboard>>;

export async function requestBrowserDashboard(
  client: BrowserRequestClient,
  params: BrowserDashboardTarget,
  action: "open" | "resume" | "stop" | "inspect" = "open",
) {
  const budget = resolveUiRequestTimeoutMs("ui.browser.dashboard", 120_000);
  const { timeoutMs } = budget;
  const result = asRecord(
    await client.request(
      params.sessionScoped ? "browser.dashboard.request" : "browser.request",
      {
        ...(params.sessionScoped
          ? {
              sessionKey: params.sessionKey,
              ...(params.agentId ? { agentId: params.agentId } : {}),
              dashboard: { name: params.name, instanceId: params.instanceId },
            }
          : { target: "host" }),
        method: action === "stop" ? "DELETE" : action === "inspect" ? "GET" : "POST",
        path: "/dashboard",
        ...(action === "inspect"
          ? { query: params.sessionScoped ? {} : params }
          : {
              body: {
                ...(params.sessionScoped ? {} : params),
                ...(action === "resume" ? { resume: true } : {}),
              },
            }),
        timeoutMs,
      },
      { ...budget, timeoutMs: resolveSafeTimeoutDelayMs(timeoutMs + 30_000) },
    ),
  );
  const browserTab = readBrowserTabTarget(result?.browserTab);
  if (
    typeof result?.sessionKey !== "string" ||
    !result.sessionKey ||
    result.name !== params.name ||
    result.instanceId !== params.instanceId ||
    typeof result.revision !== "number" ||
    !Number.isSafeInteger(result.revision) ||
    typeof result.paused !== "boolean" ||
    typeof result.stopping !== "boolean" ||
    (result.stopping && !result.paused) ||
    typeof result.url !== "string" ||
    (!result.paused && !browserTab && action !== "inspect")
  ) {
    throw new Error(t("browser.dashboardInvalidReply"));
  }
  return {
    sessionKey: result.sessionKey,
    name: params.name,
    instanceId: params.instanceId,
    revision: result.revision,
    paused: result.paused,
    stopping: result.stopping,
    url: result.url,
    ...(browserTab ? { browserTab } : {}),
  };
}

const BROWSER_REQUEST_METHOD = "browser.request";
const BROWSER_SCREENSHOT_FETCH_TIMEOUT_MS = 30_000;

export type BrowserPanelTab = {
  kind: "remote" | "native";
  id: string;
  targetId: string;
  title: string;
  url: string;
  favicon?: string;
  muted?: boolean;
  audible?: boolean;
  urlUnavailableReason?: "navigation_blocked" | "navigation_check_failed" | "private";
};

export type BrowserPageMetrics = NonNullable<Awaited<ReturnType<typeof readBrowserPageMetrics>>>;

export type BrowserInspectedNode = NonNullable<ReturnType<typeof readBrowserInspectedNode>>;

type BrowserRequestEnvelope = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, unknown>;
  timeoutMs?: number;
  body?: unknown;
};

const OPERATOR_INPUT = { operatorInput: true };

function withoutBrowserTarget(value: unknown): Record<string, unknown> {
  const result = { ...asRecord(value) };
  for (const key of ["target", "targetId", "node", "profile"]) {
    delete result[key];
  }
  return result;
}

export function bindBrowserRequestClient(
  client: BrowserRequestClient,
  route?: BrowserRoute,
  current: () => boolean = () => true,
  dashboard?: BrowserDashboardTarget,
  tabScope?: () => BrowserSessionTabScope,
): BrowserRequestClient {
  return {
    async request<T>(
      method: string,
      params?: unknown,
      options?: GatewayClientRequestOptions,
    ): Promise<T> {
      if (!current()) {
        throw new DOMException("Browser request scope ended", "AbortError");
      }
      const envelope = asRecord(params);
      const scopedDashboard = dashboard?.sessionScoped ? dashboard : undefined;
      const session = !dashboard && method === BROWSER_REQUEST_METHOD ? tabScope?.() : undefined;
      const requestMethod = scopedDashboard ? "browser.dashboard.request" : method;
      const routedParams = scopedDashboard
        ? {
            method: envelope?.method,
            path: envelope?.path,
            ...(envelope?.timeoutMs !== undefined ? { timeoutMs: envelope.timeoutMs } : {}),
            ...(envelope?.query ? { query: withoutBrowserTarget(envelope.query) } : {}),
            ...(envelope?.body ? { body: withoutBrowserTarget(envelope.body) } : {}),
            sessionKey: scopedDashboard.sessionKey,
            ...(scopedDashboard.agentId ? { agentId: scopedDashboard.agentId } : {}),
            dashboard: { name: scopedDashboard.name, instanceId: scopedDashboard.instanceId },
          }
        : route || dashboard || session
          ? {
              ...envelope,
              ...browserRouteParams(route, asRecord(envelope?.query)),
              ...(dashboard ? { dashboard } : {}),
              ...(session
                ? {
                    tabScope: browserSessionTabScope(
                      session.sessionKey,
                      envelope?.method === "GET" && envelope.path === "/tabs"
                        ? session.referencedTabs
                        : undefined,
                    ),
                  }
                : {}),
            }
          : params;
      return options
        ? await client.request<T>(requestMethod, routedParams, options)
        : await client.request<T>(requestMethod, routedParams);
    },
  };
}

function browserRequest<T>(
  client: BrowserRequestClient,
  envelope: BrowserRequestEnvelope,
  options?: GatewayClientRequestOptions,
) {
  return options
    ? client.request<T>(BROWSER_REQUEST_METHOD, envelope, options)
    : client.request<T>(BROWSER_REQUEST_METHOD, envelope);
}

function browserAction(
  client: BrowserRequestClient,
  body: Record<string, unknown>,
  operatorInput?: boolean,
) {
  return browserRequest(client, {
    method: "POST",
    path: "/act",
    ...(operatorInput === undefined ? {} : { query: { operatorInput } }),
    body,
  });
}

function stringOrEmpty(value: unknown): string {
  return readStringValue(value) ?? "";
}

function normalizeTab(value: unknown): BrowserPanelTab | null {
  const record = asRecord(value);
  const targetId = stringOrEmpty(record?.targetId);
  if (!targetId) {
    return null;
  }
  const tabId = stringOrEmpty(record?.tabId);
  return {
    kind: "remote",
    id: tabId || targetId,
    targetId,
    title:
      record?.urlUnavailableReason === "private"
        ? t("browser.signIn")
        : stringOrEmpty(record?.title),
    ...(typeof record?.muted === "boolean" && {
      muted: record.muted,
      audible: record.audible === true,
    }),
    url: stringOrEmpty(record?.url),
    ...(record?.urlUnavailableReason === "private" ||
    record?.urlUnavailableReason === "navigation_blocked" ||
    record?.urlUnavailableReason === "navigation_check_failed"
      ? { urlUnavailableReason: record.urlUnavailableReason }
      : {}),
  };
}

export async function listBrowserTabs(client: BrowserRequestClient, prepared?: Promise<unknown>) {
  const request = () => browserRequest(client, { method: "GET", path: "/tabs" });
  const result = asRecord(await (prepared ? prepared.catch(request) : request()));
  const tabs = Array.isArray(result?.tabs)
    ? result.tabs.flatMap((tab) => normalizeTab(tab) ?? [])
    : [];
  return {
    running: result?.running === true,
    tabs,
    canAutoResizeViewport: result?.canAutoResizeViewport === true,
  };
}

export type BrowserLogin = { id: string; tab: BrowserTabTarget };
type BrowserOperatorControl = {
  available: boolean;
  controlled: boolean;
  byYou: boolean;
  login?: BrowserLogin;
};

export async function requestBrowserOperatorControl(
  client: BrowserRequestClient,
  action: "read" | "take" | "release",
): Promise<BrowserOperatorControl> {
  const method = action === "read" ? "GET" : action === "take" ? "POST" : "DELETE";
  const result = asRecord(await browserRequest(client, { method, path: "/control" }));
  if (
    typeof result?.available !== "boolean" ||
    typeof result.controlled !== "boolean" ||
    typeof result.byYou !== "boolean"
  ) {
    throw new Error(t("browser.controlInvalidReply"));
  }
  return {
    available: result.available,
    controlled: result.controlled,
    byYou: result.byYou,
    ...browserLoginStatus(result),
  };
}

type BrowserLoginStatus = Pick<BrowserOperatorControl, "login">;
function browserLoginStatus(result: Record<string, unknown>): BrowserLoginStatus {
  const login = asRecord(result.login);
  const tab = readBrowserTabTarget(login?.tab);
  return tab && typeof login?.id === "string" ? { login: { id: login.id, tab } } : {};
}

export async function readBrowserLogin(client: BrowserRequestClient): Promise<BrowserLoginStatus> {
  const result = asRecord(await browserRequest(client, { method: "GET", path: "/login" }));
  if (!result || !Object.hasOwn(result, "login")) {
    throw new Error(t("browser.controlInvalidReply"));
  }
  return browserLoginStatus(result);
}

export async function finishBrowserLogin(
  client: BrowserRequestClient,
  id: string,
  cancel: boolean,
) {
  await browserRequest(client, {
    method: cancel ? "DELETE" : "POST",
    path: "/login",
    body: { id },
  });
}

export async function startBrowser(
  client: BrowserRequestClient,
  path: "/start" | "/prewarm" = "/start",
): Promise<void> {
  await browserRequest(client, { method: "POST", path, body: {} });
}

export async function openBrowserTab(
  client: BrowserRequestClient,
  url: string,
): Promise<BrowserPanelTab | null> {
  return normalizeTab(
    await browserRequest(client, {
      method: "POST",
      path: "/tabs/open",
      query: OPERATOR_INPUT,
      body: { url },
    }),
  );
}

export async function muteBrowserTab(
  client: BrowserRequestClient,
  targetId: string,
  muted: boolean,
) {
  const result = asRecord(
    await browserRequest(client, {
      method: "POST",
      path: "/tabs/mute",
      query: OPERATOR_INPUT,
      body: { targetId, muted },
    }).catch(() => null),
  );
  if (result?.muted !== muted) {
    return null;
  }
  return { muted, audible: result.audible === true };
}

export async function focusBrowserTab(client: BrowserRequestClient, targetId: string) {
  await browserRequest(client, { method: "POST", path: "/tabs/focus", body: { targetId } });
}

export async function closeBrowserTab(client: BrowserRequestClient, targetId: string) {
  await browserRequest(client, {
    method: "DELETE",
    path: `/tabs/${encodeURIComponent(targetId)}`,
  });
}

export async function downloadBrowserDocument(
  client: BrowserRequestClient,
  targetId: string,
  expectedUrl: string,
  signal: AbortSignal,
): Promise<{ path: string; filename: string }> {
  const budget = resolveUiRequestTimeoutMs("ui.browser.document-download", 120_000);
  const { timeoutMs } = budget;
  const transportTimeoutMs = resolveSafeTimeoutDelayMs(timeoutMs + 30_000);
  const result = asRecord(
    await client.request(
      BROWSER_REQUEST_METHOD,
      {
        method: "POST",
        path: "/download",
        body: { targetId, currentDocument: true, expectedUrl, timeoutMs },
        timeoutMs: transportTimeoutMs,
      },
      { ...budget, signal, timeoutMs: transportTimeoutMs },
    ),
  );
  const download = asRecord(result?.download);
  const path = stringOrEmpty(download?.path);
  const filename = stringOrEmpty(download?.suggestedFilename);
  if (!path || !filename) {
    throw new Error(t("browser.errors.downloadEmpty"));
  }
  return { path, filename };
}

export async function navigateBrowser(
  client: BrowserRequestClient,
  params: { url: string; targetId?: string },
): Promise<void> {
  await browserRequest(client, {
    method: "POST",
    path: "/navigate",
    query: OPERATOR_INPUT,
    body: params,
  });
}

export async function requestBrowserScreencast(
  client: BrowserRequestClient,
  params: { targetId: string; maxWidth: number; maxHeight: number },
  options?: GatewayClientRequestOptions,
): Promise<string> {
  const result = asRecord(
    await browserRequest(
      client,
      {
        method: "POST",
        path: "/screencast",
        body: params,
        ...(options?.timeoutMs != null ? { timeoutMs: options.timeoutMs } : {}),
      },
      options,
    ),
  );
  const token = stringOrEmpty(result?.token);
  const wsPath = stringOrEmpty(result?.wsPath);
  if (!token || !wsPath) {
    throw new Error("browser screencast response is malformed");
  }
  return wsPath;
}

export function hasBrowserErrorCode(error: unknown, code: string): boolean {
  const record = asRecord(error);
  const details = asRecord(record?.details);
  return (
    details?.code === code ||
    asRecord(details?.body)?.code === code ||
    asRecord(record?.body)?.code === code
  );
}

export function isBrowserCapabilityUnsupportedError(error: unknown): boolean {
  return hasBrowserErrorCode(error, "BROWSER_CAPABILITY_UNSUPPORTED");
}

export function isBrowserScreencastUnsupportedError(error: unknown): boolean {
  return (
    hasBrowserErrorCode(error, "SCREENCAST_UNSUPPORTED") ||
    isBrowserCapabilityUnsupportedError(error)
  );
}

export async function captureBrowserScreenshot(
  client: BrowserRequestClient,
  targetId: string,
  selectMenuId?: string,
) {
  const result = asRecord(
    await browserRequest(client, {
      method: "POST",
      path: "/screenshot",
      query: { operatorInput: false },
      body: { targetId, type: "png", ...(selectMenuId && { selectMenuId }) },
    }),
  );
  const path = stringOrEmpty(result?.path);
  if (!path) {
    throw new Error(t("browser.errors.screenshotPathMissing"));
  }
  return {
    path,
    ...(typeof result?.closedSelectMenuId === "string" && {
      closedSelectMenuId: result.closedSelectMenuId,
    }),
    url: stringOrEmpty(result?.url),
  };
}

export async function clickBrowserCoords(
  client: BrowserRequestClient,
  params: { targetId: string; x: number; y: number },
) {
  await browserAction(
    client,
    {
      kind: "clickCoords",
      targetId: params.targetId,
      x: Math.max(0, Math.round(params.x)),
      y: Math.max(0, Math.round(params.y)),
    },
    true,
  );
}

export async function pressBrowserKey(
  client: BrowserRequestClient,
  params: { targetId: string; key: string },
) {
  await browserAction(client, { kind: "press", targetId: params.targetId, key: params.key }, true);
}

export class BrowserTextInsertionError extends Error {
  constructor(outcome: "unconfirmed" | "unsupported" = "unconfirmed") {
    super(
      outcome === "unsupported"
        ? t("browser.errors.textInsertionUnsupported")
        : t("browser.errors.textInsertionUnconfirmed"),
    );
  }
}

export async function insertBrowserText(
  client: BrowserRequestClient,
  params: { targetId: string; text: string },
) {
  try {
    await browserAction(client, { kind: "insertText", ...params }, true);
  } catch (error) {
    const unsupported =
      error instanceof GatewayRequestError &&
      asRecord(error.details)?.code === "ACT_EXISTING_SESSION_UNSUPPORTED";
    throw new BrowserTextInsertionError(unsupported ? "unsupported" : "unconfirmed");
  }
}

function readSelectMenu(value: unknown) {
  const menu = asRecord(value);
  if (typeof menu?.id !== "string" || !Array.isArray(menu.options)) {
    return undefined;
  }
  const options = menu.options.flatMap((raw: unknown) => {
    const option = asRecord(raw);
    return typeof option?.index === "number" && typeof option.label === "string"
      ? [
          {
            index: option.index,
            label: option.label,
            group: typeof option.group === "string" ? option.group : "",
            disabled: option.disabled === true,
            selected: option.selected === true,
          },
        ]
      : [];
  });
  return { id: menu.id, options };
}
export type BrowserSelectMenu = NonNullable<ReturnType<typeof readSelectMenu>>;

export type BrowserOperatorInput =
  | { kind: "selectOption"; menuId: string; index: number | null }
  | { kind: "press"; key: string }
  | { kind: "insertText"; text: string }
  | { kind: "clickCoords"; x: number; y: number };

export function isBrowserOperatorInputUnsupportedError(error: unknown): boolean {
  return (
    error instanceof GatewayRequestError &&
    asRecord(error.details)?.code === "OPERATOR_INPUT_UNSUPPORTED"
  );
}

function redactOperatorInputError(
  error: unknown,
  inputs: (BrowserOperatorInput | { kind: "dismissPasskey" })[],
): unknown {
  return isBrowserOperatorInputUnsupportedError(error) ||
    !inputs.some((input) => input.kind === "insertText")
    ? error
    : new BrowserTextInsertionError();
}

export async function sendBrowserOperatorInput(
  client: BrowserRequestClient,
  params: { targetId: string; inputs: (BrowserOperatorInput | { kind: "dismissPasskey" })[] },
): Promise<{
  sent: number;
  openedTargetId?: string;
  navigated: boolean;
  blockedByDialog: boolean;
  selectMenu?: BrowserSelectMenu;
}> {
  const result = asRecord(
    await browserRequest(client, {
      method: "POST",
      path: "/operator/input",
      query: OPERATOR_INPUT,
      body: {
        targetId: params.targetId,
        inputs: params.inputs.map((input) =>
          input.kind === "clickCoords"
            ? { ...input, x: Math.max(0, Math.round(input.x)), y: Math.max(0, Math.round(input.y)) }
            : input,
        ),
      },
    }).catch((error: unknown) => {
      throw redactOperatorInputError(error, params.inputs);
    }),
  );
  return {
    openedTargetId: stringOrEmpty(asRecord(result?.openedTab)?.targetId).trim() || undefined,
    sent: typeof result?.sent === "number" ? result.sent : 0,
    navigated: result?.navigated === true,
    blockedByDialog: result?.blockedByDialog === true,
    ...(result?.selectMenu ? { selectMenu: readSelectMenu(result.selectMenu) } : {}),
  };
}

export async function resizeBrowserViewport(
  client: BrowserRequestClient,
  params: { targetId: string; width: number; height: number },
) {
  await browserAction(
    client,
    {
      kind: "resize",
      targetId: params.targetId,
      width: Math.round(params.width),
      height: Math.round(params.height),
    },
    false,
  );
}

async function evaluateInBrowser<T>(
  client: BrowserRequestClient,
  params: { targetId: string; fn: string },
  operatorInput?: boolean,
): Promise<T | null> {
  const result = asRecord(
    await browserAction(
      client,
      { kind: "evaluate", targetId: params.targetId, fn: params.fn },
      operatorInput,
    ),
  );
  return (result?.result as T | undefined) ?? null;
}

export function isBrowserNavigationBlockedError(error: unknown): boolean {
  return (
    error instanceof GatewayRequestError && asRecord(error.details)?.reason === "navigation_blocked"
  );
}

export function isBrowserEvaluateDisabledError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const details = err instanceof GatewayRequestError ? asRecord(err.details) : null;
  const code = details?.code;
  const hasStructuredCode = code !== undefined || details?.unrecognizedCode === true;
  return !hasStructuredCode
    ? err.message.includes("evaluateEnabled=false")
    : code === "ACT_EVALUATE_DISABLED";
}

export async function scrollBrowserBy(
  client: BrowserRequestClient,
  params: { targetId: string; deltaX: number; deltaY: number; point?: { x: number; y: number } },
) {
  const dx = Math.round(params.deltaX);
  const dy = Math.round(params.deltaY);
  const point = params.point
    ? `[${Math.max(0, Math.round(params.point.x))}, ${Math.max(0, Math.round(params.point.y))}]`
    : "null";
  const fn = `() => {
  const dx = ${dx}, dy = ${dy}, point = ${point};
  const scrolls = (value) => value === "auto" || value === "scroll" || value === "overlay";
  const canScroll = (el) => {
    const style = getComputedStyle(el);
    const flexDirection = style.display.endsWith("flex") ? style.flexDirection : "";
    const maxY = el.scrollHeight - el.clientHeight;
    const reversedY = flexDirection === "column-reverse";
    const y = dy !== 0 && scrolls(style.overflowY) &&
      (dy > 0 ? el.scrollTop < (reversedY ? 0 : maxY) : el.scrollTop > (reversedY ? -maxY : 0));
    const maxX = el.scrollWidth - el.clientWidth;
    const reversedX = (style.direction === "rtl") !== (flexDirection === "row-reverse");
    const minLeft = reversedX ? -maxX : 0;
    const maxLeft = reversedX ? 0 : maxX;
    const x = dx !== 0 && scrolls(style.overflowX) &&
      (dx > 0 ? el.scrollLeft < maxLeft : el.scrollLeft > minLeft);
    return x || y;
  };
  let el = point ? document.elementFromPoint(point[0], point[1]) : null;
  while (el && el.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(point[0], point[1]);
    if (!inner || inner === el) break;
    el = inner;
  }
  while (el && el !== document.scrollingElement) {
    if (canScroll(el)) {
      el.scrollBy(dx, dy);
      return true;
    }
    const root = el.getRootNode();
    el = el.parentElement || (root instanceof ShadowRoot ? root.host : null);
  }
  window.scrollBy(${dx}, ${dy});
  return true;
}`;
  await evaluateInBrowser(client, { targetId: params.targetId, fn }, true);
}

export async function goBrowserHistory(
  client: BrowserRequestClient,
  params: { targetId: string; delta: -1 | 1 },
) {
  await evaluateInBrowser(
    client,
    { targetId: params.targetId, fn: `() => { history.go(${params.delta}); return true; }` },
    true,
  );
}

export async function readBrowserPageMetrics(client: BrowserRequestClient, targetId: string) {
  const result = asRecord(
    await evaluateInBrowser(
      client,
      {
        targetId,
        fn: "() => ({ cssWidth: window.innerWidth, cssHeight: window.innerHeight, title: document.title, url: location.href })",
      },
      false,
    ),
  );
  const cssWidth = asFiniteNumber(result?.cssWidth);
  const cssHeight = asFiniteNumber(result?.cssHeight);
  if (!cssWidth || !cssHeight || cssWidth <= 0 || cssHeight <= 0) {
    return null;
  }
  return {
    cssWidth,
    cssHeight,
    title: stringOrEmpty(result?.title),
    url: stringOrEmpty(result?.url),
  };
}

export async function inspectBrowserElementAt(
  client: BrowserRequestClient,
  params: { targetId: string; x: number; y: number },
): Promise<BrowserInspectedNode | null> {
  const x = Math.max(0, Math.round(params.x));
  const y = Math.max(0, Math.round(params.y));
  return readBrowserInspectedNode(
    await evaluateInBrowser(client, {
      targetId: params.targetId,
      fn: `() => { ${browserInspectScript}\nreturn openclawInspectBrowserElement(${x}, ${y}); }`,
    }),
  );
}

export function readBrowserInspectedNode(value: unknown) {
  const result = asRecord(value);
  if (!result) {
    return null;
  }
  const rect = asRecord(result.rect);
  return {
    tag: stringOrEmpty(result.tag),
    id: stringOrEmpty(result.id),
    classes: Array.isArray(result.classes)
      ? result.classes.filter((entry): entry is string => typeof entry === "string")
      : [],
    role: stringOrEmpty(result.role),
    name: stringOrEmpty(result.name),
    rect: {
      x: asFiniteNumber(rect?.x) ?? 0,
      y: asFiniteNumber(rect?.y) ?? 0,
      width: asFiniteNumber(rect?.width) ?? 0,
      height: asFiniteNumber(rect?.height) ?? 0,
    },
    focusable: result.focusable === true,
  };
}

export async function fetchBrowserScreenshotDataUrl(params: {
  resourceBasePath: string;
  authToken: string | null;
  path: string;
}): Promise<string> {
  const headers = new Headers({ Accept: "image/*" });
  if (params.authToken) {
    headers.set("Authorization", `Bearer ${params.authToken}`);
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () =>
      controller.abort(
        new DOMException(t("browser.errors.screenshotFetchTimedOut"), "TimeoutError"),
      ),
    resolveUiTimeoutMs("ui.browser.screenshot-fetch", BROWSER_SCREENSHOT_FETCH_TIMEOUT_MS),
  );
  let blob: Blob;
  try {
    const res = await fetchControlUiResource(
      buildAssistantMediaUrl(params.path, params.resourceBasePath),
      {
        method: "GET",
        headers,
        credentials: "same-origin",
        signal: controller.signal,
      },
    );
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(t("browser.errors.screenshotFetchFailed", { status: String(res.status) }));
    }
    blob = await res.blob();
  } finally {
    clearTimeout(timeout);
  }
  return readBlobAsDataUrl(blob, () => t("browser.errors.screenshotReadFailed"));
}
