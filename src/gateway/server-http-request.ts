import type { IncomingMessage, ServerResponse } from "node:http";
import { isControlUiFocusPath } from "@openclaw/session-url-contract";
import { ARTIFACT_DOWNLOAD_PATH } from "../../packages/gateway-protocol/src/artifact-download.js";
import { isCoreCanvasHostEnabled } from "../canvas/config.js";
import { isCanvasDocumentHttpPath } from "../canvas/constants.js";
import { getRuntimeConfig } from "../config/io.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { sendJsonNoStore } from "../infra/http-json.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { readTailscaleWhoisIdentity } from "../infra/tailscale.js";
import { parseDevicePairingJoinRequestPath } from "../pairing/join-code.js";
import { getWebhookLegacyListener } from "../plugins/http-legacy-listener.js";
import { getPluginHttpRouteCanonicalPath } from "../plugins/http-path.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { NODE_WORKER_BUNDLE_TRANSFER_PATH } from "../worker/node-bundle-install-protocol.js";
import { resolveAssistantAgentId } from "./assistant-identity.js";
import { parseBrowserPairRequestPath } from "./browser-pair-route.js";
import { parseControlUiResourcePath } from "./control-ui-contract.js";
import { respondNotFound, respondPlainText } from "./control-ui-http-utils.js";
import {
  CONTROL_UI_IMAGE_HTTP_ROUTES,
  CONTROL_UI_USER_IMAGE_HTTP_ROUTES,
} from "./control-ui-image-http-routes.js";
import { controlUiPluginAssetRoot } from "./control-ui-plugin-assets-contract.js";
import { resolveAssistantMediaRoutePath } from "./control-ui-resource-routes.js";
import {
  isControlUiHttpRequest,
  isControlUiApprovalDocumentPath,
  isControlUiPluginManagerRequest,
} from "./control-ui-routing.js";
import { createControlUiSessionRoutes } from "./control-ui-session-routes.js";
import { isControlUiSharePath } from "./control-ui-share.js";
import { normalizeControlUiBasePath } from "./control-ui-shared.js";
import {
  classifyGatewayProbePath,
  classifyMcpAppStandalonePath,
  classifyNodeWorkerBundleTransferPath,
  classifyNodeWorkspaceTransferPath,
  classifyWorkerGatewayPath,
  classifyWorkerBootstrapArtifactTransferPath,
  WORKER_BOOTSTRAP_ARTIFACT_TRANSFER_PATH,
} from "./gateway-http-route-contracts.js";
import type { authorizePluginGatewayHttpRequestOrReply } from "./http-auth-utils.js";
import {
  finishFailedGatewayHttpResponse,
  finishGatewayHttpDatabaseAdmissionError,
  sendGatewayAuthFailure,
  setDefaultSecurityHeaders,
  isWebSocketUpgradeRequest,
} from "./http-common.js";
import { createNativeAppDeviceLoginResolver } from "./http-device-login.js";
import {
  finishGatewayHttpAuthorityError,
  runGatewayHttpRequest,
} from "./http-request-authority.js";
import {
  assertRemoteControlUiIngressCurrent,
  getRemoteControlUiIngressContext,
  isManagedTailscaleServeRequest,
  isOpenClawIdBrowserChannelRequest,
  markGatewayIngressTransport,
  prepareGatewayIngressAttribution,
  readGatewayIngressTransport,
} from "./ingress-attribution.js";
import { isTrustedProxyAddress } from "./net.js";
import { normalizePluginNodeCapabilityScopedUrl } from "./plugin-node-capability.js";
import {
  handleProviderOAuthCallback,
  PROVIDER_OAUTH_CALLBACK_PATH,
  PROVIDER_OAUTH_CONTINUE_PATH,
} from "./provider-browser-auth.js";
import {
  resolveRemoteControlUiHttpRoute,
  type RemoteControlUiHttpRoute,
} from "./remote-control-ui-http-routing.js";
import {
  getNativeHookRelayModule,
  getControlUiModule,
  getControlUiAssistantMediaHandler,
  getControlUiPluginAssetsModule,
  getCanvasServeModule,
  getBoardHttpModule,
  getEmbeddingsHttpModule,
  getManagedMediaAttachmentsModule,
  getArtifactDownloadsModule,
  getMcpAppStandaloneModule,
  getModelsHttpModule,
  getOpenAiHttpModule,
  getOpenResponsesHttpModule,
  getSessionHistoryHttpModule,
  getSessionKillHttpModule,
  getSessionForceKillHttpModule,
  getToolsInvokeHttpModule,
  getBrowserPairHttpModule,
  getDevicePairingJoinHttpModule,
  getPluginNodeCapabilityAuthModule,
  getHttpAuthUtilsModule,
  getPluginRouteRuntimeScopesModule,
} from "./server-http-modules.js";
import {
  getCachedPluginGatewayAuthBypassPaths,
  shouldEnforceDefaultPluginGatewayAuth,
} from "./server-http-plugin-auth.js";
import { handleGatewayProbeRequest } from "./server-http-probes.js";
import {
  type GatewayHttpRoute,
  runWithGatewayHttpTrace,
  stageGatewayHttpRoute,
} from "./server-http-trace.js";
import type { GatewayHttpRequestHandler, GatewayHttpServerOptions } from "./server-http.types.js";
import { runWithGatewayHttpWorkAdmission } from "./server/http-work-admission.js";
import { resolvePluginRoutePathContext } from "./server/plugins-http/path-context.js";
import { isTerminalConfigEnabled } from "./terminal/enabled.js";
import { handleArtifactTransferHttpRequest } from "./worker-environments/artifact-transfer-http.js";
import { handleNodeWorkspaceTransferHttpRequest } from "./worker-environments/node-workspace-transfer-http.js";

