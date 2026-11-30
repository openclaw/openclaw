import { randomUUID } from "node:crypto";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GatewayChatStreamProjection } from "../../packages/gateway-client/src/chat-stream-projection.js";
import { startGatewayClientWhenEventLoopReady } from "../../packages/gateway-client/src/readiness.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  ConnectErrorDetailCodes,
  readConnectErrorDetailCode,
} from "../../packages/gateway-protocol/src/connect-error-details.js";
import {
  type HelloOk,
  type ArtifactsDownloadResult,
  MIN_CLIENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type CommandEntry,
  type CommandsListParams,
  type CommandsListResult,
  type QuestionGetResult,
  type QuestionListResult,
  type QuestionResolveParams,
  type QuestionResolveResult,
  type SessionsListParams,
  type SessionsResolveParams,
  type SessionsResolveResult,
  type SessionsPatchResult,
  type SessionsPatchParams,
  type TaskSuggestionsAcceptResult,
  type TaskSuggestionsListResult,
} from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { isRetryableGatewayStartupUnavailableError } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { assertExplicitGatewayAuthModeWhenBothConfigured } from "../gateway/auth-mode-policy.js";
import { buildGatewayConnectionDetails } from "../gateway/call.js";
import {
  resolveGatewayClientBootstrap,
  resolveGatewayUrlOverride,
} from "../gateway/client-bootstrap.js";
import { GatewayClient } from "../gateway/client.js";
import {
  GATEWAY_PAIRING_APPROVAL_HINT,
  resolveGatewayDeviceAuthRoute,
  type GatewaySshRoute,
} from "../gateway/connection-details.js";
import { resolveExplicitGatewayAuth } from "../gateway/credentials.js";
import {
  gatewayEdgeAuthValueForTarget,
  normalizeEdgeAuthHeadersConfig,
  resolveEdgeAuthHeaders,
} from "../gateway/edge-auth.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readActiveGatewayLockPort } from "../infra/gateway-lock.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { createDeferredCore } from "../shared/deferred.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { VERSION } from "../version.js";
import {
  loadStoredOriginDeviceAuth,
  narrowTuiScopesToGrant,
  resolveTuiOperatorScopes,
} from "./gateway-chat-auth.js";
import { GatewayChatRequests, isLegacyParameterError } from "./gateway-chat-requests.js";
import type {
  ChatSendOptions,
  TuiAgentsList,
  TuiBackend,
  TuiEvent,
  TuiModelChoice,
  TuiModelCatalogScope,
  TuiApprovalDecision,
  TuiSessionList,
  TuiSessionDescription,
  TuiSessionCreateOptions,
  TuiSessionMutationResult,
  TuiChatSendResult,
  TuiImageRequest,
  TuiImageData,
  TuiRequestScope,
} from "./tui-backend.js";
import { isListedTuiSession } from "./tui-session-list-policy.js";
import type { TuiBoundGateway, TuiGatewayConnectionOptions } from "./tui-types.js";

type ResolvedGatewayConnection = {
  url: string;
  deviceAuthScope?: string;
  sshTunnel?: GatewaySshRoute;
  token?: string;
  password?: string;
  edgeAuthHeaders?: Readonly<Record<string, string>>;
  tlsFingerprint?: string;
  preauthHandshakeTimeoutMs?: number;
  scopes?: string[];
};

function throwGatewayAuthResolutionError(reason: string): never {
  throw new Error(
    [
      reason,
      "Fix: set OPENCLAW_GATEWAY_TOKEN/OPENCLAW_GATEWAY_PASSWORD, pass --token/--password,",
      "or resolve the configured secret provider for this credential.",
    ].join("\n"),
  );
}

type HandoffSessionResolveParams = Required<
  Pick<SessionsResolveParams, "key" | "agentId" | "includeGlobal" | "allowMissing">
>;

type GatewayModelCatalogEntry = {
  scope: TuiModelCatalogScope;
  models?: TuiModelChoice[];
  pending?: Promise<TuiModelChoice[]>;
};

function tuiGatewayModelCatalogKey(scope: TuiModelCatalogScope): string {
  return `${scope.agentId ?? ""}\0${scope.sessionKey ?? ""}`;
}

