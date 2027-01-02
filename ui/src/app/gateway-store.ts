import {
  ConnectErrorDetailCodes,
  gatewayCredentialScope,
  isRetryableGatewayStartupUnavailableError,
  readControlUiBuildMismatchId,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { registerListener } from "../../../src/shared/listeners.js";
import { roleScopesAllow } from "../../../src/shared/operator-scope-compat.js";
import type { EventLogEntry } from "../api/event-log.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import {
  GatewayBrowserClient,
  resolveGatewayErrorDetailCode,
  type GatewayEventListener,
  type GatewayBrowserClientOptions,
  type GatewayHelloOk,
} from "../api/gateway.ts";
import { CONTROL_UI_BUILD_INFO, controlUiBuildDiffersFrom } from "../build-info.ts";
import { configuredUiDevGateway, isConfiguredUiDevGateway } from "../dev-gateway.ts";
import { t } from "../i18n/index.ts";
import { readConnectionAuthReason } from "../lib/connection-error.ts";
import { formatUiError, formatUiExternalText } from "../lib/format-error.ts";
import { createGatewayRetryOwner } from "../lib/gateway-retry.ts";
import { resolveSessionKey } from "../lib/sessions/navigation.ts";
import { readSessionDefaults } from "../lib/sessions/session-key.ts";
import { forgetSessionPlacementRecoveries } from "../lib/sessions/session-placement-recovery-storage-scope.ts";
import { generateUUID } from "../lib/uuid.ts";
import {
  pendingReconnectReply,
  type ConnectionBootstrapCoordinator,
} from "./connection-bootstrap.ts";
import type { EarlyApplicationGateway } from "./early-gateway.ts";
import { createGatewayCanvasSurfaceLease } from "./gateway-canvas-surface.ts";
import {
  createGatewayControlUiReloadOptions,
  isSameOriginGateway,
} from "./gateway-control-ui-reload.ts";
import { createGatewayMessageBodyInterest } from "./gateway-message-bodies.ts";
import {
  createGatewayEventLog,
  createGatewayMetadataObserver,
  createGatewayEventObserver,
  notifyGatewayObservers,
} from "./gateway-observers.ts";
import { readSuspensionPhase } from "./gateway-readiness.ts";
import { createAvailabilityIndicators } from "./gateway-store.availability.ts";
import { updateGatewayAvatarContext } from "./gateway-store.avatar-context.ts";
import {
  CLEARED_CONNECT_FAILURE,
  readConnectFailureDetails,
} from "./gateway-store.connect-failure.ts";
import { createGatewayCredentials } from "./gateway-store.credentials.ts";
import { createGatewayDeferredIntents } from "./gateway-store.deferred-intents.ts";
import { createDeviceCredentialMethods } from "./gateway-store.device-credential.ts";
import { createGatewayPresenceObserver } from "./gateway-store.presence.ts";
import { createGatewaySelfProfile } from "./gateway-store.self-profile.ts";
import type {
  ApplicationGateway,
  ApplicationGatewayConnectOptions,
  ApplicationGatewayConnection,
  ApplicationGatewayOptions,
  ApplicationGatewaySnapshot,
} from "./gateway.ts";
import { readHelloPluginCapabilities } from "./plugin-capabilities.ts";
import {
  deriveDefaultGatewayUrl,
  loadGatewaySessionSelection,
  loadSettings,
  patchSettings,
  persistSessionToken,
  resolveGatewayCredentialsForUrlEdit,
} from "./settings.ts";
import { scheduleStaleChunkReload } from "./stale-chunk-reload.ts";
import { readPresenceEntries, resolveSelfPresenceUser } from "./user-profile.ts";

