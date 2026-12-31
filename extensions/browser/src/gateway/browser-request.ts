import crypto from "node:crypto";
import {
  ErrorCodes,
  errorShape,
  isNodeCommandAllowed,
  resolveNodeCommandAllowlist,
  respondUnavailableOnNodeInvokeError,
  safeParseJson,
  type GatewayRequestHandlers,
  type NodeSession,
} from "openclaw/plugin-sdk/gateway-runtime";
import { clampTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/security-runtime";
import {
  asNullableRecord,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { z } from "zod";
import { createBrowserControlContext } from "../browser-control-state.js";
import { browserLoginForm } from "../browser-login-form.js";
import {
  closeBrowserLogin,
  finishBrowserLogin,
  refreshBrowserLoginTimeout,
  resolveBrowserPanelSessionKey,
} from "../browser-login.js";
import {
  BROWSER_PROXY_COMMAND,
  BROWSER_PROXY_UPLOAD_COMMAND,
  browserProxyUploadUnavailableMessage,
} from "../browser-node-commands.js";
import { isBrowserControlHostUnavailableError } from "../browser-node-fallback.js";
import { createBrowserNodeSessionTabRoute } from "../browser-node-proxy.js";
import { resolveBrowserNodeTarget, type BrowserNodeTarget } from "../browser-node-routing.js";
import {
  BROWSER_PROXY_ERROR_ENVELOPE,
  parseBrowserProxyFailure,
  parseBrowserProxyRoute,
  type BrowserProxyEnvelope,
} from "../browser-proxy-envelope.js";
import { resolveBrowserProxyTimeouts } from "../browser-proxy-timeouts.js";
import {
  isBrowserProxyUploadRequest,
  prepareBrowserProxyUploadRequest,
} from "../browser-proxy-upload.js";
import {
  browserLoginForSession,
  createBrowserTabObservation,
  stopBrowserTabObservations,
  getOptionalBrowserStateRuntime,
} from "../browser-runtime-state.js";
import { applyBrowserTabToolBinding } from "../browser-tool-binding.js";
import { createBrowserToolSessionTabs } from "../browser-tool-session-tabs.js";
import { resolveOptionalBrowserActRequestTimeoutMs } from "../browser/act-policy.js";
import { isOperatorOnlyBrowserPageUrl } from "../browser/cdp-target-filter.js";
import {
  BROWSER_RELAY_DESCRIPTOR_PATH,
  describeBrowserGatewayListener,
} from "../browser/extension-pairing.js";
import { persistBrowserProxyResultFiles } from "../browser/proxy-files.js";
import {
  isBrowserHostLocalRoute,
  isPersistentBrowserProfileMutation,
  normalizeBrowserRequestPath,
  resolveRequestedBrowserProfile,
} from "../browser/request-policy.js";
import { withBrowserRequestScope } from "../browser/request-scope.js";
import { normalizeActRequest } from "../browser/routes/agent.act.normalize.js";
import { createBrowserRouteDispatcher } from "../browser/routes/dispatcher.js";
import type { BrowserRequest } from "../browser/routes/types.js";
import * as registry from "../browser/session-tab-registry.js";
import { startBrowserControlServiceFromConfig } from "../control-service.js";
import { describeBrowserControlUnavailable } from "../plugin-enabled.js";
import { withTimeout } from "../sdk-node-runtime.js";

const logger = createSubsystemLogger("browser");
const dashboardRequestSchema = z.object({
  sessionKey: z.string().trim().min(1),
  agentId: z.string().trim().min(1).optional(),
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  instanceId: z.string().min(1).optional(),
});

const browserTabScopeSchema = z.strictObject({
  sessionKey: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) => Boolean(resolveBrowserPanelSessionKey(value)),
      "Browser tab scope requires an agent-qualified session key",
    ),
  referencedTabs: z
    .array(
      z
        .strictObject({
          target: z.enum(["host", "node"]),
          node: z.string().trim().min(1).max(256).optional(),
          profile: z.string().trim().min(1).optional(),
          targetId: z.string().trim().min(1),
        })
        .refine((tab) => tab.target === "node" || tab.node === undefined),
    )
    .max(64)
    .optional(),
});