function effectiveCatalogScope(
  scope: TuiModelCatalogScope,
  capabilities: readonly string[] | undefined,
): TuiModelCatalogScope {
  return {
    ...(scope.agentId ? { agentId: scope.agentId } : {}),
    ...(capabilities?.includes(GATEWAY_SERVER_CAPS.SESSION_SCOPED_MODEL_CATALOG) === true &&
    scope.sessionKey
      ? { sessionKey: scope.sessionKey }
      : {}),
  };
}

export class GatewayChatClient implements TuiBackend {
  private client: GatewayClient;
  private readonly chatStream = new GatewayChatStreamProjection();
  private readonly requests: GatewayChatRequests;
  private ready = createDeferredCore();
  private pendingConnectError?: Error;
  private readonly modelCatalogs = new Map<string, GatewayModelCatalogEntry>();
  readonly connection: ResolvedGatewayConnection;
  hello?: HelloOk;

  onEvent?: (evt: TuiEvent) => void;
  onModelsChanged?: (scope: TuiModelCatalogScope) => void;
  onConnected?: () => void;
  onConnectError?: (error: Error) => void;
  onDisconnected?: (reason: string) => void;
  onGap?: (info: { expected: number; received: number }) => void;

  constructor(connection: ResolvedGatewayConnection) {
    this.connection = connection;

    this.client = new GatewayClient({
      url: connection.url,
      ...(connection.deviceAuthScope ? { deviceAuthScope: connection.deviceAuthScope } : {}),
      ...(connection.sshTunnel ? { sshTunnel: connection.sshTunnel } : {}),
      token: connection.token,
      password: connection.password,
      edgeAuthHeaders: connection.edgeAuthHeaders,
      tlsFingerprint: connection.tlsFingerprint,
      preauthHandshakeTimeoutMs: connection.preauthHandshakeTimeoutMs,
      clientName: GATEWAY_CLIENT_NAMES.TUI,
      clientDisplayName: "openclaw-tui",
      clientVersion: VERSION,
      mode: GATEWAY_CLIENT_MODES.UI,
      scopes: connection.scopes ?? resolveTuiOperatorScopes(),
      // A newly approved guest has no stored grant yet; the refusal reports it.
      ...(connection.token || connection.password
        ? {}
        : { fitScopesToApprovedGrant: narrowTuiScopesToGrant }),
      caps: [
        GATEWAY_CLIENT_CAPS.AGENT_KIND,
        GATEWAY_CLIENT_CAPS.PLUGIN_APPROVALS,
        GATEWAY_CLIENT_CAPS.TASK_SUGGESTIONS,
        GATEWAY_CLIENT_CAPS.TOOL_EVENTS,
        GATEWAY_CLIENT_CAPS.ULTRAFAST,
      ],
      instanceId: randomUUID(),
      minProtocol: MIN_CLIENT_PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      notifyOnStartupRetry: true,
      onHelloOk: (hello) => {
        this.pendingConnectError = undefined;
        this.hello = hello;
        this.ready.resolve();
        this.onConnected?.();
      },
      onEvent: (evt) => {
        this.refreshModelsForEvent(evt);
        const projected = this.chatStream.project({
          event: evt.event,
          payload: evt.payload,
          seq: evt.seq,
        });
        this.onEvent?.(projected.event);
      },
      onClose: (_code, reason) => {
        this.chatStream.clear();
        this.modelCatalogs.clear();
        // Reset so waitForReady() blocks again until the next successful reconnect.
        this.ready = createDeferredCore();
        if (this.pendingConnectError && this.onConnectError) {
          // Dedupe is per close-cycle: clearing here lets the next reconnect
          // attempt report its own failure cause. Holding the guard until a
          // successful hello froze the TUI on the first error forever (e.g. a
          // later pairing-required failure and its approval hint never showed).
          this.pendingConnectError = undefined;
          return;
        }
        this.onDisconnected?.(reason);
      },
      onConnectError: (error) => this.notifyConnectError(error),
      onGap: (info) => {
        this.onGap?.(info);
      },
    });
    this.requests = new GatewayChatRequests(this.client);
  }

