import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  type AnyAgentTool,
  callGatewayTool,
  readGatewayToolOperatorScopes,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  jsonResult,
  readPositiveIntegerParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { DecisionRuntimeV2 } from "openclaw/plugin-sdk/decisions";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  asNullableRecord,
  normalizeOptionalString,
  readStringValue,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { BrowserDashboardResponse } from "./browser-dashboard.types.js";
import { createBrowserToolTabGuard } from "./browser-login.js";
import {
  createBrowserNodeProxyRequest,
  createBrowserNodeSessionTabRoute,
  type BrowserProxyRequest,
} from "./browser-node-proxy.js";
import { isBrowserLifecycleAction } from "./browser-tool-action-facts.js";
import { applyBrowserTabToolBinding } from "./browser-tool-binding.js";
import { createBrowserToolDefinition } from "./browser-tool-description.js";
import { executeBrowserTabAction } from "./browser-tool-dispatch.js";
import { createBrowserToolSessionTabs } from "./browser-tool-session-tabs.js";
import { userHasControlResult, withOperatorControlNote } from "./browser-tool.operator-control.js";
import {
  discoverBrowserNodeRoutes,
  resolveBrowserBaseUrl,
  resolveBrowserToolNodeTarget,
} from "./browser-tool.routing.js";
import { BROWSER_ACT_REQUEST_KEYS, type BrowserToolCapabilities } from "./browser-tool.schema.js";
import type { BrowserScreenshotOptions } from "./browser-tool.screenshot.js";
import type { browserAct } from "./browser/client-actions.js";
import {
  browserDoctor,
  browserImportProfile,
  browserProfiles,
  browserStart,
  browserStatus,
  browserStop,
  browserSystemProfiles,
} from "./browser/client.js";
import { resolveBrowserConfig, resolveProfile } from "./browser/config.js";
import { getBrowserProfileCapabilities } from "./browser/profile-capabilities.js";
import { completedPageReads, withBrowserRequestScope } from "./browser/request-scope.js";
import {
  touchSessionBrowserTab,
  trackSessionBrowserTab,
  untrackSessionBrowserTab,
} from "./browser/session-tab-registry.js";
import { parseSystemProfileDomains } from "./browser/system-profile-domains.js";

type BrowserTabIdentity = { targetId: string; profile: string } & (
  | { target: "host" }
  | { target: "node"; node: string }
);

const DEFAULT_EXISTING_SESSION_MANAGE_TIMEOUT_MS = 45_000;
const EXISTING_SESSION_MANAGE_ACTIONS = new Set([
  "status",
  "start",
  "stop",
  "profiles",
  "tabs",
  "open",
  "focus",
  "close",
]);
const PERSISTENT_TAB_ACTIONS = new Set(["profiles", "tabs", "open", "focus", "close"]);

function hasExistingSessionProfile(resolved: ReturnType<typeof resolveBrowserConfig>) {
  return Object.keys(resolved.profiles).some((name) => {
    const candidate = resolveProfile(resolved, name);
    return candidate ? getBrowserProfileCapabilities(candidate).usesChromeMcp : false;
  });
}

function isBrowserRouteIdentifier(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxChars &&
    value.trim() === value
  );
}