type BrowserRequestParams = {
  target?: "host" | "node";
  node?: string;
  method?: string;
  path?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  timeoutMs?: number;
  dashboard?: unknown;
  tabScope?: unknown;
};

type BrowserGatewayNode = Pick<
  NodeSession,
  "nodeId" | "displayName" | "platform" | "deviceFamily" | "caps" | "commands" | "declaredCommands"
>;
type BrowserGatewayRequest = Parameters<GatewayRequestHandlers["browser.request"]>[0];
type BrowserGatewayRequestOptions = Omit<BrowserGatewayRequest, "context"> & {
  context: {
    nodeRegistry: Pick<BrowserGatewayRequest["context"]["nodeRegistry"], "invoke"> & {
      listConnected(): BrowserGatewayNode[];
    };
  };
};

export async function handleBrowserGatewayRequest({
  params,
  respond,
  context,
  client,
  signal: invocationSignal,
  hasCurrentClientAuthority,
}: BrowserGatewayRequestOptions) {
  const reject = (...error: Parameters<typeof errorShape>) =>
    respond(false, undefined, errorShape(...error));
  const typed = params as BrowserRequestParams;
  const methodRaw = (normalizeOptionalString(typed.method) ?? "").toUpperCase();
  const path = normalizeBrowserRequestPath(normalizeOptionalString(typed.path) ?? "");
  let query = typed.query && typeof typed.query === "object" ? typed.query : undefined;
  let body = typed.body;
  const timeoutMs = clampTimerTimeoutMs(typed.timeoutMs);
  const explicitNode = typed.target === "node";
  const requestedNode = normalizeOptionalString(typed.node);
  const connectionSignal = client?.connectionSignal;
  const requestSignal =
    invocationSignal && connectionSignal && invocationSignal !== connectionSignal
      ? AbortSignal.any([invocationSignal, connectionSignal])
      : (invocationSignal ?? connectionSignal);
  const isRequesterCurrent = () =>
    !requestSignal?.aborted &&
    !client?.invalidated &&
    !client?.connectionSignal?.aborted &&
    hasCurrentClientAuthority?.() !== false;
  const assertRequesterCurrent = () => {
    requestSignal?.throwIfAborted();
    if (!isRequesterCurrent()) {
      throw new Error("Browser requester is no longer active");
    }
  };

  const parsedTabScope =
    typed.tabScope === undefined ? undefined : browserTabScopeSchema.safeParse(typed.tabScope);
  if (
    parsedTabScope &&
    (!parsedTabScope.success || typed.dashboard !== undefined || path === "/dashboard")
  ) {
    reject(
      ErrorCodes.INVALID_REQUEST,
      "tabScope requires a valid session tab scope and cannot be combined with dashboard",
    );
    return;
  }
  const tabScope = parsedTabScope?.data;
  const operatorUi =
    client?.internal?.authenticatedControlUi === true && client.internal.syntheticClient !== true;
  const panelSessionKey =
    operatorUi && connectionSignal
      ? resolveBrowserPanelSessionKey(tabScope?.sessionKey)
      : undefined;

  const signInStatus = (sessionKey: string) => {
    const login = browserLoginForSession(sessionKey);
    if (!login || login.closed) {
      return { login: null };
    }
    return {
      login: login.manual ? { id: login.id, tab: login.tab } : null,
      ...(!login.sending && !login.manual && { pendingLoginId: login.id }),
    };
  };

  const applyTabScope = async (scopeParams: {
    result: unknown;
    nodeTarget?: BrowserNodeTarget;
    profile?: string;
    defaultProfile?: string;
    closeTab: (targetId: string, profile?: string) => Promise<void>;
  }): Promise<unknown> => {
    if (!tabScope) {
      return scopeParams.result;
    }
    const requestedProfile = resolveRequestedBrowserProfile({ query, body });
    assertRequesterCurrent();
    if (panelSessionKey && methodRaw === "GET" && path === "/control") {
      return { ...asNullableRecord(scopeParams.result), ...signInStatus(panelSessionKey) };
    }
    const listTabs = methodRaw === "GET" && path === "/tabs";
    const openTab = methodRaw === "POST" && path === "/tabs/open";
    const openedTab =
      methodRaw === "POST" && path === "/operator/input"
        ? asNullableRecord(asNullableRecord(scopeParams.result)?.openedTab)
        : undefined;
    const openedTargetId = normalizeOptionalString(openedTab?.targetId);
    const closeTab = methodRaw === "DELETE" && /^\/tabs\/[^/]+$/.test(path);
    const touchTab = methodRaw === "POST" && (path === "/navigate" || path === "/tabs/focus");
    if (!listTabs && !openTab && !openedTargetId && !closeTab && !touchTab) {
      return scopeParams.result;
    }
    const authority = {
      runtime: getOptionalBrowserStateRuntime() ?? undefined,
      assertCurrent: assertRequesterCurrent,
    };
    const nodeRoute = scopeParams.nodeTarget
      ? createBrowserNodeSessionTabRoute(scopeParams.nodeTarget)
      : undefined;
    assertRequesterCurrent();
    const route = nodeRoute ?? { kind: "browser-control" as const };
    const profile = normalizeOptionalLowercaseString(scopeParams.profile);
    if (listTabs) {
      const responseRecord = asNullableRecord(scopeParams.result);
      if (!Array.isArray(responseRecord?.tabs)) {
        return scopeParams.result;
      }
      const tabs = responseRecord.tabs.flatMap((value: unknown) => {
        const tab = asNullableRecord(value);
        const targetId = normalizeOptionalString(tab?.targetId);
        return targetId
          ? [
              {
                value,
                targetId,
                tabId: normalizeOptionalString(tab?.tabId),
                operatorOnly: isOperatorOnlyBrowserPageUrl(normalizeOptionalString(tab?.url)),
              },
            ]
          : [];
      });
      const tracked = new Set(
        await registry.filterTrackedSessionBrowserTabs({
          sessionKey: tabScope.sessionKey,
          route,
          profile,
          tabs,
          authority,
        }),
      );
      assertRequesterCurrent();
      const login = panelSessionKey ? browserLoginForSession(panelSessionKey) : undefined;
      const reservedTargetId =
        !nodeRoute &&
        login &&
        !login.closed &&
        normalizeOptionalLowercaseString(login.tab.profile) === profile
          ? login.tab.targetId
          : undefined;
      const referenced = new Set(
        (tabScope.referencedTabs ?? [])
          .filter((tab) => {
            if (
              nodeRoute
                ? tab.target !== "node" || tab.node !== nodeRoute.nodeId
                : tab.target !== "host"
            ) {
              return false;
            }
            const referenceProfile = normalizeOptionalLowercaseString(
              tab.profile ??
                (nodeRoute
                  ? !requestedProfile
                    ? profile
                    : undefined
                  : scopeParams.defaultProfile),
            );
            return referenceProfile === profile;
          })
          .map((tab) => tab.targetId),
      );
      return {
        ...responseRecord,
        tabs: tabs
          .filter(
            (tab) =>
              tab.operatorOnly ||
              tab.targetId === reservedTargetId ||
              tracked.has(tab) ||
              referenced.has(tab.targetId) ||
              Boolean(tab.tabId && referenced.has(tab.tabId)),
          )
          .map((tab) => {
            const held =
              !nodeRoute && getOptionalBrowserStateRuntime()?.loginRequests?.get(tab.targetId);
            return held && (!operatorUi || !held.manual)
              ? { targetId: tab.targetId, tabId: tab.tabId, urlUnavailableReason: "private" }
              : tab.value;
          }),
      };
    }

    const sessionTabs = createBrowserToolSessionTabs({
      sessionKey: tabScope.sessionKey,
      requestedProfile,
      defaultProfile: scopeParams.defaultProfile ?? "",
      nodeRoute,
      routeProfile: () => scopeParams.profile,
      registry,
      authority,
    });
    if (openedTargetId) {
      await sessionTabs.trackOpened(
        { ...openedTab, targetId: openedTargetId, resolvedProfile: scopeParams.profile },
        scopeParams.closeTab,
      );
    } else if (openTab) {
      if (
        !isOperatorOnlyBrowserPageUrl(
          normalizeOptionalString(asNullableRecord(scopeParams.result)?.url),
        )
      ) {
        await sessionTabs.trackOpened(scopeParams.result, scopeParams.closeTab);
      }
    } else if (closeTab) {
      await sessionTabs.untrack(decodeURIComponent(path.slice(6)));
    } else if (touchTab) {
      await sessionTabs.touch(normalizeOptionalString(asNullableRecord(body)?.targetId));
    }
    assertRequesterCurrent();
    return scopeParams.result;
  };

  if (
    (typed.target !== undefined && typed.target !== "host" && !explicitNode) ||
    (typed.node !== undefined &&
      (!explicitNode ||
        !requestedNode ||
        typeof typed.node !== "string" ||
        typed.node.length > 256))
  ) {
    reject(
      ErrorCodes.INVALID_REQUEST,
      'target must be "host" or "node"; node requires target="node" and a nonempty selector of at most 256 characters',
    );
    return;
  }

  if (!methodRaw || !path) {
    reject(ErrorCodes.INVALID_REQUEST, "method and path are required");
    return;
  }
  if (methodRaw !== "GET" && methodRaw !== "POST" && methodRaw !== "DELETE") {
    reject(ErrorCodes.INVALID_REQUEST, "method must be GET, POST, or DELETE");
    return;
  }
  if (path === "/login/form" || path === "/login/view") {
    const runtime = getOptionalBrowserStateRuntime();
    const login = panelSessionKey && browserLoginForSession(panelSessionKey, runtime);
    if (
      !runtime ||
      !login ||
      !connectionSignal ||
      explicitNode ||
      requestedNode ||
      methodRaw !== "POST" ||
      login.closed ||
      login.sending ||
      login.id !== asNullableRecord(body)?.id
    ) {
      reject(ErrorCodes.INVALID_REQUEST, "This sign-in request has ended.");
      return;
    }
    try {
      assertRequesterCurrent();
      if (path === "/login/form") {
        const result = await browserLoginForm(
          login.sessionKey,
          "submit",
          body,
          assertRequesterCurrent,
          requestSignal,
          () => closeBrowserLogin(login.tab.targetId),
        );
        if (
          !result?.readyToCheck ||
          !(await finishBrowserLogin(login.sessionKey, login.id, false, assertRequesterCurrent))
        ) {
          reject(ErrorCodes.UNAVAILABLE, "Check the sign-in page to continue.");
          return;
        }
        respond(true, { ok: true });
        return;
      }
      await browserLoginForm(
        login.sessionKey,
        "view",
        undefined,
        assertRequesterCurrent,
        requestSignal,
      );
      assertRequesterCurrent();
    } catch {
      reject(ErrorCodes.UNAVAILABLE, "Couldn’t open the sign-in tab. Try again.");
      return;
    }
    if (
      login.submitting ||
      login.closed ||
      login.sending ||
      browserLoginForSession(login.sessionKey) !== login
    ) {
      reject(ErrorCodes.INVALID_REQUEST, "This sign-in request has ended.");
      return;
    }
    if (!login.manual) {
      login.manual = true;
      stopBrowserTabObservations(runtime, login.tab.targetId);
    }
    refreshBrowserLoginTimeout(login);
    runtime.gatewayEvents?.emit("login_view_changed", login.sessionKey, {
      scope: "operator.admin",
    });
    respond(true, { ok: true });
    return;
  }
  if (path === "/login") {
    if (panelSessionKey && methodRaw === "GET") {
      assertRequesterCurrent();
      const login = browserLoginForSession(panelSessionKey);
      if (login && !login.closed && !login.sending && query?.card === true) {
        const form = login.manual
          ? null
          : await browserLoginForm(
              panelSessionKey,
              "prepare",
              undefined,
              assertRequesterCurrent,
              requestSignal,
            ).catch(() => null);
        assertRequesterCurrent();
        if (login === browserLoginForSession(panelSessionKey) && !login.closed && !login.sending) {
          respond(true, {
            ...signInStatus(panelSessionKey),
            site: new URL(login.origin).host,
            ...(!login.manual && form?.canSubmit && { canSubmit: true }),
          });
          return;
        }
      }
      respond(true, signInStatus(panelSessionKey));
      return;
    }
    const id = normalizeOptionalString(asNullableRecord(body)?.id);
    if (
      !panelSessionKey ||
      !id ||
      (methodRaw !== "POST" && methodRaw !== "DELETE") ||
      (methodRaw === "POST" && !browserLoginForSession(panelSessionKey)?.manual)
    ) {
      reject(ErrorCodes.INVALID_REQUEST, "Use the sign-in request in the Browser panel.");
      return;
    }
    try {
      assertRequesterCurrent();
      if (
        !(await finishBrowserLogin(
          panelSessionKey,
          id,
          methodRaw === "DELETE",
          assertRequesterCurrent,
        ))
      ) {
        reject(ErrorCodes.UNAVAILABLE, "Release browser control before handing back the tab.", {
          details: { code: "USER_HAS_CONTROL" },
        });
        return;
      }
      respond(true, { ok: true });
    } catch {
      reject(ErrorCodes.UNAVAILABLE, "Couldn’t notify the agent. Try again.");
    }
    return;
  }
  if (path === "/dashboard") {
    if (typed.target === "node" || requestedNode) {
      reject(
        ErrorCodes.INVALID_REQUEST,
        "Browser dashboards use a local managed browser on the Gateway host",
      );
      return;
    }
    const request = dashboardRequestSchema
      .extend({ resume: z.boolean().optional() })
      .safeParse(methodRaw === "GET" ? query : body);
    if (!request.success) {
      reject(
        ErrorCodes.INVALID_REQUEST,
        "Browser dashboard requires sessionKey and a stable widget name",
      );
      return;
    }
    try {
      const { stopBrowserDashboard, inspectBrowserDashboard, requestBrowserDashboard } =
        await import("../browser-dashboard.js");
      const run =
        methodRaw === "DELETE"
          ? stopBrowserDashboard
          : methodRaw === "GET"
            ? inspectBrowserDashboard
            : requestBrowserDashboard;
      const result = await run(request.data, {
        signal: requestSignal,
        assertCurrent: assertRequesterCurrent,
      });
      respond(true, result);
    } catch (error) {
      reject(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error));
    }
    return;
  }
  let assertDashboardCurrent: BrowserRequest["assertCurrent"];
  if (typed.dashboard !== undefined) {
    const scope = dashboardRequestSchema.safeParse(typed.dashboard);
    if (!scope.success || explicitNode || requestedNode) {
      reject(
        ErrorCodes.INVALID_REQUEST,
        "Dashboard requests require a valid local dashboard identity",
      );
      return;
    }
    try {
      const { inspectBrowserDashboard, assertBrowserDashboardTargetCurrent } =
        await import("../browser-dashboard.js");
      const authority = { signal: requestSignal, assertCurrent: assertRequesterCurrent };
      const dashboard = await inspectBrowserDashboard(scope.data, authority);
      const tab = dashboard.browserTab;
      if (!tab || dashboard.paused) {
        throw new Error("Dashboard browser is paused or unavailable. Resume the dashboard first.");
      }
      if (
        path === "/tabs/open" ||
        path === "/tabs/action" ||
        path === "/prewarm" ||
        path === "/start" ||
        path === "/stop" ||
        path === "/reset-profile" ||
        path.startsWith("/profiles") ||
        path.startsWith("/system-")
      ) {
        throw new Error("Use the dashboard controls to open or stop its retained tab");
      }
      if (
        methodRaw === "DELETE" &&
        path.startsWith("/tabs/") &&
        decodeURIComponent(path.slice(6)) !== tab.targetId
      ) {
        throw new Error("Dashboard request cannot address another browser tab");
      }
      const binding = { kind: "tab" as const, tabId: 0, ...tab };
      query = { ...applyBrowserTabToolBinding(query ?? {}, binding), managedOnly: true };
      const bodyRecord = asNullableRecord(body);
      if (bodyRecord || methodRaw === "POST") {
        body = applyBrowserTabToolBinding(bodyRecord ?? {}, binding);
      }
      assertDashboardCurrent = (profile) =>
        assertBrowserDashboardTargetCurrent(dashboard, scope.data.agentId, authority, profile);
      await assertDashboardCurrent();
    } catch (error) {
      reject(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error));
      return;
    }
  }
  const cfg = getRuntimeConfig();
  if (methodRaw === "GET" && path === BROWSER_RELAY_DESCRIPTOR_PATH) {
    const descriptorQuery = z
      .strictObject({ profile: z.string().min(1).max(128).optional() })
      .safeParse(query ?? {});
    if (
      !descriptorQuery.success ||
      explicitNode ||
      requestedNode ||
      typed.dashboard !== undefined ||
      tabScope
    ) {
      reject(ErrorCodes.INVALID_REQUEST, "Relay metadata requires the selected Gateway host");
      return;
    }
    try {
      assertRequesterCurrent();
      respond(true, describeBrowserGatewayListener(cfg, descriptorQuery.data.profile), undefined);
    } catch (error) {
      reject(ErrorCodes.UNAVAILABLE, formatErrorMessage(error));
    }
    return;
  }
  const configuredNode = normalizeOptionalString(cfg.gateway?.nodes?.browser?.node);
  const forceHostLocal =
    Boolean(assertDashboardCurrent) || isBrowserHostLocalRoute(methodRaw, path);
  if (forceHostLocal && explicitNode) {
    reject(ErrorCodes.INVALID_REQUEST, "this browser route must run on the Gateway host");
    return;
  }
  let nodeTarget: BrowserGatewayNode | null = null;
  if (!forceHostLocal && typed.target !== "host") {
    try {
      nodeTarget = await resolveBrowserNodeTarget({
        nodes: async () => {
          const catalog = await getOptionalBrowserStateRuntime()?.gateway?.request<{
            nodes?: Array<{ nodeId: string; displayName?: string }>;
          }>("node.list", {}, { signal: requestSignal });
          const names = new Map(catalog?.nodes?.map((node) => [node.nodeId, node.displayName]));
          return context.nodeRegistry
            .listConnected()
            .map((node) => Object.assign({}, node, { displayName: names.get(node.nodeId) }));
        },
        config: cfg,
        profile: resolveRequestedBrowserProfile({ query, body }),
        explicitTarget: explicitNode,
        requestedNode,
      });
      assertRequesterCurrent();
    } catch (err) {
      reject(ErrorCodes.UNAVAILABLE, formatErrorMessage(err));
      return;
    }
  }

  if (nodeTarget && path === "/screencast") {
    reject(ErrorCodes.INVALID_REQUEST, "browser screencast is not available over a node proxy", {
      details: { code: "SCREENCAST_UNSUPPORTED", reason: "node" },
    });
    return;
  }

  if (nodeTarget && isPersistentBrowserProfileMutation(methodRaw, path)) {
    reject(
      ErrorCodes.INVALID_REQUEST,
      "browser.request cannot mutate persistent browser profiles over a node proxy",
    );
    return;
  }

  let preparedUpload: Awaited<ReturnType<typeof prepareBrowserProxyUploadRequest>> | null = null;
  let proxyCommand = BROWSER_PROXY_COMMAND;
  if (nodeTarget) {
    if (
      isBrowserProxyUploadRequest({ method: methodRaw, path, body }) &&
      !nodeTarget.commands?.includes(BROWSER_PROXY_UPLOAD_COMMAND)
    ) {
      const message = browserProxyUploadUnavailableMessage(nodeTarget.declaredCommands);
      if (explicitNode || configuredNode) {
        reject(ErrorCodes.UNAVAILABLE, message);
        return;
      }
      logger.warn(
        `browser node ${nodeTarget.displayName ?? nodeTarget.nodeId} lacks ${BROWSER_PROXY_UPLOAD_COMMAND}; falling back to Gateway host`,
      );
      nodeTarget = null;
    }
  }
  if (nodeTarget) {
    try {
      preparedUpload = await prepareBrowserProxyUploadRequest({
        method: methodRaw,
        path,
        body,
        signal: requestSignal,
      });
      assertRequesterCurrent();
    } catch (err) {
      const message = formatErrorMessage(err);
      reject(ErrorCodes.INVALID_REQUEST, message);
      return;
    }
    if (preparedUpload.upload) {
      proxyCommand = BROWSER_PROXY_UPLOAD_COMMAND;
    }
  }

  if (nodeTarget && preparedUpload) {
    const resolvedNodeTarget = nodeTarget;
    const allowlist = resolveNodeCommandAllowlist(cfg, nodeTarget);
    const allowed = isNodeCommandAllowed({
      command: proxyCommand,
      declaredCommands: nodeTarget.commands,
      allowlist,
    });
    if (!allowed.ok) {
      const platform = nodeTarget.platform ?? "unknown";
      const hint = `node command not allowed: ${allowed.reason} (platform: ${platform}, command: ${proxyCommand})`;
      reject(ErrorCodes.INVALID_REQUEST, hint, {
        details: { reason: allowed.reason, command: proxyCommand },
      });
      return;
    }

    let requestTimeoutMs = timeoutMs;
    if (
      requestTimeoutMs === undefined &&
      methodRaw === "POST" &&
      path === "/act" &&
      !resolveTimeoutMs("plugin.browser.proxy.request", 0, cfg)
    ) {
      try {
        const action = normalizeActRequest(asNullableRecord(body) ?? {});
        requestTimeoutMs = resolveOptionalBrowserActRequestTimeoutMs(action, cfg);
      } catch (error) {
        reject(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error));
        return;
      }
    }
    const { proxyTimeoutMs, nodeInvokeTimeoutMs } = resolveBrowserProxyTimeouts(
      requestTimeoutMs,
      cfg,
    );
    const invokeProxy = async (
      proxyRequest: Record<string, unknown>,
      command = BROWSER_PROXY_COMMAND,
    ) => {
      assertRequesterCurrent();
      const invoked = await context.nodeRegistry.invoke({
        nodeId: resolvedNodeTarget.nodeId,
        command,
        params: {
          ...proxyRequest,
          timeoutMs: proxyTimeoutMs,
          errorEnvelope: BROWSER_PROXY_ERROR_ENVELOPE,
        },
        timeoutMs: nodeInvokeTimeoutMs,
        signal: requestSignal,
        isDispatchAuthorized: isRequesterCurrent,
        idempotencyKey: crypto.randomUUID(),
      });
      assertRequesterCurrent();
      return invoked;
    };
    const proxyParams = {
      method: methodRaw,
      path,
      query,
      body: preparedUpload.body,
      upload: preparedUpload.upload,
      profile: resolveRequestedBrowserProfile({ query, body }),
    };
    let res;
    try {
      res = await invokeProxy(proxyParams, proxyCommand);
    } catch (error) {
      reject(ErrorCodes.UNAVAILABLE, formatErrorMessage(error));
      return;
    }
    const allowAutomaticHostFallback =
      !explicitNode && !configuredNode && isBrowserControlHostUnavailableError(res.error);
    if (allowAutomaticHostFallback && !res.ok) {
      logger.warn(
        `browser node ${nodeTarget.displayName ?? nodeTarget.nodeId} control host unavailable; falling back to Gateway host`,
      );
    } else {
      if (!respondUnavailableOnNodeInvokeError(respond, res)) {
        return;
      }
      const payload = res.payloadJSON ? safeParseJson(res.payloadJSON) : res.payload;
      const failure = parseBrowserProxyFailure(payload);
      if (failure) {
        const { status, body: errorBody } = failure.error;
        const code = status >= 500 ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST;
        reject(code, errorBody.error, { details: errorBody });
        return;
      }
      const proxy =
        payload && typeof payload === "object" ? (payload as BrowserProxyEnvelope) : null;
      if (!proxy || !("result" in proxy)) {
        reject(ErrorCodes.UNAVAILABLE, "browser proxy failed");
        return;
      }
      try {
        const result = await persistBrowserProxyResultFiles(proxy.result, proxy.files);
        assertRequesterCurrent();
        const resolvedRoute = parseBrowserProxyRoute(proxy);
        const scopedResult = tabScope
          ? await applyTabScope({
              result,
              nodeTarget,
              profile:
                resolvedRoute?.status === "resolved"
                  ? resolvedRoute.profile
                  : resolveRequestedBrowserProfile({ query, body }),
              closeTab: async (targetId, profile) => {
                const closed = await invokeProxy({
                  method: "DELETE",
                  path: `/tabs/${encodeURIComponent(targetId)}`,
                  query: { targetIdMode: "raw" },
                  profile,
                });
                const closePayload = closed.payloadJSON
                  ? safeParseJson(closed.payloadJSON)
                  : closed.payload;
                if (
                  !closed.ok ||
                  parseBrowserProxyFailure(closePayload) ||
                  !asNullableRecord(closePayload)?.result
                ) {
                  throw new Error("Failed to close newly opened browser node tab");
                }
              },
            })
          : result;
        assertRequesterCurrent();
        respond(true, scopedResult);
      } catch (error) {
        reject(
          ErrorCodes.UNAVAILABLE,
          tabScope ? formatErrorMessage(error) : "browser proxy file transfer failed",
        );
      }
      return;
    }
  }

  const ready = await startBrowserControlServiceFromConfig();
  if (!ready) {
    reject(ErrorCodes.UNAVAILABLE, await describeBrowserControlUnavailable());
    return;
  }

  let dispatcher;
  try {
    dispatcher = createBrowserRouteDispatcher(createBrowserControlContext());
  } catch (err) {
    reject(ErrorCodes.UNAVAILABLE, formatErrorMessage(err));
    return;
  }

  const requesterSignal = connectionSignal;
  const requester =
    client && requesterSignal
      ? {
          connId: client.connId,
          signal: requesterSignal,
          isCurrent: () =>
            client.invalidated !== true &&
            !requesterSignal.aborted &&
            hasCurrentClientAuthority?.() !== false,
          ...(operatorUi ? { operatorUi: true as const } : {}),
        }
      : undefined;
  let resolvedProfile: string | undefined;
  const assertCurrent: NonNullable<BrowserRequest["assertCurrent"]> = async (profile) => {
    assertRequesterCurrent();
    if (profile) {
      resolvedProfile = profile.name;
    }
    await assertDashboardCurrent?.(profile);
    assertRequesterCurrent();
  };
  const dispatch = (timeoutSignal?: AbortSignal) =>
    dispatcher.dispatch({
      method: methodRaw,
      path,
      query,
      body,
      signal:
        timeoutSignal && requestSignal
          ? AbortSignal.any([timeoutSignal, requestSignal])
          : (timeoutSignal ?? requestSignal),
      ...(requester ? { requester } : {}),
      assertCurrent,
    });
  let result;
  const toolTab = createBrowserTabObservation(operatorUi);
  try {
    await assertCurrent();
    result = await withBrowserRequestScope({ toolTab }, async () =>
      timeoutMs ? await withTimeout(dispatch, timeoutMs, "browser request") : await dispatch(),
    );
    toolTab.signal.throwIfAborted();
  } catch (err) {
    reject(
      ErrorCodes.UNAVAILABLE,
      toolTab.signal.aborted ? "Wait for sign-in to finish." : formatErrorMessage(err),
    );
    return;
  } finally {
    toolTab.release();
  }

  if (result.status >= 400) {
    const message =
      result.body && typeof result.body === "object" && "error" in result.body
        ? String((result.body as { error?: unknown }).error)
        : `browser request failed (${result.status})`;
    const code = result.status >= 500 ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST;
    reject(code, message, { details: result.body });
    return;
  }

  try {
    const scopedResult = tabScope
      ? await applyTabScope({
          result: result.body,
          profile: resolvedProfile,
          defaultProfile: ready.resolved.defaultProfile,
          closeTab: async (targetId, profile) => {
            assertRequesterCurrent();
            const closed = await dispatcher.dispatch({
              method: "DELETE",
              path: `/tabs/${encodeURIComponent(targetId)}`,
              query: { profile, targetIdMode: "raw" },
              signal: requestSignal,
              ...(requester ? { requester } : {}),
              assertCurrent,
            });
            assertRequesterCurrent();
            if (closed.status >= 400) {
              throw new Error(`Failed to close newly opened browser tab (${closed.status})`);
            }
          },
        })
      : result.body;
    respond(true, scopedResult);
  } catch (error) {
    reject(ErrorCodes.UNAVAILABLE, formatErrorMessage(error));
  }
}

export const browserHandlers = {
  "browser.request": handleBrowserGatewayRequest,
} satisfies GatewayRequestHandlers;