  static async connect(opts: TuiGatewayConnectionOptions): Promise<GatewayChatClient> {
    return new GatewayChatClient(await resolveGatewayConnection(opts));
  }

  /** Connect to a target already selected and authenticated by a preceding Gateway probe. */
  static async connectBound(
    opts: TuiBoundGateway & { config: OpenClawConfig },
  ): Promise<GatewayChatClient> {
    return new GatewayChatClient(await resolveBoundGatewayConnection(opts));
  }

  start() {
    void startGatewayClientWhenEventLoopReady(this.client, {
      clientOptions: { preauthHandshakeTimeoutMs: this.connection.preauthHandshakeTimeoutMs },
    })
      .then((readiness) => {
        if (!readiness.ready && !readiness.aborted) {
          this.notifyUnclosedConnectError(new Error("gateway event loop readiness timeout"));
        }
      })
      .catch((err: unknown) => {
        this.notifyUnclosedConnectError(err instanceof Error ? err : new Error(String(err)));
      });
  }

  private notifyConnectError(error: Error) {
    if (this.pendingConnectError || isRetryableGatewayStartupUnavailableError(error)) {
      return;
    }
    if (
      this.connection.deviceAuthScope &&
      readConnectErrorDetailCode((error as Error & { details?: unknown }).details) ===
        ConnectErrorDetailCodes.PAIRING_REQUIRED &&
      !error.message.includes("Pairing request sent.")
    ) {
      error.message = `${error.message}\nPairing request sent. ${GATEWAY_PAIRING_APPROVAL_HINT}`;
    }
    materializeErrorStack(error);
    this.pendingConnectError = error;
    this.onConnectError?.(error);
  }

  private notifyUnclosedConnectError(error: Error) {
    const hasStructuredHandler = Boolean(this.onConnectError);
    this.notifyConnectError(error);
    if (!hasStructuredHandler) {
      this.onDisconnected?.(error.message);
    }
  }

  stop() {
    this.requests.stop();
    this.chatStream.clear();
    this.modelCatalogs.clear();
    // Keep TUI teardown ordered after the transport closes. Otherwise the
    // late close callback can re-arm UI timers after shutdown cleared them.
    return this.client.stopAndWait();
  }

  async subscribeSessionEvents() {
    return await this.client.request("sessions.subscribe", {});
  }

  async waitForReady() {
    await this.ready.promise;
  }

  cancelPendingRequests(scope: TuiRequestScope): void {
    this.requests.cancelPending(scope);
  }

  async sendChat(opts: ChatSendOptions): Promise<TuiChatSendResult> {
    const runId = opts.runId ?? randomUUID();
    const response = await this.requests.write(
      { sessionKey: opts.sessionKey, agentId: opts.agentId, runId },
      (request) =>
        request<{ runId?: unknown; status?: unknown }>("chat.send", {
          sessionKey: opts.sessionKey,
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
          message: opts.message,
          thinking: opts.thinking,
          deliver: opts.deliver,
          timeoutMs: opts.timeoutMs,
          idempotencyKey: runId,
        }),
    );
    const acceptedRunId = normalizeOptionalString(response?.runId) ?? runId;
    const status = normalizeOptionalString(response?.status);
    return status ? { runId: acceptedRunId, status } : { runId: acceptedRunId };
  }

  async abortChat(opts: { sessionKey: string; agentId?: string; runId?: string }) {
    return await this.requests.abortChat(opts);
  }

  async abortSession(opts: { sessionKey: string; agentId?: string }) {
    return await this.requests.abortSession(opts);
  }

  async loadHistory(opts: { sessionKey: string; agentId?: string; limit?: number }) {
    return await this.requests.loadHistory(opts);
  }