export function createApplicationGateway(
  initialSettings: ReturnType<typeof loadSettings>,
  initialPassword = "",
  initialBootstrapToken = "",
  options: ApplicationGatewayOptions & {
    earlyGateway?: EarlyApplicationGateway;
    connectionBootstrap?: ConnectionBootstrapCoordinator;
    chatTimeouts?: GatewayBrowserClientOptions["chatTimeouts"];
  } = {},
): ApplicationGateway {
  let settings = initialSettings;
  let persistConnectionSettings = options.persistDefaultConnectionSettings !== false;
  let connection: ApplicationGatewayConnection = {
    gatewayUrl: settings.gatewayUrl,
    token: settings.token,
    bootstrapToken: initialBootstrapToken,
    ...(options.bootstrapProfile ? { bootstrapProfile: options.bootstrapProfile } : {}),
    password: initialPassword,
  };
  let connectionRevision = 0;
  const early = options.earlyGateway;
  const credentials =
    early?.credentials ?? createGatewayCredentials(options.ownsWarmBoot !== false);
  let snapshot: ApplicationGatewaySnapshot = {
    client: null,
    phase: "stopped",
    offlineStable: false,
    deferredIntentCount: 0,
    nativeAdmission: options.deferConnectionStart ? "pending" : undefined,
    hello: null,
    pluginCapabilities: null,
    canvasPluginSurfaceUrl: null,
    assistantAgentId: null,
    sessionKey: settings.sessionKey,
    ...CLEARED_CONNECT_FAILURE,
    selfUser: undefined,
  };
  let client: GatewayBrowserClient | null = null;
  const updateAvatarContext = (hello?: GatewayHelloOk) =>
    updateGatewayAvatarContext(client, connection, options.resourceBasePath, hello);
  const selfProfileRetry = createGatewayRetryOwner();
  const selfProfile = createGatewaySelfProfile({
    getSnapshot: () => snapshot,
    getConnection: () => connection,
    publish: (selfUser) => setSnapshot({ selfUser, selfProfileFailed: false }),
    resourceBasePath: options.resourceBasePath,
  });
  const canvasSurface = createGatewayCanvasSurfaceLease(
    () => client,
    (canvasPluginSurfaceUrl) => setSnapshot({ canvasPluginSurfaceUrl }),
  );
  let everConnected = false;
  let replacingSocket = false;
  let stopped = true;
  const isCurrentClient = (expected: GatewayBrowserClient | null) =>
    !stopped && client === expected;
  const isCurrentHello = (
    expectedClient: GatewayBrowserClient | null,
    hello: GatewayHelloOk | null,
  ) =>
    isCurrentClient(expectedClient) && snapshot.hello === hello && snapshot.phase === "connected";
  const availability = createAvailabilityIndicators({
    isStopped: () => stopped,
    getSnapshot: () => snapshot,
    applySnapshot: (patch) => setSnapshot(patch),
  });
  const { clearOfflineIndicatorTimer, setUnavailableDeadline, scheduleOfflineIndicator } =
    availability;
  const listeners = new Set<(next: ApplicationGatewaySnapshot) => void>();
  const eventListeners = new Set<GatewayEventListener>();
  const eventLogListeners = new Set<(events: readonly EventLogEntry[]) => void>();
  const eventLog = createGatewayEventLog();
  const messageBodies = createGatewayMessageBodyInterest(
    () => snapshot,
    (lastError) => setSnapshot({ lastError }),
  );
  const metadataObserver = createGatewayMetadataObserver((current) => current === snapshot);
  const presenceObserver = createGatewayPresenceObserver({
    pendingReply: () => (client ? pendingReconnectReply(client) : undefined),
    requestSnapshot: () => client!.request("system-presence", { snapshot: true }),
    publish: (event) => {
      const eventClient = client;
      recordGatewayEvent(event);
      notifyGatewayObservers(eventListeners, event, "event listener", () =>
        isCurrentClient(eventClient),
      );
    },
    onError: (error) => setSnapshot({ lastError: formatUiError(error) }),
  });
  const publishEventLogRetirement = (events: readonly EventLogEntry[]) =>
    notifyGatewayObservers(
      eventLogListeners,
      events,
      "event",
      (current) => current === eventLog.entries,
    );
  const setSnapshot = (patch: Partial<ApplicationGatewaySnapshot>) => {
    const previous = snapshot;
    snapshot = { ...previous, ...patch };
    messageBodies.synchronize();
    presenceObserver.synchronize(snapshot.phase === "connected" ? snapshot.hello : null);
    if (snapshot.phase !== "connecting" && snapshot.phase !== "reconnecting") {
      snapshot.reconnectAt = undefined;
    }
    if (
      previous.client !== snapshot.client ||
      previous.hello !== snapshot.hello ||
      snapshot.phase !== "connected"
    ) {
      selfProfile.invalidate();
      selfProfileRetry.reset();
    }
    if (snapshot.phase === "connected") {
      clearOfflineIndicatorTimer();
      snapshot.offlineStable = false;
    } else {
      snapshot.suspensionPhase = availability.hasSuspensionDeadline()
        ? snapshot.suspensionPhase
        : undefined;
      snapshot.usagePublications = undefined;
      scheduleOfflineIndicator();
    }
    if (metadataObserver.synchronize(previous, snapshot)) {
      notifyGatewayObservers(listeners, snapshot, "snapshot", (current) => current === snapshot);
    }
  };
  const setConnectionSnapshot = (patch: Partial<ApplicationGatewaySnapshot>) =>
    setSnapshot({
      hello: null,
      pluginCapabilities: null,
      canvasPluginSurfaceUrl: null,
      selfUser: undefined,
      selfProfileFailed: false,
      accessLost: false,
      ...CLEARED_CONNECT_FAILURE,
      ...patch,
    });
  const deferredIntents = createGatewayDeferredIntents({
    snapshot: () => snapshot,
    connectionRevision: () => connectionRevision,
    isStopped: () => stopped,
    publish: setSnapshot,
  });
  const refreshSelfProfile = () => {
    const requestClient = client;
    const hello = snapshot.hello;
    void selfProfile.load().then(
      () => {
        if (isCurrentHello(requestClient, hello)) {
          selfProfileRetry.reset();
        }
      },
      (error: unknown) => {
        if (!isCurrentHello(requestClient, hello)) {
          return;
        }
        if (
          snapshot.selfUser === undefined &&
          error instanceof GatewayRequestError &&
          error.code === "UNAVAILABLE" &&
          error.retryable
        ) {
          selfProfileRetry.schedule(() => {
            if (isCurrentHello(requestClient, hello) && snapshot.selfUser === undefined) {
              refreshSelfProfile();
            }
          }, error.retryAfterMs);
        } else {
          setSnapshot({ lastError: formatUiError(error), selfProfileFailed: true });
        }
      },
    );
  };
  const updateSettings = (patch: Partial<typeof settings>, selectGateway = false) => {
    if (!persistConnectionSettings && !selectGateway) {
      settings = { ...settings, ...patch };
      return;
    }
    persistConnectionSettings = true;
    settings = patchSettings(patch, { selectGateway });
  };
  const reloadSelfProfile = () => {
    selfProfile.invalidate();
    if (snapshot.selfUser?.ownerChannelSenders) {
      setSnapshot({ selfUser: { ...snapshot.selfUser, ownerChannelSenders: undefined } });
    }
    refreshSelfProfile();
  };
  const recordGatewayEvent = (event: Parameters<GatewayEventListener>[0]) => {
    const eventClient = client;
    if (
      (event.event === "plugins.changed" || event.event === "plugins.controlUi.changed") &&
      eventClient
    ) {
      const eventHello = snapshot.hello;
      const readCurrent = () => (isCurrentHello(eventClient, eventHello) ? snapshot : null);
      void import("./plugin-capabilities.runtime.ts")
        .then(({ refreshPluginCapabilities }) =>
          refreshPluginCapabilities(
            event,
            eventClient,
            readCurrent,
            setSnapshot,
            (url) => canvasSurface.start(eventClient, canvasSurface.generation, url),
            reloadSelfProfile,
          ),
        )
        .catch((error: unknown) => {
          if (readCurrent()) {
            setSnapshot({ lastError: formatUiError(error) });
          }
        });
    } else if (event.event === "chat.metadata.changed") {
      const publication = asOptionalRecord(event.payload);
      const agentId = publication?.agentId;
      const usageUpdatedAt = publication?.usageUpdatedAt;
      if (
        typeof agentId === "string" &&
        typeof usageUpdatedAt === "number" &&
        usageUpdatedAt > (snapshot.usagePublications?.[agentId]?.usageUpdatedAt ?? 0)
      ) {
        setSnapshot({
          usagePublications: {
            ...snapshot.usagePublications,
            [agentId]: {
              usageUpdatedAt,
              committedAt:
                publication?.usageRefreshFailed === true
                  ? (snapshot.usagePublications?.[agentId]?.committedAt ?? 0)
                  : usageUpdatedAt,
              usageRefreshFailed: publication?.usageRefreshFailed === true || undefined,
            },
          },
        });
      }
    } else if (event.event === "gateway.suspension") {
      const suspensionPhase = readSuspensionPhase(event.payload);
      if (suspensionPhase) {
        setSnapshot({ suspensionPhase });
      }
    } else if (event.event === "shutdown") {
      const expected = asOptionalRecord(event.payload)?.restartExpectedMs;
      if (typeof expected === "number") {
        setUnavailableDeadline("restartPending", expected);
        setSnapshot({ restartPending: true });
      }
    } else if (event.event === "presence") {
      selfProfile.applyPresence(event.payload);
    } else if (
      (event.event === "sessions.changed" &&
        asOptionalRecord(event.payload)?.reason === "profile-identity") ||
      (event.event === "config.changed" && snapshot.selfUser?.id === GATEWAY_OWNER_PROFILE_ID)
    ) {
      reloadSelfProfile();
    }
    if (!isCurrentClient(eventClient) || eventLogListeners.size === 0) {
      return;
    }
    const entries = eventLog.record(event);
    const ownsEventLog = (current: readonly EventLogEntry[]) =>
      current === eventLog.entries && isCurrentClient(eventClient);
    notifyGatewayObservers(eventLogListeners, entries, "event", ownsEventLog);
  };

  const accessWithdrawn = (previous: GatewayHelloOk["auth"], next: GatewayHelloOk["auth"]) =>
    previous.recoveryScope !== next.recoveryScope ||
    previous.role !== next.role ||
    previous.sessionCap !== next.sessionCap ||
    !roleScopesAllow({
      role: previous.role,
      requestedScopes: previous.scopes ?? [],
      allowedScopes: next.scopes ?? [],
    });

  const connect = (
    overrides: ApplicationGatewayConnectOptions = {},
    accessWithdrawnClient = false,
  ) => {
    if (snapshot.nativeAdmission) {
      return;
    }
    const nextGatewayUrl = overrides.gatewayUrl ?? connection.gatewayUrl;
    if (configuredUiDevGateway() && !isConfiguredUiDevGateway(nextGatewayUrl)) {
      gateway.stop();
      setSnapshot({
        phase: "offline",
        lastError:
          "This development server targets a different Gateway. Restart ui:dev with OPENCLAW_UI_DEV_GATEWAY_URL set to that Gateway, or reconnect to the configured Gateway.",
      });
      return;
    }
    setUnavailableDeadline("suspensionPhase");
    stopped = false;
    const { sessionKey: requestedSessionKey, ...connectionOverrides } = overrides;
    const logicalGatewayChanged =
      gatewayCredentialScope(nextGatewayUrl) !== gatewayCredentialScope(connection.gatewayUrl);
    const scopedCredentials = resolveGatewayCredentialsForUrlEdit(
      connection.gatewayUrl,
      nextGatewayUrl,
      connection,
    );
    const nextConnection = {
      ...connection,
      ...connectionOverrides,
      ...(logicalGatewayChanged && connectionOverrides.token === undefined
        ? { token: scopedCredentials.token }
        : {}),
      ...(logicalGatewayChanged && connectionOverrides.password === undefined
        ? { password: scopedCredentials.password }
        : {}),
      ...(logicalGatewayChanged && connectionOverrides.bootstrapToken === undefined
        ? { bootstrapToken: "", bootstrapProfile: undefined }
        : {}),
      ...(connectionOverrides.bootstrapToken !== undefined &&
      connectionOverrides.bootstrapProfile === undefined
        ? { bootstrapProfile: undefined }
        : {}),
    };
    const transport: GatewayBrowserClientOptions = {
      url: nextGatewayUrl,
      clientName: options.clientOptions?.clientName ?? "openclaw-control-ui",
      nativeConnectAuth:
        options.clientOptions?.nativeConnectAuth ?? options.nativeAuthForGateway?.(nextGatewayUrl),
    };
    const credentialsChanged =
      (client !== null && !client.matchesTransport(transport)) ||
      (["gatewayUrl", "token", "password", "bootstrapToken", "bootstrapProfile"] as const).some(
        (key) => nextConnection[key] !== connection[key],
      );
    const retiredEventLog = credentialsChanged ? eventLog.resetConnection() : null;
    if (credentialsChanged) {
      connectionRevision += 1;
      credentials.retire(true);
      deferredIntents.discard();
      if (stopped) {
        return;
      }
    }
    if (
      client &&
      everConnected &&
      !accessWithdrawnClient &&
      !credentialsChanged &&
      requestedSessionKey === undefined &&
      (snapshot.phase === "connected" || snapshot.phase === "reconnecting")
    ) {
      replacingSocket = true;
      client.reconnectNow("connection replaced");
      replacingSocket = false;
      return;
    }
    const gatewayUrlChanged =
      connectionOverrides.gatewayUrl !== undefined &&
      connectionOverrides.gatewayUrl !== connection.gatewayUrl;
    const targetSelection = gatewayUrlChanged
      ? loadGatewaySessionSelection(nextConnection.gatewayUrl)
      : null;
    const hasRequestedSessionKey = requestedSessionKey !== undefined;
    const nextSessionKey = hasRequestedSessionKey
      ? requestedSessionKey.trim()
      : (targetSelection?.sessionKey ?? snapshot.sessionKey);
    if (gatewayUrlChanged) {
      everConnected = false;
    }
    connection = nextConnection;
    updateSettings(
      {
        gatewayUrl: nextConnection.gatewayUrl,
        token: nextConnection.token,
        ...(hasRequestedSessionKey
          ? {
              sessionKey: nextSessionKey,
              lastActiveSessionKey: nextSessionKey,
            }
          : (targetSelection ?? {})),
        ...(targetSelection ? { selectedAgentId: targetSelection.selectedAgentId } : {}),
      },
      persistConnectionSettings || gatewayUrlChanged,
    );
    canvasSurface.stop();

    const scheduleReload = (buildId: string, refusal?: "required-update" | "refused-handshake") => {
      void scheduleStaleChunkReload({
        buildId,
        reloadOnce: refusal !== undefined,
        reason: refusal ?? "required-update",
        ...createGatewayControlUiReloadOptions(
          gateway,
          () => isCurrentClient(nextClient) && isSameOriginGateway(nextConnection.gatewayUrl),
        ),
      });
    };
    let presenceRequested = false;
    let acceptedAuth: GatewayHelloOk["auth"] | undefined;
    const waitingForReply = (): boolean =>
      client === nextClient &&
      snapshot.phase === "reconnecting" &&
      options.connectionBootstrap?.waitingForReply(nextClient) === true;
    const clientOptions: GatewayBrowserClientOptions = {
      ...credentials.prepare(nextConnection, credentialsChanged, client),
      get chatTimeouts() {
        return options.chatTimeouts;
      },
      clientName: transport.clientName,
      nativeConnectAuth: transport.nativeConnectAuth,
      clientVersion: CONTROL_UI_BUILD_INFO.version ?? "dev",
      clientBuildId: CONTROL_UI_BUILD_INFO.buildId,
      platform: options.clientOptions?.platform,
      deviceFamily: options.clientOptions?.deviceFamily,
      mode: options.clientOptions?.mode ?? "webchat",
      instanceId:
        options.clientOptions?.instanceId ?? early?.transport.client.instanceId ?? generateUUID(),
      scopes: options.clientOptions?.scopes,
      get includeSessionMessageBodies() {
        return messageBodies.connectPreference;
      },
      get knownModelCatalogRevision() {
        return client === nextClient && nextClient
          ? metadataObserver.knownRevision(nextClient)
          : undefined;
      },
      get foregroundReconnect() {
        presenceRequested = waitingForReply();
        return presenceRequested;
      },
      get modelCatalog() {
        return client === nextClient
          ? metadataObserver.captureTarget(
              waitingForReply()
                ? undefined
                : options.getModelCatalogTarget?.(nextConnection.gatewayUrl),
              performance.now(),
            )
          : undefined;
      },
      onHello: (hello, earlyCatalog) => {
        if (client !== nextClient) {
          return;
        }
        const retiredAuthLog = eventLog.bindRecoveryScope(hello.auth?.recoveryScope);
        if (retiredAuthLog) {
          publishEventLogRetirement(retiredAuthLog);
          if (!isCurrentClient(nextClient)) {
            return;
          }
        }
        if (acceptedAuth && accessWithdrawn(acceptedAuth, hello.auth)) {
          connect({}, true);
          return;
        }
        acceptedAuth = hello.auth;
        if (earlyCatalog) {
          metadataObserver.captureTarget(
            earlyCatalog,
            early?.credentials && early.transport.client === nextClient
              ? early.transport.catalogStartedAt
              : undefined,
          );
        }
        credentials.acceptHello(hello.auth, nextConnection.token);
        persistSessionToken(
          nextConnection.gatewayUrl,
          asOptionalRecord(hello.snapshot)?.authMode === "token" ? nextConnection.token : "",
        );
        setUnavailableDeadline("suspensionPhase");
        const exactBuildIdentityAvailable = Boolean(hello.server?.buildId?.trim());
        const controlUiBuildFresh = !(
          isSameOriginGateway(nextConnection.gatewayUrl) &&
          (exactBuildIdentityAvailable || everConnected) &&
          controlUiBuildDiffersFrom(hello.server ?? {})
        );
        connection = credentials.connectionAfterHello(connection, controlUiBuildFresh);
        if (!controlUiBuildFresh) {
          setConnectionSnapshot({
            client: nextClient,
            phase: "reconnecting",
            hello,
          });
          const targetBuildId = hello.server?.buildId?.trim() || hello.server?.version?.trim();
          if (targetBuildId) {
            scheduleReload(targetBuildId);
          }
          return;
        }
        updateAvatarContext(hello);
        if (persistConnectionSettings) {
          settings = loadSettings();
        }
        const sessionDefaults = readSessionDefaults({ hello });
        const sessionKey = resolveSessionKey(snapshot.sessionKey, hello);
        const lastActiveSessionKey = resolveSessionKey(settings.lastActiveSessionKey, hello);
        if (
          sessionKey !== settings.sessionKey ||
          lastActiveSessionKey !== settings.lastActiveSessionKey
        ) {
          updateSettings({ sessionKey, lastActiveSessionKey });
        }
        everConnected = true;
        const canvasPluginSurfaceUrl = hello.pluginSurfaceUrls?.canvas?.trim() || null;
        const canvasLeaseGeneration = canvasSurface.begin(nextClient, hello.auth);
        setUnavailableDeadline("restartPending");
        if (snapshot.phase === "reconnecting") {
          options.connectionBootstrap?.prioritizeReconnect(nextClient);
        }
        if (presenceRequested && hello.features?.capabilities?.includes("presence-on-demand")) {
          presenceObserver.synchronize(hello);
          presenceObserver.deferUntil();
        }
        setConnectionSnapshot({
          client: nextClient,
          phase: "connected",
          restartPending: false,
          suspensionPhase: readSuspensionPhase(asOptionalRecord(hello.snapshot)?.suspension),
          hello,
          pluginCapabilities: readHelloPluginCapabilities(hello),
          canvasPluginSurfaceUrl,
          assistantAgentId: sessionDefaults?.defaultAgentId?.trim() || null,
          sessionKey,
          selfUser:
            resolveSelfPresenceUser(
              readPresenceEntries(hello.snapshot) ?? [],
              nextClient.instanceId,
            ) ?? undefined,
        });
        void deferredIntents.flush();
        if (
          isCurrentClient(nextClient) &&
          (!snapshot.selfUser || snapshot.selfUser.id === GATEWAY_OWNER_PROFILE_ID)
        ) {
          refreshSelfProfile();
        }
        canvasSurface.start(nextClient, canvasLeaseGeneration, canvasPluginSurfaceUrl ?? undefined);
      },
      onRecoveryScopeChange: () => {
        if (client !== nextClient || snapshot.phase !== "connected") {
          return;
        }
        updateAvatarContext(nextClient.hello ?? undefined);
        credentials.acceptRecoveryScope(nextConnection.gatewayUrl, nextClient.recoveryScope);
        void deferredIntents.flush();
        setSnapshot({});
      },
      onConnecting: () => client === nextClient && setSnapshot({ reconnectAt: undefined }),
      onReconnectScheduled: (delayMs) =>
        client === nextClient && setSnapshot({ reconnectAt: Date.now() + delayMs }),
      onClose: ({ code, reason, error, willRetry, busy }) => {
        if (client !== nextClient) {
          return;
        }
        canvasSurface.stop();
        if (readConnectionAuthReason(error?.details) || error?.code === "PAIRING_REQUIRED") {
          nextClient.retireOfflineRecoveryScope?.();
          updateAvatarContext();
          everConnected = false;
          credentials.retire(false);
        }
        const lastErrorCode = resolveGatewayErrorDetailCode(error) ?? error?.code ?? null;
        if (error?.code === "PAIRING_REQUIRED" || lastErrorCode?.startsWith("AUTH_")) {
          credentials.releaseOutbox();
        }
        const mismatchId = readControlUiBuildMismatchId(error?.details);
        const buildMismatch = mismatchId !== null && error?.code !== "INVALID_REQUEST";
        if (mismatchId || lastErrorCode === ConnectErrorDetailCodes.PROTOCOL_MISMATCH) {
          const serverBuildId = normalizeNullableString(
            asOptionalRecord(error?.details)?.gatewayBuildId,
          );
          scheduleReload(
            mismatchId ?? serverBuildId ?? CONTROL_UI_BUILD_INFO.buildId,
            buildMismatch ? "required-update" : "refused-handshake",
          );
        }
        const startupPending =
          !buildMismatch &&
          !everConnected &&
          willRetry &&
          isRetryableGatewayStartupUnavailableError(error);
        if (startupPending && snapshot.phase === "starting") {
          return;
        }
        if (lastErrorCode === ConnectErrorDetailCodes.AUTH_BOOTSTRAP_TOKEN_INVALID) {
          connection = { ...connection, bootstrapToken: "", bootstrapProfile: undefined };
        }
        const { restartPending, suspensionPhase, transient } = availability.observeClose(error);
        const retainPresentation = transient && !nextClient.offlineRecoveryRetired;
        metadataObserver.close(retainPresentation && willRetry);
        if (!retainPresentation) {
          deferredIntents.discard();
          if (!isCurrentClient(nextClient)) {
            return;
          }
        }
        const closeReason = formatUiExternalText(reason);
        setConnectionSnapshot({
          client: nextClient,
          offlineStable: snapshot.offlineStable || !replacingSocket,
          accessLost:
            !retainPresentation ||
            code === 4001 ||
            reason === "event sequence gap" ||
            (code === 1008 && snapshot.phase === "connected" && reason !== "slow consumer"),
          hello: retainPresentation ? snapshot.hello : null,
          pluginCapabilities: retainPresentation ? snapshot.pluginCapabilities : null,
          phase: buildMismatch
            ? "reload-required"
            : startupPending
              ? "starting"
              : everConnected
                ? willRetry
                  ? "reconnecting"
                  : "offline"
                : willRetry
                  ? "connecting"
                  : "stopped",
          selfUser:
            everConnected && retainPresentation && snapshot.selfUser === null ? null : undefined,
          restartPending: restartPending || snapshot.restartPending === true,
          suspensionPhase,
          lastError: startupPending
            ? null
            : error?.message
              ? formatUiError(error.message)
              : closeReason
                ? `${t("connection.interrupted", { code: String(code) })} ${closeReason}`
                : t(willRetry ? "connection.interruptedRetrying" : "connection.interrupted", {
                    code: String(code),
                  }),
          lastErrorCode: startupPending ? null : busy ? "GATEWAY_BUSY" : lastErrorCode,
          ...readConnectFailureDetails(error?.details, startupPending),
        });
      },
      onGap: ({ expected, received }) => {
        if (!isCurrentClient(nextClient)) {
          return;
        }
        setSnapshot({
          ...CLEARED_CONNECT_FAILURE,
          lastError: `event gap detected (expected seq ${expected}, got ${received}); reconnecting`,
        });
      },
      onEvent: createGatewayEventObserver({
        isAttached: () => client === nextClient,
        isCurrent: () => isCurrentClient(nextClient),
        project: (event) => {
          const presenceEvent = presenceObserver.receive(event);
          return presenceEvent && metadataObserver.receive(presenceEvent, snapshot);
        },
        record: recordGatewayEvent,
        listeners: eventListeners,
      }),
    };
    const adopted = client ? null : early?.transport.adopt(clientOptions);
    const nextClient = adopted ?? new GatewayBrowserClient(clientOptions);
    if (
      !credentialsChanged &&
      client?.gatewayUrl === clientOptions.url &&
      client.offlineRecoveryScope === clientOptions.offlineRecoveryScope
    ) {
      nextClient.inheritReconnectState(client);
    }
    client?.stop();
    client = nextClient;
    updateAvatarContext();
    setConnectionSnapshot({
      client: nextClient,
      accessLost: accessWithdrawnClient,
      phase: everConnected ? "reconnecting" : "connecting",
      reconnectAt: undefined,
      selfUser:
        !credentialsChanged &&
        everConnected &&
        !snapshot.client?.offlineRecoveryRetired &&
        snapshot.selfUser === null
          ? null
          : undefined,
      assistantAgentId: null,
      sessionKey: nextSessionKey,
    });
    if (retiredEventLog) {
      publishEventLogRetirement(retiredEventLog);
    }
    if (isCurrentClient(nextClient) && !adopted) {
      nextClient.start();
    }
  };

  const gateway: ApplicationGateway = {
    get snapshot() {
      return snapshot;
    },
    readPresence: presenceObserver.read,
    requestPresence: presenceObserver.resume,
    get connection() {
      return connection;
    },
    get connectionRevision() {
      return connectionRevision;
    },
    get eventLog() {
      return eventLog.entries;
    },
    get eventLogRevision() {
      return eventLog.revision;
    },
    connect: (overrides) => connect(overrides),
    releaseDeferredConnection: () => {
      if (snapshot.nativeAdmission) {
        setSnapshot({ nativeAdmission: undefined });
      }
    },
    isConnectionDeferred: () => Boolean(snapshot.nativeAdmission),
    showNativeRecovery: () => {
      if (snapshot.nativeAdmission === "pending") {
        setSnapshot({ nativeAdmission: "recovery" });
      }
    },
    defer: deferredIntents.defer,
    setSessionKey: (sessionKey) => {
      const nextSessionKey = sessionKey.trim();
      if (!nextSessionKey || nextSessionKey === snapshot.sessionKey) {
        return;
      }
      updateSettings({
        sessionKey: nextSessionKey,
        lastActiveSessionKey: nextSessionKey,
      });
      setSnapshot({ sessionKey: nextSessionKey });
    },
    start: () => connect(),
    stop: () => {
      if (client?.offlineRecoveryRetired) {
        updateAvatarContext(snapshot.hello ?? undefined);
      }
      stopped = true;
      deferredIntents.discard();
      clearOfflineIndicatorTimer();
      setUnavailableDeadline("restartPending");
      setUnavailableDeadline("suspensionPhase");
      canvasSurface.stop();
      client?.stop();
      client = null;
      everConnected = false;
      setConnectionSnapshot({
        client: null,
        phase: "stopped",
        offlineStable: false,
        restartPending: false,
        assistantAgentId: null,
      });
    },
    subscribe: (listener) => registerListener(listeners, listener),
    subscribeEventLog: (listener) => {
      eventLogListeners.add(listener);
      return () => {
        eventLogListeners.delete(listener);
        if (eventLogListeners.size === 0) {
          eventLog.clear();
        }
      };
    },
    subscribeEvents: (listener, eventOptions) => {
      const releaseBodies = eventOptions?.includeMessageBodies ? messageBodies.retain() : undefined;
      const unsubscribe = registerListener(eventListeners, listener);
      return () => {
        unsubscribe();
        releaseBodies?.();
      };
    },
    loadSelfProfile: selfProfile.load,
    readSelfProfile: selfProfile.read,
    invalidateSelfProfile: selfProfile.invalidate,
    updateSelfUser: (patch) => {
      if (!snapshot.selfUser) {
        return;
      }
      selfProfile.invalidate();
      setSnapshot({ selfUser: { ...snapshot.selfUser, ...patch } });
    },
    ...createDeviceCredentialMethods({
      gatewayUrl: () => connection.gatewayUrl,
      connect,
      isStopped: () => stopped,
      retireOfflineAccess: () => {
        forgetSessionPlacementRecoveries(connection.gatewayUrl, client?.recoveryScope);
        forgetSessionPlacementRecoveries(connection.gatewayUrl, client?.offlineRecoveryScope);
        credentials.retire(true);
        client?.retireOfflineRecoveryScope?.();
        const sw = typeof navigator !== "undefined" ? navigator.serviceWorker?.controller : null;
        if (
          sw &&
          gatewayCredentialScope(connection.gatewayUrl) ===
            gatewayCredentialScope(deriveDefaultGatewayUrl().pageUrl)
        ) {
          sw.postMessage({ type: "openclaw-retire-early-open" }, []);
        }
        deferredIntents.discard();
        everConnected = false;
        connectionRevision += 1;
      },
    }),
  };
  return gateway;
}