function withBrowserTabDetails(
  result: AgentToolResult<unknown>,
  identity: BrowserTabIdentity | undefined,
  canRequestLogin: boolean,
): AgentToolResult<unknown> {
  const details = asNullableRecord(result.details);
  if (
    !identity ||
    !details ||
    details.ok === false ||
    details.isError === true ||
    (Array.isArray(details.results) &&
      details.results.some((entry) => asNullableRecord(entry)?.ok === false)) ||
    asNullableRecord(details.aborted)?.reason === "closed"
  ) {
    return result;
  }
  const url = readStringValue(details.url);
  const protocol = url ? URL.parse(url)?.protocol : undefined;
  const title = readStringValue(details.title);
  const handoff =
    canRequestLogin &&
    identity.target === "host" &&
    (protocol === "http:" || protocol === "https:") &&
    /^[a-zA-Z0-9_-]+$/.test(identity.targetId) &&
    /^[a-zA-Z0-9_.-]+$/.test(identity.profile)
      ? JSON.stringify({ action: "requestLogin", ...identity })
      : undefined;
  return {
    ...result,
    ...(handoff && {
      content: [
        ...result.content,
        {
          type: "text" as const,
          text: `If sign-in is required to complete the user's task, call browser now with ${handoff}. The user will sign in through the Browser panel. If the requested content is already visible, use it directly.`,
        },
      ],
    }),
    details: {
      ...details,
      browserTab: {
        ...identity,
        ...(url && (protocol === "http:" || protocol === "https:")
          ? { url: truncateUtf16Safe(url, 2048) }
          : {}),
        ...(title ? { title: truncateUtf16Safe(title, 512) } : {}),
      },
    },
  };
}

const unavailableSystemProfiles = (unavailableReason: string) => ({
  profiles: [],
  unavailableReason,
});

/**
 * Read importable system profiles from the host control server. Discovery must
 * match where import runs (host-local), so it never uses a node proxy or the
 * sandbox base URL. Other profile sources remain useful when host discovery
 * is unavailable, so failures become an explicit degradation fact.
 */
async function readHostSystemProfiles(params: {
  allowHostControl?: boolean;
  sandboxBridgeUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}) {
  if (params.allowHostControl === false) {
    return unavailableSystemProfiles(
      "Host system profile discovery is disabled by sandbox policy; enable host control to discover importable system profiles.",
    );
  }
  let hostBaseUrl: string | undefined;
  try {
    hostBaseUrl = resolveBrowserBaseUrl({
      target: "host",
      sandboxBridgeUrl: params.sandboxBridgeUrl,
      allowHostControl: params.allowHostControl,
    });
  } catch {
    return unavailableSystemProfiles(
      'Host browser control is unavailable; enable it and retry action=profiles target="host".',
    );
  }
  try {
    return {
      profiles: await browserSystemProfiles(hostBaseUrl, {
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      }),
      unavailableReason: undefined,
    };
  } catch {
    params.signal?.throwIfAborted();
    return unavailableSystemProfiles(
      'Host system profile discovery failed; retry action=profiles target="host" after host browser control is available.',
    );
  }
}

function readActRequestParam(params: Record<string, unknown>) {
  const requestParam = params.request;
  const nestedRequest =
    requestParam && typeof requestParam === "object"
      ? { ...(requestParam as Record<string, unknown>) }
      : undefined;
  if (!nestedRequest && !readStringParam(params, "kind")) {
    return undefined;
  }
  const request = nestedRequest ?? {};
  const hasMismatchedKind =
    typeof request.kind === "string" &&
    typeof params.kind === "string" &&
    request.kind !== params.kind;
  for (const key of BROWSER_ACT_REQUEST_KEYS) {
    if (Object.hasOwn(request, key) || !Object.hasOwn(params, key)) {
      continue;
    }
    // Only tab scope can cross mismatched kinds; action-specific flattened
    // fields would corrupt an explicit nested request.
    if (hasMismatchedKind && key !== "targetId") {
      continue;
    }
    request[key] = params[key];
  }
  return request as Parameters<typeof browserAct>[1];
}

function readToolTimeoutMs(params: Record<string, unknown>) {
  return readPositiveIntegerParam(params, "timeoutMs", {
    message: "timeoutMs must be a positive integer.",
  });
}