  async loadImage(opts: TuiImageRequest): Promise<TuiImageData> {
    const { loadGatewayImage } = await import("./gateway-image-loader.js");
    const signal = AbortSignal.any([opts.signal, this.requests.signal]);
    const credentials = [
      this.hello?.auth.deviceToken,
      ...(this.hello?.auth.method === "password"
        ? [this.connection.password, this.connection.token]
        : [this.connection.token, this.connection.password]),
    ].filter((value): value is string => Boolean(value));
    return await loadGatewayImage({
      request: { ...opts, signal },
      connection: this.connection,
      credentials: [...new Set(credentials)],
      readMediaBasePath: async (requestSignal) => {
        const snapshot = await this.client.request<Pick<ConfigFileSnapshot, "runtimeConfig">>(
          "config.get",
          {},
          { signal: requestSignal },
        );
        return snapshot.runtimeConfig.gateway?.controlUi?.basePath ?? "";
      },
      downloadArtifact: (artifactId, requestSignal) =>
        this.client.request<ArtifactsDownloadResult>(
          "artifacts.download",
          {
            sessionKey: opts.sessionKey,
            ...(opts.agentId ? { agentId: opts.agentId } : {}),
            artifactId,
          },
          { signal: requestSignal },
        ),
    });
  }

  async listSessions(opts?: SessionsListParams) {
    return await this.client.request<TuiSessionList>("sessions.list", opts ?? {});
  }

  async resolveSession(opts: HandoffSessionResolveParams): Promise<SessionsResolveResult> {
    return await this.client.request<SessionsResolveResult>("sessions.resolve", opts);
  }

  async describeSession(
    opts: Parameters<TuiBackend["describeSession"]>[0],
  ): Promise<TuiSessionDescription> {
    const agentId = opts.agentId ?? parseAgentSessionKey(opts.sessionKey)?.agentId;
    const signal = this.requests.signal;
    for (;;) {
      signal.throwIfAborted();
      const connection = this.ready;
      const hello = this.hello;
      const isCurrentConnection = () => connection === this.ready && hello === this.hello;
      try {
        const [description, listing] = await Promise.all([
          this.client.request<Pick<TuiSessionDescription, "session">>(
            "sessions.describe",
            { key: opts.sessionKey, ...(opts.agentId ? { agentId: opts.agentId } : {}) },
            { signal },
          ),
          this.client.request<TuiSessionList>("sessions.list", { agentId, limit: 1 }, { signal }),
        ]);
        signal.throwIfAborted();
        if (isCurrentConnection()) {
          const session = description.session;
          return {
            session: session && isListedTuiSession(session) ? session : null,
            defaults: listing.defaults,
          };
        }
      } catch (error) {
        if (signal.aborted || isCurrentConnection()) {
          throw error;
        }
      }
      await racePromiseWithAbortSignal(this.ready.promise, signal);
    }
  }

  async listAgents() {
    const result = await this.client.request<TuiAgentsList>("agents.list", {});
    if (!this.getKnownModels({ agentId: result.defaultId })) {
      void this.listModels({ agentId: result.defaultId }).catch(() => {});
    }
    return result;
  }

  async patchSession(opts: SessionsPatchParams): Promise<SessionsPatchResult> {
    return await this.client.request<SessionsPatchResult>("sessions.patch", opts);
  }

  async createSession(
    opts: TuiSessionCreateOptions,
    requestScope: TuiRequestScope = {
      sessionKey: opts.parentSessionKey ?? opts.key,
      agentId: opts.agentId,
    },
  ): Promise<TuiSessionMutationResult> {
    const params = {
      ...opts,
      emitCommandHooks: Boolean(opts.parentSessionKey),
    };
    return await this.requests.write(requestScope, async (request) => {
      try {
        return await request<TuiSessionMutationResult>("sessions.create", params);
      } catch (err) {
        if (
          opts.succeedsParent === undefined ||
          !isLegacyParameterError(err, "sessions.create", "succeedsparent")
        ) {
          throw err;
        }
        const { succeedsParent: _succeedsParent, ...legacyParams } = params;
        if (!opts.succeedsParent) {
          // Older Gateways cannot express a linked parallel child. Preserve the
          // parent's lifecycle by retrying as an unlinked child, never a rollover.
          const {
            parentSessionKey: _parentSessionKey,
            emitCommandHooks: _emitCommandHooks,
            ...parallelParams
          } = legacyParams;
          return await request<TuiSessionMutationResult>("sessions.create", parallelParams);
        }
        // Legacy rollover is equivalent to an explicit successor request.
        return await request<TuiSessionMutationResult>("sessions.create", legacyParams);
      }
    });
  }