type GatewayHttpRequestStage = () => Promise<boolean> | boolean;

function isActiveA2aDescendantPath(canonicalPath: string): boolean {
  if (!canonicalPath.startsWith("/a2a/v1/")) {
    return false;
  }
  const routes = getActivePluginRegistry()?.httpRoutes ?? [];
  return routes.some(
    (route) => route.pluginId === "a2a" && getPluginHttpRouteCanonicalPath(route) === "/a2a/v1",
  );
}

export function createGatewayHttpRequestHandler(
  opts: Omit<GatewayHttpServerOptions, "testListener" | "tlsOptions">,
): GatewayHttpRequestHandler {
  const {
    clients,
    controlUiRoot,
    handleHooksRequest,
    handlePluginRequest,
    shouldEnforcePluginGatewayAuth,
    resolvePluginNodeCapabilityRoute,
    resolvedAuth,
    rateLimiter,
    joinRateLimiter,
    getReadiness,
    getStartup,
  } = opts;
  const getResolvedAuth = opts.getResolvedAuth ?? (() => resolvedAuth);
  const resolveDeviceLogin = createNativeAppDeviceLoginResolver(clients);
  const loadGatewayConfig = opts.getRuntimeConfig ?? getRuntimeConfig;
  const uiMount = (options: typeof opts) => {
    const { controlUiBasePath } = options;
    const controlUiRouteBasePath = normalizeControlUiBasePath(controlUiBasePath);
    return {
      options,
      controlUiRouteBasePath,
      pluginAssetRoot: controlUiPluginAssetRoot(controlUiRouteBasePath),
      publicSessionRoute: createControlUiSessionRoutes(options),
    };
  };
  const configuredUi = uiMount(opts);
  const tunnelUi = configuredUi.controlUiRouteBasePath
    ? uiMount({ ...opts, controlUiBasePath: "" })
    : undefined;
  const handleServerRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    expectation?: "continue" | "reject",
  ) => {
    if (!readGatewayIngressTransport(req)) {
      markGatewayIngressTransport(req, opts.ingressTransport ?? { kind: "ordinary" });
    }
    return runWithGatewayHttpTrace(req, res, () =>
      runGatewayHttpRequest(req, res, opts.httpRequestLifetime, () =>
        runWithMainThreadTask("gateway:http", () => handleRequest(req, res, expectation)),
      ),
    ).catch((error: unknown) => {
      console.error("[gateway-http] failed to finalize request:", error);
      res.destroy(error instanceof Error ? error : undefined);
    });
  };

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    expectation?: "continue" | "reject",
  ): Promise<"failed" | undefined> {
    const { options, controlUiRouteBasePath, pluginAssetRoot, publicSessionRoute } =
      tunnelUi && isOpenClawIdBrowserChannelRequest(req) ? tunnelUi : configuredUi;
    const { controlUiBasePath } = options;
    const remoteIngress = getRemoteControlUiIngressContext(req);
    assertRemoteControlUiIngressCurrent(remoteIngress);
    if (getWebhookLegacyListener(req)) {
      try {
        if (!(await handlePluginRequest?.(req, res)) && !res.writableEnded && !res.destroyed) {
          res.writeHead(404);
          res.end();
        }
      } catch (error) {
        if (
          finishGatewayHttpAuthorityError(res, error) ||
          finishGatewayHttpDatabaseAdmissionError(res, error)
        ) {
          return undefined;
        }
        console.error("[gateway-http] legacy plugin request failed:", error);
        res.destroy(error instanceof Error ? error : undefined);
        return "failed";
      }
      return undefined;
    }
    setDefaultSecurityHeaders(res, getRuntimeConfigSnapshot()?.gateway?.http?.securityHeaders);
    if (expectation === "reject") {
      res.writeHead(417);
      res.end();
      return undefined;
    }
    if (expectation === "continue") {
      res.writeContinue();
    }

    if (isWebSocketUpgradeRequest(req)) {
      return undefined;
    }
    if (req.headers.upgrade !== undefined) {
      res.statusCode = 400;
      res.setHeader("Connection", "close");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Bad Request");
      return undefined;
    }

    try {
      const requestUrl = URL.parse(req.url ?? "/", "http://localhost");
      if (!requestUrl) {
        sendGatewayAuthFailure(res, { ok: false, reason: "unauthorized" });
        return undefined;
      }
      const requestPath = requestUrl.pathname;
      if (isControlUiSharePath(requestPath, controlUiRouteBasePath)) {
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
      }
      const remoteRoute = remoteIngress
        ? resolveRemoteControlUiHttpRoute(
            req,
            controlUiRouteBasePath,
            remoteIngress.resolvePrincipal().scopes,
          )
        : undefined;
      if (remoteIngress && !remoteRoute) {
        respondNotFound(res);
        return undefined;
      }
      const probeKind = classifyGatewayProbePath(requestPath);
      if (probeKind === "live") {
        await handleGatewayProbeRequest(
          req,
          res,
          requestPath,
          resolvedAuth,
          [],
          false,
          rateLimiter,
          getReadiness,
          getStartup,
        );
        return undefined;
      }

      const isUnclaimedA2aDescendantPath = (canonicalPath: string) =>
        !remoteIngress && isActiveA2aDescendantPath(canonicalPath);
      const shouldDeclineA2aControlUiFallback = (canonicalPath: string) =>
        !controlUiRouteBasePath && isUnclaimedA2aDescendantPath(canonicalPath);
      const startup = probeKind === "outside" ? getStartup?.() : undefined;
      if (
        startup &&
        startup.status !== "started" &&
        (!remoteIngress || remoteRoute === "document")
      ) {
        const { serveControlUiStartupRequest } = await import("./control-ui-availability.js");
        const startupCanonicalPath = resolvePluginRoutePathContext(requestPath).canonicalPath;
        if (
          await serveControlUiStartupRequest(req, res, startup, requestUrl, {
            ...options,
            ...(shouldDeclineA2aControlUiFallback(startupCanonicalPath)
              ? { declineUnmatchedFallback: true }
              : {}),
          })
        ) {
          return undefined;
        }
      }

      if (probeKind === "outside" || probeKind === "namespace") {
        await opts.waitForRequestRuntime?.();
      }
      const configSnapshot = loadGatewayConfig();
      const controlUiEnabled =
        opts.controlUiEnabled ?? configSnapshot.gateway?.controlUi?.enabled ?? true;
      const openAiChatCompletionsConfig = configSnapshot.gateway?.http?.endpoints?.chatCompletions;
      const openResponsesConfig = configSnapshot.gateway?.http?.endpoints?.responses;
      const openAiChatCompletionsEnabled =
        opts.openAiChatCompletionsEnabled ?? openAiChatCompletionsConfig?.enabled ?? false;
      const openResponsesEnabled =
        opts.openResponsesEnabled ?? openResponsesConfig?.enabled ?? false;
      const openAiCompatEnabled = openAiChatCompletionsEnabled || openResponsesEnabled;
      const trustedProxies = configSnapshot.gateway?.trustedProxies ?? [];
      const allowRealIpFallback = configSnapshot.gateway?.allowRealIpFallback === true;
      const ingressAttribution = prepareGatewayIngressAttribution({
        req,
        trustedProxies,
        trustedProxy: getResolvedAuth().trustedProxy,
        allowRealIpFallback,
        tailscaleWhois: (ip) =>
          readTailscaleWhoisIdentity(ip, undefined, { cacheTtlMs: 0, errorTtlMs: 0 }),
      });
      const scopedNodeCapability = normalizePluginNodeCapabilityScopedUrl(req.url ?? "/");
      if (scopedNodeCapability.malformedScopedPath) {
        respondPlainText(res, 400, "Bad Request");
        return undefined;
      }
      if (scopedNodeCapability.rewrittenUrl) {
        req.url = scopedNodeCapability.rewrittenUrl;
      }
      const scopedRequestPath = scopedNodeCapability.pathname;
      const pluginPathContext = resolvePluginRoutePathContext(scopedRequestPath);
      const nodeCapability = resolvePluginNodeCapabilityRoute?.(pluginPathContext);
      const resolvedAuthValue = getResolvedAuth();
      if (
        !remoteIngress &&
        (ingressAttribution.kind !== "unattributable-proxy" ||
          isTrustedProxyAddress(ingressAttribution.remoteAddress, trustedProxies)) &&
        (await handleGatewayProbeRequest(
          req,
          res,
          scopedRequestPath,
          resolvedAuthValue,
          trustedProxies,
          allowRealIpFallback,
          rateLimiter,
          getReadiness,
          getStartup,
        ))
      ) {
        return undefined;
      }
      if (ingressAttribution.kind === "unattributable-proxy") {
        opts.reportUnattributableProxy?.(ingressAttribution);
        if (
          !nodeCapability &&
          handlePluginRequest &&
          opts.isPluginAuthenticatedRoute?.(pluginPathContext) &&
          (await handlePluginRequest(req, res, pluginPathContext, {
            gatewayRequestClientIp: ingressAttribution.remoteAddress,
          }))
        ) {
          return undefined;
        }
        sendGatewayAuthFailure(res, { ok: false, reason: ingressAttribution.reason });
        return undefined;
      }
      const requestClientIp = ingressAttribution.clientIp;
      const routeAuth = {
        auth: resolvedAuthValue,
        cfg: configSnapshot,
        getRuntimeConfig: loadGatewayConfig,
        getResolvedAuth,
        trustedProxies,
        allowRealIpFallback,
        rateLimiter,
        resolveDeviceLogin,
      };
      const operatorAuth = () => ({
        ...routeAuth,
        resolveGatewayContext: opts.getGatewayRequestContext?.()?.resolveGatewayContext,
      });
      const controlUiRouteOptions = {
        basePath: controlUiBasePath,
        config: configSnapshot,
        ...routeAuth,
      };
      const loadControlUi = () =>
        isControlUiHttpRequest(req, controlUiRouteBasePath) ? getControlUiModule() : undefined;
      const handleControlUiRequest = async () =>
        (await loadControlUi())?.handleControlUiHttpRequest(req, res, {
          ...controlUiRouteOptions,
          terminalEnabled: opts.isTerminalEnabled?.() ?? isTerminalConfigEnabled(configSnapshot),
          agentId: resolveAssistantAgentId(configSnapshot),
          root: controlUiRoot,
          ...(shouldDeclineA2aControlUiFallback(pluginPathContext.canonicalPath)
            ? { declineUnmatchedFallback: true }
            : {}),
        }) ?? false;
      const handleStandaloneControlUiRequest = async () => {
        if (!controlUiEnabled || !(await handleControlUiRequest())) {
          respondNotFound(res);
        }
        return true;
      };
      const requestStages: GatewayHttpRequestStage[] = [];
      const addRequestStage = (
        enabled: boolean,
        stage: GatewayHttpRequestStage,
        admitted = false,
        remoteOwner?: RemoteControlUiHttpRoute,
      ) => {
        if (enabled && (!remoteIngress || remoteOwner === remoteRoute)) {
          requestStages.push(admitted ? () => runWithGatewayHttpWorkAdmission(res, stage) : stage);
        }
      };
      const addAdmittedStage = (
        enabled: boolean,
        stage: GatewayHttpRequestStage,
        remoteOwner?: RemoteControlUiHttpRoute,
      ) => addRequestStage(enabled, stage, true, remoteOwner);

      const workerGatewayRoute = classifyWorkerGatewayPath(scopedRequestPath);
      addRequestStage(workerGatewayRoute !== "outside", () => {
        respondNotFound(res);
        return true;
      });

      const transferRequest = {
        req,
        res,
        clientIp: ingressAttribution.rateLimit.subject.key,
        rateLimiter: joinRateLimiter,
      };
      addAdmittedStage(scopedRequestPath.startsWith("/__openclaw__/native-hook"), async () =>
        (await getNativeHookRelayModule()).handleNativeHookRelayHttpRequest(transferRequest),
      );
      addAdmittedStage(
        classifyWorkerBootstrapArtifactTransferPath(scopedRequestPath) !== "outside",
        () =>
          handleArtifactTransferHttpRequest({
            classifyPath: classifyWorkerBootstrapArtifactTransferPath,
            routePrefix: `${WORKER_BOOTSTRAP_ARTIFACT_TRANSFER_PATH}/artifacts/`,
            ...transferRequest,
            callback: opts.handleWorkerBootstrapArtifactTransferRequest,
          }),
      );

      addAdmittedStage(classifyNodeWorkerBundleTransferPath(scopedRequestPath) !== "outside", () =>
        handleArtifactTransferHttpRequest({
          classifyPath: classifyNodeWorkerBundleTransferPath,
          routePrefix: `${NODE_WORKER_BUNDLE_TRANSFER_PATH}/bundles/`,
          ...transferRequest,
          callback: opts.handleNodeWorkerBundleTransferRequest,
        }),
      );

      addAdmittedStage(classifyNodeWorkspaceTransferPath(scopedRequestPath) !== "outside", () =>
        handleNodeWorkspaceTransferHttpRequest({
          ...transferRequest,
          callback: opts.handleNodeWorkspaceTransferRequest,
        }),
      );

      const devicePairingJoinShortcode = await parseDevicePairingJoinRequestPath(
        scopedRequestPath,
        async (contextPath) =>
          contextPath === "" ||
          contextPath === controlUiRouteBasePath ||
          (await (
            await getDevicePairingJoinHttpModule()
          ).isDevicePairingJoinContextPath(contextPath, configSnapshot)),
      );
      if (devicePairingJoinShortcode !== null) {
        addAdmittedStage(true, async () =>
          (await getDevicePairingJoinHttpModule()).handleDevicePairingJoinHttpRequest({
            ...transferRequest,
            shortcode: devicePairingJoinShortcode,
          }),
        );
      }

      const browserPairAction = controlUiEnabled
        ? parseBrowserPairRequestPath(scopedRequestPath, controlUiRouteBasePath)
        : null;
      if (browserPairAction) {
        addAdmittedStage(true, async () =>
          (await getBrowserPairHttpModule()).handleBrowserPairHttpRequest({
            ...transferRequest,
            action: browserPairAction,
            config: configSnapshot,
          }),
        );
      }

      addAdmittedStage(
        scopedRequestPath === PROVIDER_OAUTH_CALLBACK_PATH ||
          scopedRequestPath === PROVIDER_OAUTH_CONTINUE_PATH,
        () => handleProviderOAuthCallback(req, res),
      );
      addAdmittedStage(
        scopedRequestPath === "/api/chat/video-upload" ||
          scopedRequestPath === `${controlUiRouteBasePath}/api/chat/video-upload`,
        async () => (await import("./chat-video-upload.js")).receiveChatVideo(req, res, clients),
        "video-upload",
      );
      addAdmittedStage(
        scopedRequestPath.startsWith(ARTIFACT_DOWNLOAD_PATH) ||
          (controlUiRouteBasePath.length > 0 &&
            scopedRequestPath.startsWith(`${controlUiRouteBasePath}${ARTIFACT_DOWNLOAD_PATH}`)),
        async () =>
          (await getArtifactDownloadsModule()).handleArtifactDownloadHttpRequest(req, res, {
            clients,
            basePath: controlUiRouteBasePath,
          }),
        "artifact",
      );
      addAdmittedStage(
        req.method === "GET" &&
          scopedRequestPath === "/oauth/mcp/callback" &&
          Boolean(opts.handleMcpOAuthCallbackRequest),
        () => opts.handleMcpOAuthCallbackRequest?.(req, res) ?? false,
      );
      addRequestStage(true, () => handleHooksRequest(req, res));
      addAdmittedStage(
        Boolean(opts.handleWatchNodeRequest) && scopedRequestPath.startsWith("/api/nodes/watch/"),
        () => opts.handleWatchNodeRequest?.(req, res) ?? false,
      );
      const addOpenAiRoute = (
        enabled: boolean,
        path: GatewayHttpRoute,
        stage: GatewayHttpRequestStage,
      ) => {
        const detail = path === "/v1/models" && scopedRequestPath.startsWith("/v1/models/");
        addAdmittedStage(enabled && (scopedRequestPath === path || detail), () => {
          stageGatewayHttpRoute(res, detail ? "/v1/models/{id}" : path);
          return stage();
        });
      };
      addOpenAiRoute(openAiCompatEnabled, "/v1/models", async () =>
        (await getModelsHttpModule()).handleOpenAiModelsHttpRequest(req, res, routeAuth),
      );
      addOpenAiRoute(openAiCompatEnabled, "/v1/embeddings", async () =>
        (await getEmbeddingsHttpModule()).handleOpenAiEmbeddingsHttpRequest(req, res, routeAuth),
      );
      addAdmittedStage(scopedRequestPath === "/tools/invoke", async () =>
        (await getToolsInvokeHttpModule()).handleToolsInvokeHttpRequest(req, res, {
          ...operatorAuth(),
          isStartupPluginRuntimeReady: opts.isStartupPluginRuntimeReady,
        }),
      );
      addAdmittedStage(/^\/sessions\/[^/]+\/kill$/.test(scopedRequestPath), async () =>
        (await getSessionKillHttpModule()).handleSessionKillHttpRequest(req, res, routeAuth),
      );
      addAdmittedStage(/^\/sessions\/[^/]+\/force-kill$/.test(scopedRequestPath), async () =>
        (await getSessionForceKillHttpModule()).handleSessionForceKillHttpRequest(req, res, {
          ...routeAuth,
          getGatewayRequestContext: opts.getGatewayRequestContext,
        }),
      );
      addAdmittedStage(/^\/sessions\/[^/]+\/history$/.test(scopedRequestPath), async () =>
        (await getSessionHistoryHttpModule()).handleSessionHistoryHttpRequest(req, res, {
          ...routeAuth,
          getCommittedRuntimeConfig: () =>
            opts.getGatewayRequestContext?.()?.getCommittedRuntimeConfig?.() ?? loadGatewayConfig(),
        }),
      );
      addAdmittedStage(
        scopedRequestPath.startsWith("/__openclaw__/board/"),
        async () =>
          (await getBoardHttpModule()).handleBoardHttpRequest(req, res, {
            resolveGatewayContext: opts.getGatewayRequestContext?.()?.resolveGatewayContext,
          }),
        "board",
      );
      addAdmittedStage(
        scopedRequestPath.startsWith(pluginAssetRoot),
        async () => {
          if (!controlUiEnabled) {
            respondNotFound(res);
            return true;
          }
          return await (
            await getControlUiPluginAssetsModule()
          ).handleControlUiPluginAssetRequest(req, res, controlUiRouteOptions);
        },
        "native-assets",
      );
      for (const [parse, loadHandler] of CONTROL_UI_USER_IMAGE_HTTP_ROUTES) {
        addAdmittedStage(
          parse(scopedRequestPath, controlUiRouteBasePath).matched,
          async () =>
            (await loadHandler())(req, res, scopedRequestPath, {
              ...routeAuth,
              basePath: controlUiRouteBasePath,
            }),
          "resource",
        );
      }
      addOpenAiRoute(openResponsesEnabled, "/v1/responses", async () =>
        (await getOpenResponsesHttpModule()).handleOpenResponsesHttpRequest(req, res, {
          ...operatorAuth(),
          config: openResponsesConfig,
        }),
      );
      addOpenAiRoute(openAiChatCompletionsEnabled, "/v1/chat/completions", async () =>
        (await getOpenAiHttpModule()).handleOpenAiHttpRequest(req, res, {
          ...operatorAuth(),
          config: openAiChatCompletionsConfig,
        }),
      );
      const approvalDocument = isControlUiApprovalDocumentPath({
        basePath: controlUiBasePath,
        pathname: scopedRequestPath,
      });
      const focusDocument = isControlUiFocusPath(scopedRequestPath, controlUiBasePath);
      const publicSessionPath = publicSessionRoute.matches(scopedRequestPath, req.url);
      addRequestStage(!controlUiEnabled && publicSessionPath, () => publicSessionRoute.reject(res));
      addAdmittedStage(controlUiEnabled && publicSessionPath, () =>
        publicSessionRoute.serve({
          ...routeAuth,
          req,
          res,
          config: configSnapshot,
          ingress: ingressAttribution,
        }),
      );
      addRequestStage(
        approvalDocument ||
          (isControlUiSharePath(scopedRequestPath, controlUiRouteBasePath) && !publicSessionPath),
        handleStandaloneControlUiRequest,
      );
      addRequestStage(Boolean(nodeCapability), async () => {
        const { authorizePluginNodeCapabilityRequest } = await getPluginNodeCapabilityAuthModule();
        const ok = await authorizePluginNodeCapabilityRequest({
          req,
          auth: resolvedAuthValue,
          trustedProxies,
          allowRealIpFallback,
          clients,
          nodeCapability: nodeCapability!,
          capability: scopedNodeCapability.capability,
          rateLimiter,
        });
        if (!ok.ok) {
          sendGatewayAuthFailure(res, ok);
          return true;
        }
        return false;
      });
      addRequestStage(
        Boolean(nodeCapability) &&
          isCoreCanvasHostEnabled(configSnapshot) &&
          isCanvasDocumentHttpPath(scopedRequestPath),
        async () => (await getCanvasServeModule()).handleCanvasDocumentHttpRequest(req, res),
      );
      addRequestStage(
        controlUiEnabled &&
          isControlUiPluginManagerRequest({
            basePath: controlUiBasePath,
            pathname: scopedRequestPath,
            method: req.method,
          }),
        handleControlUiRequest,
        false,
        "document",
      );
      const mcpAppRoute = classifyMcpAppStandalonePath(scopedRequestPath);
      addAdmittedStage(
        configSnapshot.mcp?.apps?.enabled === true &&
          (mcpAppRoute === "shell" || mcpAppRoute === "view"),
        async () => {
          const { MANAGED_TAILSCALE_SANDBOX_UNAVAILABLE, resolveSandboxOrigin } =
            await import("./sandbox-view.js");
          const sandboxOrigin = resolveSandboxOrigin(
            configSnapshot.mcp?.apps?.sandboxOrigin,
            isManagedTailscaleServeRequest(req, ingressAttribution),
          );
          if (sandboxOrigin === null && (req.method === "GET" || req.method === "HEAD")) {
            respondPlainText(res, 503, MANAGED_TAILSCALE_SANDBOX_UNAVAILABLE);
            return true;
          }
          return (await getMcpAppStandaloneModule()).handleMcpAppStandaloneHttpRequest(req, res, {
            sandboxPort: configSnapshot.mcp?.apps?.sandboxPort,
            sandboxOrigin: sandboxOrigin ?? undefined,
            policyContext: opts.getGatewayRequestContext?.(),
          });
        },
      );
      if (handlePluginRequest && (!remoteIngress || remoteRoute === "plugin-panel")) {
        let pluginAuthorization: Awaited<
          ReturnType<typeof authorizePluginGatewayHttpRequestOrReply>
        > = null;
        requestStages.push(
          async () => {
            if (
              !remoteIngress &&
              (!(shouldEnforcePluginGatewayAuth ?? shouldEnforceDefaultPluginGatewayAuth)(
                pluginPathContext,
              ) ||
                (await getCachedPluginGatewayAuthBypassPaths(configSnapshot)).has(
                  scopedRequestPath,
                ))
            ) {
              return false;
            }
            const { authorizePluginGatewayHttpRequestOrReply } = await getHttpAuthUtilsModule();
            const { resolvePluginRouteRuntimeOperatorScopes } =
              await getPluginRouteRuntimeScopesModule();
            pluginAuthorization = await authorizePluginGatewayHttpRequestOrReply({
              req,
              res,
              ...routeAuth,
              requestPath: scopedRequestPath,
              resolveOperatorScopes: resolvePluginRouteRuntimeOperatorScopes,
            });
            return !pluginAuthorization;
          },
          () =>
            handlePluginRequest(req, res, pluginPathContext, {
              gatewayAuthSatisfied: pluginAuthorization !== null,
              gatewayRequestAuth: pluginAuthorization?.requestAuth,
              gatewayRequestOperatorScopes: pluginAuthorization?.operatorScopes,
              gatewayRequestClientIp: requestClientIp,
            }),
        );
      }

      addRequestStage(focusDocument, handleStandaloneControlUiRequest, false, "document");

      addRequestStage(
        scopedRequestPath.startsWith("/api/chat/media/outgoing/") ||
          (controlUiRouteBasePath.length > 0 &&
            scopedRequestPath.startsWith(`${controlUiRouteBasePath}/api/chat/media/outgoing/`)),
        async () =>
          (await getManagedMediaAttachmentsModule()).handleManagedOutgoingMediaHttpRequest(
            req,
            res,
            { ...routeAuth, basePath: controlUiRouteBasePath, clients },
          ),
        false,
        "outgoing-media",
      );
      for (const [routes, loadHandler] of CONTROL_UI_IMAGE_HTTP_ROUTES) {
        addRequestStage(
          controlUiEnabled &&
            routes.some(
              (route) =>
                parseControlUiResourcePath(route, scopedRequestPath, controlUiRouteBasePath)
                  .matched,
            ),
          async () =>
            (await loadHandler())(req, res, {
              ...controlUiRouteOptions,
              sessionRowProjectionOwner:
                opts.getGatewayRequestContext?.()?.sessionRowProjectionOwner,
            }),
          false,
          "resource",
        );
      }
      addRequestStage(
        scopedRequestPath === resolveAssistantMediaRoutePath(controlUiBasePath),
        async () =>
          (await getControlUiAssistantMediaHandler(req.url, controlUiBasePath))?.(req, res, {
            ...controlUiRouteOptions,
            agentId: resolveAssistantAgentId(configSnapshot),
            getGatewayRequestContext: opts.getGatewayRequestContext,
          }) ?? false,
        false,
        "assistant-media",
      );
      addRequestStage(
        controlUiEnabled,
        async () =>
          (await loadControlUi())?.handleControlUiAvatarRequest(req, res, controlUiRouteOptions) ??
          false,
        false,
        "resource",
      );
      addRequestStage(controlUiEnabled, handleControlUiRequest, false, "document");

      for (const stage of requestStages) {
        assertRemoteControlUiIngressCurrent(remoteIngress);
        if ((await stage()) || res.destroyed || res.writableEnded) {
          return undefined;
        }
      }

      assertRemoteControlUiIngressCurrent(remoteIngress);
      if (opts.isStartupPluginRuntimeReady?.() === false) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Retry-After", "1");
        respondPlainText(res, 503, "Plugin runtime is starting");
        return undefined;
      }
      if (opts.isChannelAutostartSuppressed?.() === true) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Retry-After", "1");
        respondPlainText(res, 503, "Channel autostart is suppressed by crash-loop safe mode");
        return undefined;
      }

      if (isUnclaimedA2aDescendantPath(pluginPathContext.canonicalPath)) {
        sendJsonNoStore(res, 404, { error: "Not found" });
        return undefined;
      }

      respondNotFound(res);
      return undefined;
    } catch (err) {
      if (
        finishGatewayHttpAuthorityError(res, err) ||
        finishGatewayHttpDatabaseAdmissionError(res, err)
      ) {
        return undefined;
      }
      console.error("[gateway-http] unhandled error in request handler:", err);
      finishFailedGatewayHttpResponse(res);
      return "failed";
    }
  }

  return Object.assign(handleServerRequest, {
    dispose() {
      configuredUi.publicSessionRoute.dispose();
      tunnelUi?.publicSessionRoute.dispose();
    },
  });
}