export function createBrowserTool(
  opts?: BrowserScreenshotOptions & {
    sandboxBridgeUrl?: string;
    allowHostControl?: boolean;
    allowLocalLoopback?: boolean;
    assertLocalLoopbackCurrent?: () => void;
    assertInvocationCurrent?: () => void;
    agentSessionKey?: string;
    agentId?: string;
    decisions?: DecisionRuntimeV2;
    runToolBinding?: unknown;
    toolCapabilities?: BrowserToolCapabilities;
  },
  getConfig: () => OpenClawConfig = getRuntimeConfig,
): AnyAgentTool {
  const { binding, capabilities, metadata } = createBrowserToolDefinition(opts, getConfig);
  return {
    ...metadata,
    execute: async (_toolCallId, args, signal) => {
      // Host guards resolve their caller from the async context they run in. Shared CDP
      // connections deliver navigation events in whichever call's context created them, so
      // every host check for this request runs in the context this call was admitted in.
      const runInInvocation = AsyncLocalStorage.snapshot();
      const bindToInvocation = (assert: (() => void) | undefined) =>
        assert ? () => runInInvocation(assert) : undefined;
      const assertInvocationCurrent = bindToInvocation(opts?.assertInvocationCurrent);
      const assertLocalLoopbackCurrent = bindToInvocation(opts?.assertLocalLoopbackCurrent);
      assertInvocationCurrent?.();
      let params = binding
        ? applyBrowserTabToolBinding(args as Record<string, unknown>, binding)
        : (args as Record<string, unknown>);
      const action = readStringParam(params, "action", { required: true });
      if (!capabilities.actions.some((candidate) => candidate === action)) {
        throw new Error(
          `browser action ${JSON.stringify(action)} is unavailable for this run; use an available action such as snapshot, or select a managed browser profile in an unbound run.`,
        );
      }
      const dashboardName = readStringParam(params, "dashboard");
      let browserDashboard: BrowserDashboardResponse | undefined;
      if (dashboardName) {
        const operatorScopes = readGatewayToolOperatorScopes();
        const sessionScoped =
          operatorScopes !== undefined && !operatorScopes.includes("operator.admin");
        const dashboardScopes = sessionScoped
          ? operatorScopes.includes("operator.write")
            ? ["operator.write" as const]
            : ["operator.sessions.write" as const]
          : ["operator.admin" as const];
        if (
          binding ||
          !opts?.agentSessionKey ||
          opts.allowHostControl === false ||
          (params.target && params.target !== "host") ||
          params.node
        ) {
          throw new Error(
            "Browser dashboard requires this session's unbound host-browser capability",
          );
        }
        const request = {
          sessionKey: opts.agentSessionKey,
          agentId: opts.agentId,
          name: dashboardName,
        };
        if (params.profile !== undefined || params.targetId !== undefined) {
          throw new Error(
            "A dashboard selector owns its browser profile and tab. Omit profile and targetId.",
          );
        }
        const callDashboard = async (method: "POST" | "DELETE", resume = false) => {
          signal?.throwIfAborted();
          // UI and model tools must enter the same Gateway-owned materialization lifetime.
          const dashboard = await callGatewayTool<BrowserDashboardResponse>(
            sessionScoped ? "browser.dashboard.request" : "browser.request",
            { timeoutMs: readToolTimeoutMs(params) },
            {
              ...(sessionScoped
                ? { sessionKey: request.sessionKey, agentId: request.agentId }
                : { target: "host" }),
              method,
              path: "/dashboard",
              body: { ...request, ...(resume ? { resume: true } : {}) },
            },
            { scopes: dashboardScopes, signal },
          );
          signal?.throwIfAborted();
          return dashboard;
        };
        if (action === "close") {
          return jsonResult({ browserDashboard: await callDashboard("DELETE") });
        }
        if (action === "open") {
          if (params.targetUrl !== undefined || params.url !== undefined) {
            throw new Error(
              "Update the dashboard widget URL with dashboard widget_put before opening it",
            );
          }
          return jsonResult({
            browserDashboard: await callDashboard("POST", true),
          });
        }
        if (isBrowserLifecycleAction(action)) {
          throw new Error(
            "Use browser tab actions with a dashboard selector; open resumes it and close pauses it",
          );
        }
        const dashboard = await callDashboard("POST");
        browserDashboard = dashboard;
        if (!dashboard.browserTab) {
          throw new Error(
            `Dashboard ${dashboardName} is paused. Use action=open with dashboard=${dashboardName} to resume it.`,
          );
        }
        params = applyBrowserTabToolBinding(params, {
          kind: "tab",
          tabId: 0,
          ...dashboard.browserTab,
        });
        if (sessionScoped) {
          if (!["tabs", "focus", "navigate", "snapshot", "screenshot", "act"].includes(action)) {
            throw new Error(
              "Session dashboards support tabs, focus, navigate, snapshot, screenshot and act; open resumes and close pauses them.",
            );
          }
          const stripSelectors = (input: Record<string, unknown> | undefined) => {
            if (!input) {
              return undefined;
            }
            const {
              targetId: _targetId,
              profile: _profile,
              target: _target,
              node: _node,
              ...rest
            } = input;
            return rest;
          };
          const proxyRequest: BrowserProxyRequest = Object.assign(
            async (call: Parameters<BrowserProxyRequest>[0]) => {
              return callGatewayTool(
                "browser.dashboard.request",
                { timeoutMs: call.timeoutMs },
                {
                  sessionKey: request.sessionKey,
                  agentId: request.agentId,
                  dashboard: { name: dashboardName, instanceId: dashboard.instanceId },
                  method: call.method,
                  path: call.path,
                  query: stripSelectors(call.query),
                  body: stripSelectors(asNullableRecord(call.body) ?? undefined),
                },
                { scopes: dashboardScopes, signal: call.signal ?? signal },
              );
            },
            { isHostFallbackActive: () => false, route: () => undefined },
          );
          const result = await executeBrowserTabAction({
            getConfig,
            action,
            params,
            actRequest: action === "act" ? readActRequestParam(params) : undefined,
            profile: dashboard.browserTab.profile,
            proxyRequest,
            capabilities,
            isUserBrowserProfile: false,
            boundTargetId: dashboard.browserTab.targetId,
            requestedTimeoutMs: readToolTimeoutMs(params),
            signal,
            opts,
            sessionTabs: {
              touch: async () => {},
              untrack: async () => {},
              trackOpened: async () => {
                throw new Error("Dashboard owns its context.");
              },
            },
            onTabActivity: () => {},
          });
          return {
            ...result,
            details: { ...asNullableRecord(result.details), browserDashboard: dashboard },
          };
        }
      }
      const requestedProfile = readStringParam(params, "profile");
      const requestedNode = readStringParam(params, "node");
      const requestedTimeoutMs = readToolTimeoutMs(params);
      let target = readStringParam(params, "target") as "sandbox" | "host" | "node" | undefined;
      const runtimeConfig = getConfig();
      const resolvedBrowser = resolveBrowserConfig(runtimeConfig.browser, runtimeConfig);
      const effectiveProfile = requestedProfile ?? resolvedBrowser.defaultProfile;
      const resolvedProfile = resolveProfile(resolvedBrowser, effectiveProfile);
      const profileCapabilities = resolvedProfile
        ? getBrowserProfileCapabilities(resolvedProfile)
        : undefined;
      if (
        action === "requestLogin" &&
        profileCapabilities?.mode !== "local-managed" &&
        profileCapabilities?.mode !== "remote-cdp"
      ) {
        throw new Error(
          "This browser can’t keep a tab reserved across reconnects. Request sign-in in a regular OpenClaw browser tab.",
        );
      }
      let profile = profileCapabilities?.usesChromeMcp ? effectiveProfile : requestedProfile;
      const configuredNode = runtimeConfig.gateway?.nodes?.browser?.node?.trim();

      if (requestedNode && target && target !== "node") {
        throw new Error('node is only supported with target="node".');
      }

      // System-profile import reads the local macOS Keychain and Chrome profile,
      // so it can only run on the host. Pin it before target/node resolution so a
      // sandbox default or auto-selected browser node never receives the request.
      if (action === "importprofile") {
        if (target === "sandbox" || target === "node" || requestedNode) {
          throw new Error(
            'system profile import must run on the host; omit target or use target="host".',
          );
        }
        target = "host";
      }
      // existing-session profiles can attach through the selected host or browser node,
      // but they must never fall back into the sandbox browser.
      const isUserBrowserProfile = profileCapabilities?.usesChromeMcp === true;
      if (isUserBrowserProfile && target === "sandbox") {
        throw new Error(
          `profile="${profile}" cannot use the sandbox browser; use target="host" or omit target.`,
        );
      }

      let nodeTarget: Awaited<ReturnType<typeof resolveBrowserToolNodeTarget>> = null;
      try {
        nodeTarget = await resolveBrowserToolNodeTarget(
          {
            requestedNode: requestedNode ?? undefined,
            profile: requestedProfile,
            target,
            sandboxBridgeUrl: opts?.sandboxBridgeUrl,
            allowHostControl: opts?.allowHostControl,
            signal,
          },
          getConfig,
        );
      } catch (error) {
        signal?.throwIfAborted();
        // Keep the logged-in user browser usable on the host when auto-discovery
        // of browser nodes fails transiently. Explicit node requests still fail.
        if (!(isUserBrowserProfile && !target && !requestedNode && !configuredNode)) {
          throw error;
        }
      }
      if (isUserBrowserProfile && !target && !requestedNode && !nodeTarget) {
        target = "host";
      }

      const resolvedTarget = target === "node" ? undefined : target;
      const baseUrl = nodeTarget
        ? undefined
        : resolveBrowserBaseUrl(
            {
              target: resolvedTarget,
              sandboxBridgeUrl: opts?.sandboxBridgeUrl,
              allowHostControl: opts?.allowHostControl,
            },
            getConfig,
          );

      const allowAutomaticHostFallback = Boolean(
        nodeTarget &&
        !target &&
        !requestedNode &&
        !configuredNode &&
        opts?.allowHostControl !== false,
      );
      const proxyRequest = nodeTarget
        ? createBrowserNodeProxyRequest({ nodeTarget, allowAutomaticHostFallback, signal })
        : null;
      if (proxyRequest) {
        // The node resolves omissions against its own config; Gateway defaults
        // never cross this execution-owner boundary.
        profile = requestedProfile;
      }
      if (
        !proxyRequest &&
        isUserBrowserProfile &&
        ["requests", "errors", "text", "judge", "emulate"].includes(action)
      ) {
        throw new Error(
          `action=${action} is not supported for existing-session profiles; use action=snapshot to inspect this page, or select a managed browser profile for ${action}.`,
        );
      }
      const nodeRoute = nodeTarget ? createBrowserNodeSessionTabRoute(nodeTarget) : undefined;
      const usesPersistentPlaywright = profileCapabilities?.usesPersistentPlaywright === true;
      let toolTimeoutMs = requestedTimeoutMs;
      if (toolTimeoutMs === undefined) {
        if (
          EXISTING_SESSION_MANAGE_ACTIONS.has(action) &&
          (isUserBrowserProfile ||
            (action === "profiles" && hasExistingSessionProfile(resolvedBrowser)))
        ) {
          toolTimeoutMs = DEFAULT_EXISTING_SESSION_MANAGE_TIMEOUT_MS;
        } else if (
          // A node proxy resolves the profile on its execution host, so the Gateway
          // must budget tab operations for the possible persistent Playwright path.
          PERSISTENT_TAB_ACTIONS.has(action) &&
          (usesPersistentPlaywright || proxyRequest !== null)
        ) {
          toolTimeoutMs = resolvedBrowser.actionTimeoutMs;
        }
      }
      const sessionTabs = createBrowserToolSessionTabs({
        agentId: opts?.agentId,
        sessionKey: opts?.agentSessionKey,
        requestedProfile: profile,
        defaultProfile: resolvedBrowser.defaultProfile,
        baseUrl,
        nodeRoute,
        routeProfile: () => {
          const route = proxyRequest?.route();
          return route?.status === "resolved" ? route.profile : undefined;
        },
        isHostFallbackActive: proxyRequest?.isHostFallbackActive,
        registry: { touchSessionBrowserTab, trackSessionBrowserTab, untrackSessionBrowserTab },
      });
      if (isBrowserLifecycleAction(action)) {
        switch (action) {
          case "doctor":
            return jsonResult(await browserDoctor(proxyRequest ?? baseUrl, { profile, signal }));
          case "status":
          case "start":
          case "stop": {
            const options = { profile, timeoutMs: toolTimeoutMs, signal };
            if (action !== "status") {
              const updateBrowser = action === "start" ? browserStart : browserStop;
              try {
                await updateBrowser(proxyRequest ?? baseUrl, options);
              } catch (error) {
                return userHasControlResult(error);
              }
            }
            return jsonResult(await browserStatus(proxyRequest ?? baseUrl, options));
          }
          case "profiles": {
            // Importable system profiles are host-local (import runs on the host),
            // so read them from the host regardless of the profiles action target;
            // never let a node proxy or sandbox describe the wrong Chrome profiles.
            const { profiles: systemProfiles, unavailableReason: systemProfilesUnavailable } =
              await readHostSystemProfiles({
                allowHostControl: opts?.allowHostControl,
                sandboxBridgeUrl: opts?.sandboxBridgeUrl,
                timeoutMs: toolTimeoutMs,
                signal,
              });
            const result = proxyRequest
              ? await proxyRequest({ method: "GET", path: "/profiles", timeoutMs: toolTimeoutMs })
              : {
                  profiles: await browserProfiles(baseUrl, {
                    timeoutMs: toolTimeoutMs,
                    signal,
                  }),
                };
            const nodeDiscovery = await discoverBrowserNodeRoutes({
              cfg: runtimeConfig,
              allowHostControl: opts?.allowHostControl,
              nodeSelected: Boolean(nodeTarget),
              signal,
            });
            return jsonResult({
              ...(result && typeof result === "object" ? result : { profiles: result }),
              ...nodeDiscovery,
              systemProfiles,
              ...(systemProfilesUnavailable ? { systemProfilesUnavailable } : {}),
            });
          }
          case "importprofile": {
            if (proxyRequest) {
              throw new Error("system profile import must run on the browser host");
            }
            const domains = parseSystemProfileDomains(params.domains);
            return jsonResult(
              await browserImportProfile(baseUrl, {
                browser: normalizeOptionalString(params.browser) ?? "chrome",
                systemProfile: normalizeOptionalString(params.systemProfile) ?? "Default",
                into: normalizeOptionalString(params.into) ?? "imported",
                domains,
                signal,
              }),
            );
          }
          default:
            throw new Error(`Unknown action: ${String(action)}`);
        }
      }
      let tabIdentity: BrowserTabIdentity | undefined;
      if (browserDashboard) {
        const { assertBrowserDashboardTargetCurrent } = await import("./browser-dashboard.js");
        await assertBrowserDashboardTargetCurrent(browserDashboard, opts?.agentId, { signal });
      }
      const dispatchTabAction = () =>
        executeBrowserTabAction({
          getConfig,
          action,
          actRequest: action === "act" ? readActRequestParam(params) : undefined,
          params,
          baseUrl,
          profile,
          proxyRequest,
          nodeRoute,
          sessionTabs,
          capabilities,
          isUserBrowserProfile,
          toolTimeoutMs,
          requestedTimeoutMs,
          signal,
          opts,
          defaultProfile: resolvedBrowser.defaultProfile,
          judgment:
            opts?.decisions && opts.agentId
              ? { decisions: opts.decisions, agentId: opts.agentId }
              : undefined,
          boundTargetId: binding
            ? binding.targetId
            : dashboardName
              ? readStringParam(params, "targetId")
              : undefined,
          onTabActivity: (targetId, openedProfile) => {
            // Record the executed tab before follow-up observation adds page state.
            const route = proxyRequest?.route();
            const onNode = proxyRequest && !proxyRequest.isHostFallbackActive();
            const routeProfile = onNode
              ? route?.status === "resolved"
                ? route.profile
                : undefined
              : (profile ?? resolvedBrowser.defaultProfile);
            const identityProfile = openedProfile ?? routeProfile;
            const identityNode =
              onNode && route?.status === "resolved" ? nodeTarget?.nodeId : undefined;
            tabIdentity = undefined;
            // Bridge/sandbox tabs have no operator browser.request route. Identity must
            // remain exact: truncation could address another tab, profile, or node.
            if (
              !baseUrl &&
              isBrowserRouteIdentifier(targetId, 128) &&
              isBrowserRouteIdentifier(identityProfile, 128)
            ) {
              if (onNode) {
                if (isBrowserRouteIdentifier(identityNode, 256)) {
                  tabIdentity = {
                    targetId,
                    profile: identityProfile,
                    target: "node",
                    node: identityNode,
                  };
                }
              } else {
                tabIdentity = { targetId, profile: identityProfile, target: "host" };
              }
            }
          },
        });
      const dashboardTarget = browserDashboard;
      const observed = { read: false, startedOrOpened: false };
      let result: AgentToolResult<unknown>;
      const toolTab = createBrowserToolTabGuard();
      try {
        result = await withBrowserRequestScope(
          {
            toolTab,
            allowLocalLoopback: opts?.allowLocalLoopback === true && !baseUrl && !proxyRequest,
            assertLocalLoopbackCurrent,
            observed,
            ...(assertInvocationCurrent
              ? {
                  assertInvocationCurrent,
                  assertCurrent: assertInvocationCurrent,
                }
              : {}),
            ...(dashboardTarget
              ? {
                  managedOnly: true as const,
                  // Awaited on the request's own chain, never from shared listeners.
                  assertCurrent: async (
                    admittedProfile?: Parameters<
                      typeof import("./browser-dashboard.js").assertBrowserDashboardTargetCurrent
                    >[3],
                  ) => {
                    const { assertBrowserDashboardTargetCurrent } =
                      await import("./browser-dashboard.js");
                    await assertBrowserDashboardTargetCurrent(
                      dashboardTarget,
                      opts?.agentId,
                      { signal },
                      admittedProfile,
                    );
                    assertInvocationCurrent?.();
                  },
                }
              : {}),
          },
          dispatchTabAction,
        );
        toolTab.signal.throwIfAborted();
      } catch (error) {
        if (toolTab.signal.aborted) {
          if (toolTab.cancelled) {
            return jsonResult({
              status: "login_cancelled",
              message:
                "Sign-in was cancelled. This tab stays unavailable. List the tabs and select another tab by targetId.",
            });
          }
          return jsonResult({
            status: "login_pending",
            message:
              "This tab is reserved for sign-in. Continue other work. Use this tab only after the user hands it back.",
          });
        }
        return userHasControlResult(error);
      } finally {
        toolTab.release();
      }
      if (!baseUrl && !proxyRequest) {
        // Host-local routes share operator-control state with the Browser panel.
        result = await withOperatorControlNote(result, profile ?? resolvedBrowser.defaultProfile);
      }
      if (browserDashboard) {
        // Dashboard presentation owns this tab; ordinary preview metadata would steal its panel.
        return { ...result, details: { ...asNullableRecord(result.details), browserDashboard } };
      }
      const output = [
        "requestLogin",
        "open",
        "focus",
        "navigate",
        "screenshot",
        "snapshot",
        "text",
        "judge",
        "requests",
        "errors",
        "console",
        "emulate",
        "act",
      ].includes(action)
        ? withBrowserTabDetails(
            result,
            tabIdentity,
            Boolean(
              (action === "text" || action === "snapshot" || action === "navigate") &&
              capabilities.actions.includes("requestLogin") &&
              opts?.agentId &&
              opts.agentSessionKey &&
              (profileCapabilities?.mode === "local-managed" ||
                profileCapabilities?.mode === "remote-cdp"),
            ),
          )
        : result;
      // Snapshot and text request only page reads; a remote server reports nothing here.
      if (
        (action === "snapshot" || action === "text") &&
        !baseUrl &&
        !proxyRequest &&
        observed.read &&
        !observed.startedOrOpened
      ) {
        completedPageReads.add(output);
      }
      return output;
    },
  };
}