  async resetSession(
    key: string,
    reason?: "new" | "reset",
    opts?: { agentId?: string },
  ): Promise<TuiSessionMutationResult> {
    return await this.client.request<TuiSessionMutationResult>("sessions.reset", {
      key,
      ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  async deleteSession(
    key: string,
    opts?: { agentId?: string; expectedSessionId?: string; deleteTranscript?: boolean },
  ): Promise<{ deleted: boolean; key: string }> {
    return await this.client.request("sessions.delete", {
      key,
      ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      ...(opts?.expectedSessionId ? { expectedSessionId: opts.expectedSessionId } : {}),
      deleteTranscript: opts?.deleteTranscript !== false,
    });
  }

  async getGatewayStatus() {
    return await this.client.request("status");
  }

  getKnownModels(opts: TuiModelCatalogScope = {}): TuiModelChoice[] | undefined {
    const scope = effectiveCatalogScope(opts, this.hello?.features.capabilities);
    return this.modelCatalogs.get(tuiGatewayModelCatalogKey(scope))?.models;
  }

  listModels(opts: TuiModelCatalogScope = {}): Promise<TuiModelChoice[]> {
    const scope = effectiveCatalogScope(opts, this.hello?.features.capabilities);
    const published =
      this.hello?.features.capabilities?.includes(GATEWAY_SERVER_CAPS.PUBLISHED_MODEL_CATALOG) ===
      true;
    const onChanged = this.onModelsChanged;
    const key = tuiGatewayModelCatalogKey(scope);
    let entry = this.modelCatalogs.get(key);
    if (!entry) {
      entry = { scope };
      this.modelCatalogs.set(key, entry);
    }
    if (entry.pending) {
      return entry.pending;
    }
    const owner = entry;
    const current = () => this.modelCatalogs.get(key) === owner && owner.pending === pending;
    const pending = this.client
      .request("models.list", {
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(scope.sessionKey ? { sessionKey: scope.sessionKey } : {}),
        ...(published ? { includeDetails: true } : {}),
      })
      .then((res) => {
        if (!current()) {
          return this.modelCatalogs.get(key)?.models ?? [];
        }
        const models: TuiModelChoice[] = Array.isArray(res?.models) ? res.models : [];
        // Released Gateways reject includeDetails and collapse unknown availability to false.
        owner.models = published
          ? models
          : models.map(({ available: _available, unavailableReason: _reason, ...model }) => model);
        onChanged?.(scope);
        return owner.models;
      })
      .catch((error: unknown) => {
        if (!current()) {
          return this.modelCatalogs.get(key)?.models ?? [];
        }
        throw error;
      })
      .finally(() => {
        if (current()) {
          owner.pending = undefined;
        }
      });
    owner.pending = pending;
    return pending;
  }

  private refreshModelsForEvent(event: TuiEvent) {
    const payload = asNullableRecord(event.payload);
    const clear =
      event.event === "chat.metadata.changed" && payload?.modelSelectionChanged === true;
    const refresh =
      event.event === "config.changed" ||
      (event.event === "chat.metadata.changed" && payload?.modelCatalogChanged !== false);
    const scope = event.event === "models.snapshot" ? asNullableRecord(payload?.scope) : null;
    if (!clear && !refresh && !scope) {
      return;
    }
    for (const entry of this.modelCatalogs.values()) {
      if (
        scope &&
        (scope.authProfileId ||
          scope.agentId !== entry.scope.agentId ||
          (scope.sessionKey && scope.sessionKey !== entry.scope.sessionKey))
      ) {
        continue;
      }
      // An invalidation must not wait behind, or be overwritten by, an older held request.
      entry.pending = undefined;
      if (clear) {
        entry.models = undefined;
        this.onModelsChanged?.(entry.scope);
      }
      void this.listModels(entry.scope).catch(() => {});
    }
  }

  async listCommands(opts?: CommandsListParams): Promise<CommandEntry[]> {
    const res = await this.client.request<CommandsListResult>("commands.list", opts ?? {});
    return Array.isArray(res?.commands) ? res.commands : [];
  }

  async listPluginApprovals() {
    return await this.client.request("plugin.approval.list", {});
  }

  async listQuestions(): Promise<QuestionListResult> {
    return await this.client.request("question.list", {});
  }

  async getQuestion(id: string): Promise<QuestionGetResult> {
    return await this.client.request("question.get", { id });
  }

  async resolveQuestion(params: QuestionResolveParams): Promise<QuestionResolveResult> {
    return await this.client.request("question.resolve", params);
  }

  async resolvePluginApproval(id: string, decision: TuiApprovalDecision) {
    return await this.client.request<{ ok?: boolean }>("plugin.approval.resolve", {
      id,
      decision,
    });
  }

  getTaskSuggestionActionCapabilities() {
    const auth = this.hello?.auth;
    const methods = this.hello?.features?.methods;
    const allows = (method: string, scope: "operator.admin" | "operator.write") =>
      Array.isArray(methods) &&
      methods.includes(method) &&
      Boolean(
        auth &&
        roleScopesAllow({
          role: auth.role,
          requestedScopes: [scope],
          allowedScopes: auth.scopes,
        }),
      );
    return {
      canAccept: allows("taskSuggestions.accept", "operator.admin"),
      canDismiss: allows("taskSuggestions.dismiss", "operator.write"),
    };
  }

  async listTaskSuggestions() {
    if (this.hello?.features?.methods?.includes("taskSuggestions.list") !== true) {
      return [];
    }
    const actions = this.getTaskSuggestionActionCapabilities();
    if (!actions.canAccept && !actions.canDismiss) {
      return [];
    }
    const result = await this.client.request<TaskSuggestionsListResult>("taskSuggestions.list", {});
    return result.suggestions;
  }

  async acceptTaskSuggestion(taskId: string) {
    return await this.client.request<TaskSuggestionsAcceptResult>("taskSuggestions.accept", {
      taskId,
      mode: "local",
    });
  }

  async dismissTaskSuggestion(taskId: string) {
    return await this.client.request<{ taskId: string; dismissed: boolean }>(
      "taskSuggestions.dismiss",
      { taskId },
    );
  }
}

function resolveTuiEdgeAuthHeaders(
  config: OpenClawConfig,
  targetUrl: string,
  env: NodeJS.ProcessEnv,
) {
  return resolveEdgeAuthHeaders({
    config,
    value: normalizeEdgeAuthHeadersConfig(gatewayEdgeAuthValueForTarget({ config, targetUrl })),
    targetUrl,
    env,
  });
}

/**
 * Preserve a pre-probed Gateway route across an in-process handoff. This path
 * deliberately ignores global config and Gateway env overrides, including
 * credentials, while still applying the normal remote URL safety policy.
 */
async function resolveBoundGatewayConnection(
  opts: TuiBoundGateway & { config: OpenClawConfig },
): Promise<ResolvedGatewayConnection> {
  const url = buildGatewayConnectionDetails({
    config: opts.config,
    url: opts.url,
    ignoreEnvUrlOverride: true,
  }).url;
  const explicitAuth = resolveExplicitGatewayAuth({ token: opts.token, password: opts.password });
  const edgeAuthHeaders = await resolveTuiEdgeAuthHeaders(opts.config, url, process.env);
  const { deviceAuthScope, sshTunnel } = resolveGatewayDeviceAuthRoute({
    config: opts.config,
    url,
    remote: true,
    configuredRemote: opts.configuredRemote,
    tlsFingerprint: opts.tlsFingerprint,
  });
  return {
    url,
    deviceAuthScope,
    ...(sshTunnel ? { sshTunnel } : {}),
    token: explicitAuth.token,
    password: explicitAuth.password,
    ...(edgeAuthHeaders ? { edgeAuthHeaders } : {}),
    ...(opts.tlsFingerprint ? { tlsFingerprint: opts.tlsFingerprint } : {}),
  };
}

async function resolveGatewayConnection(
  opts: TuiGatewayConnectionOptions,
): Promise<ResolvedGatewayConnection> {
  const config = await captureRuntimeConfigAsyncReader()();
  const env = process.env;
  const gatewayAuthMode = config.gateway?.auth?.mode;
  const isRemoteMode = config.gateway?.mode === "remote";

  const urlOverride = resolveGatewayUrlOverride({ gatewayUrl: opts.url, env });
  const explicitAuth = resolveExplicitGatewayAuth({ token: opts.token, password: opts.password });
  const hasExplicitGatewayTarget = Boolean(
    urlOverride.url || env.OPENCLAW_GATEWAY_PORT?.trim() || isRemoteMode,
  );
  const resumeMayMatchLocalTarget =
    opts.allowConfiguredAuthForExactTarget === true &&
    urlOverride.source === "cli" &&
    !isRemoteMode &&
    !env.OPENCLAW_GATEWAY_PORT?.trim();
  const activeLocalGatewayPort =
    !hasExplicitGatewayTarget || resumeMayMatchLocalTarget
      ? await readActiveGatewayLockPort()
      : undefined;
  if (
    !urlOverride.source &&
    gatewayAuthMode !== "none" &&
    gatewayAuthMode !== "trusted-proxy" &&
    !isRemoteMode
  ) {
    try {
      assertExplicitGatewayAuthModeWhenBothConfigured(config);
    } catch (err) {
      throwGatewayAuthResolutionError(formatErrorMessage(err));
    }
  }
  const bootstrap = await resolveGatewayClientBootstrap({
    config,
    gatewayUrl: urlOverride.source === "cli" ? urlOverride.url : undefined,
    explicitAuth,
    env,
    authPolicy: "interactive",
    allowConfiguredAuthForExactTarget: opts.allowConfiguredAuthForExactTarget,
    suppressEnvAuthFallback: opts.suppressEnvAuthFallback,
    ...(activeLocalGatewayPort ? { localPortOverride: activeLocalGatewayPort } : {}),
    explicitTlsFingerprint: opts.tlsFingerprint,
    allowStoredOriginAuth: async (scope) =>
      Boolean((await loadStoredOriginDeviceAuth(scope))?.token),
    overrideAuthErrorHint:
      "Fix: pass --token or --password once to request pairing, approve it in that gateway's Control UI (Settings -> Devices), then retry with the same credential so OpenClaw can store the device token.",
    buildConnectionDetails: buildGatewayConnectionDetails,
  });
  const edgeAuthHeaders = await resolveTuiEdgeAuthHeaders(config, bootstrap.url, env);
  const storedOriginAuth = bootstrap.deviceAuthScope
    ? await loadStoredOriginDeviceAuth(bootstrap.deviceAuthScope)
    : null;
  const canConnectWithoutSharedAuth = Boolean(edgeAuthHeaders || storedOriginAuth?.token);
  const missingSharedAuth =
    bootstrap.authFailureReason === "Missing gateway auth credentials." ||
    bootstrap.authFailureReason === "Missing gateway auth token." ||
    bootstrap.authFailureReason === "Missing gateway auth password.";
  if (bootstrap.authFailureReason && (!missingSharedAuth || !canConnectWithoutSharedAuth)) {
    // A local Gateway pairs this CLI at startup; without one, a token hint misdirects.
    if (missingSharedAuth && !hasExplicitGatewayTarget && activeLocalGatewayPort === undefined) {
      throw new Error(
        [
          "No Gateway is running on this machine.",
          "Fix: run `openclaw chat` to chat here without a Gateway, or start one with `openclaw gateway`.",
          "To use a Gateway on another machine, run `openclaw tui <Gateway URL>` once with that Gateway's token or password, then approve the pairing request in its Control UI.",
        ].join("\n"),
      );
    }
    throwGatewayAuthResolutionError(bootstrap.authFailureReason);
  }
  return {
    url: bootstrap.url,
    deviceAuthScope: bootstrap.deviceAuthScope,
    ...(bootstrap.sshTunnel ? { sshTunnel: bootstrap.sshTunnel } : {}),
    token: bootstrap.auth.token,
    password: bootstrap.auth.password,
    ...(edgeAuthHeaders ? { edgeAuthHeaders } : {}),
    ...(bootstrap.tlsFingerprint ? { tlsFingerprint: bootstrap.tlsFingerprint } : {}),
    // A shared token or password keeps the default request.
    scopes: resolveTuiOperatorScopes(
      bootstrap.auth.token || bootstrap.auth.password ? undefined : storedOriginAuth?.scopes,
    ),
  };
}
