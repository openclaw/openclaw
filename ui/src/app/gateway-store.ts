import {
  ConnectErrorDetailCodes,
  gatewayCredentialScope,
  isRetryableGatewayStartupUnavailableError,
  readControlUiBuildMismatchId,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { registerListener } from "../../../src/shared/listeners.js";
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
import { retireStoredGoalOperations } from "../lib/chat/goal-operation-storage.ts";
import { readConnectionAuthReason } from "../lib/connection-hints.ts";
import { formatUiError, formatUiExternalText } from "../lib/format-error.ts";
import { createGatewayRetryOwner } from "../lib/gateway-retry.ts";
import { resolveSessionKey } from "../lib/sessions/navigation.ts";
import { readSessionDefaults } from "../lib/sessions/session-key.ts";
import { generateUUID } from "../lib/uuid.ts";
import { readColdStartHistory } from "../pages/chat/cold-start-history.ts";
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
  options: ApplicationGatewayOptions & { earlyGateway?: EarlyApplicationGateway } = {},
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
    publish: (selfUser) => setSnapshot({ selfUser }),
    resourceBasePath: options.resourceBasePath,
  });
  const canvasSurface = createGatewayCanvasSurfaceLease(
    () => client,
    (canvasPluginSurfaceUrl) => setSnapshot({ canvasPluginSurfaceUrl }),
  );
  // Session lineage belongs to the selected Gateway: once its hello succeeds,
  // transport drops render as "reconnecting" (shell + banner) instead of
  // kicking the operator back to the login gate.
  let everConnected = false;
  let coldHistoryHint = options.coldHistoryHint;
  let stopped = true;
  // Snapshot observers can synchronously stop or replace their publishing client.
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
  // Retirement remains valid after a reentrant stop or same-account client replacement.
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
      // A disconnected transport cannot vouch for admission; the next hello replaces it.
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
      coldHistory: undefined,
      pluginCapabilities: null,
      canvasPluginSurfaceUrl: null,
      selfUser: undefined,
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
          setSnapshot({ lastError: formatUiError(error) });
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
  const recordGatewayEvent = (event: Parameters<GatewayEventListener>[0]) => {
    const eventClient = client;
    if (
      (event.event === "plugins.changed" || event.event === "plugins.controlUi.changed") &&
      eventClient
    ) {
      // Capability updates keep hello identity; reconnects replace it.
      const eventHello = snapshot.hello;
      const readCurrent = () => (isCurrentHello(eventClient, eventHello) ? snapshot : null);
      void import("./plugin-capabilities.runtime.ts")
        .then(({ refreshPluginCapabilities }) =>
          refreshPluginCapabilities(event, eventClient, readCurrent, setSnapshot, (url) =>
            canvasSurface.start(eventClient, canvasSurface.generation, url),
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
      // Only a restart-bearing shutdown arms the amber state; an ordinary stop
      // (restartExpectedMs absent) flows through the normal offline pill so the
      // retry action stays reachable. Hostile values fall to the timer clamp.
      const expected = asOptionalRecord(event.payload)?.restartExpectedMs;
      if (typeof expected === "number") {
        setUnavailableDeadline("restartPending", expected);
        setSnapshot({ restartPending: true });
      }
    } else if (event.event === "presence") {
      selfProfile.applyPresence(event.payload);
    } else if (
      event.event === "sessions.changed" &&
      asOptionalRecord(event.payload)?.reason === "profile-identity"
    ) {
      selfProfile.invalidate();
      refreshSelfProfile();
    }
    // Snapshot observers can replace their client before this event reaches the log.
    if (!isCurrentClient(eventClient) || eventLogListeners.size === 0) {
      return;
    }
    const entries = eventLog.record(event);
    const ownsEventLog = (current: readonly EventLogEntry[]) =>
      current === eventLog.entries && isCurrentClient(eventClient);
    notifyGatewayObservers(eventLogListeners, entries, "event", ownsEventLog);
  };

  const connect = (overrides: ApplicationGatewayConnectOptions = {}) => {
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
    const credentialsChanged = (
      ["gatewayUrl", "token", "password", "bootstrapToken", "bootstrapProfile"] as const
    ).some((key) => nextConnection[key] !== connection[key]);
    const retiredEventLog = credentialsChanged ? eventLog.resetConnection() : null;
    if (credentialsChanged) {
      connectionRevision += 1;
      credentials.retire(true);
      deferredIntents.discard();
      // Publishing the cleared count can synchronously stop the store.
      if (stopped) {
        return;
      }
    }
    // Only a gateway URL that differs from the current connection counts as an
    // explicit selection. The login gate always resubmits its prefilled URL, so
    // treating any override as a selection would let an ephemeral approval
    // document persist the serving gateway and clobber a saved remote choice.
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
    // A different Gateway has no established session to keep mounted on failure.
    // Accepted tradeoff: a restart pill armed for the previous gateway may
    // linger across a mid-restart gateway switch until the next hello or the
    // restart deadline clears it; no special-case reset for that rare edge.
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
    client?.stop(overrides.closeInitiator ?? "connection-replace");

    const scheduleReload = (buildId: string, reloadOnce?: boolean) => {
      void scheduleStaleChunkReload({
        buildId,
        reloadOnce,
        ...createGatewayControlUiReloadOptions(
          gateway,
          () => isCurrentClient(nextClient) && isSameOriginGateway(nextConnection.gatewayUrl),
        ),
      });
    };
    const clientOptions: GatewayBrowserClientOptions = {
      ...credentials.prepare(nextConnection, credentialsChanged, client),
      clientName: options.clientOptions?.clientName ?? "openclaw-control-ui",
      clientVersion: CONTROL_UI_BUILD_INFO.version ?? "dev",
      clientBuildId: CONTROL_UI_BUILD_INFO.buildId,
      platform: options.clientOptions?.platform,
      deviceFamily: options.clientOptions?.deviceFamily,
      mode: options.clientOptions?.mode ?? "webchat",
      instanceId:
        options.clientOptions?.instanceId ?? early?.transport.client.instanceId ?? generateUUID(),
      scopes: options.clientOptions?.scopes,
      nativeConnectAuth: options.clientOptions?.nativeConnectAuth,
      get includeSessionMessageBodies() {
        return messageBodies.connectPreference;
      },
      get deferModelCatalog() {
        return client === nextClient && options.deferModelCatalog?.() === true;
      },
      get modelCatalog() {
        return client === nextClient
          ? metadataObserver.captureTarget(
              options.getModelCatalogTarget?.(nextConnection.gatewayUrl),
            )
          : undefined;
      },
      get knownModelCatalogRevision() {
        return client === nextClient ? metadataObserver.offerRevision() : undefined;
      },
      onHello: (hello: GatewayHelloOk) => {
        if (client !== nextClient) {
          return;
        }
        credentials.acceptHello(hello.auth, nextConnection.token);
        // The submitted secret is unclassified until this Gateway reports its mode.
        // Clear an old token too when the origin now uses password or proxy auth.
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
        const retiredAuthLog = eventLog.bindRecoveryScope(hello.auth?.recoveryScope);
        if (retiredAuthLog) {
          publishEventLogRetirement(retiredAuthLog);
          if (!isCurrentClient(nextClient)) {
            return;
          }
        }
        if (!controlUiBuildFresh) {
          // Keep every connected-only drain fenced. The stale document may
          // render the shell and refresh action, but it must not mutate state.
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
        setConnectionSnapshot({
          client: nextClient,
          phase: "connected",
          restartPending: false,
          suspensionPhase: readSuspensionPhase(asOptionalRecord(hello.snapshot)?.suspension),
          hello,
          pluginCapabilities: readHelloPluginCapabilities(hello),
          canvasPluginSurfaceUrl,
          // Trim guards a whitespace-only defaultId from becoming a truthy selection.
          assistantAgentId: sessionDefaults?.defaultAgentId?.trim() || null,
          sessionKey,
          selfUser:
            resolveSelfPresenceUser(
              readPresenceEntries(hello.snapshot) ?? [],
              nextClient.instanceId,
            ) ?? undefined,
        });
        if (takeColdHistory) {
          const current = () =>
            client === nextClient &&
            snapshot.phase === "connected" &&
            snapshot.hello === hello &&
            snapshot.sessionKey === sessionKey;
          void takeColdHistory(sessionKey, current).then((messages) => {
            if (messages?.length && current()) {
              setSnapshot({ coldHistory: { sessionKey, messages } });
            }
          });
          takeColdHistory = undefined;
        }
        void deferredIntents.flush();
        if (isCurrentClient(nextClient) && !snapshot.selfUser) {
          refreshSelfProfile();
        }
        canvasSurface.start(nextClient, canvasLeaseGeneration, canvasPluginSurfaceUrl ?? undefined);
      },
      onRecoveryScopeChange: () => {
        if (client !== nextClient || snapshot.phase !== "connected") {
          return;
        }
        updateAvatarContext(nextClient.hello ?? undefined);
        retireStoredGoalOperations(nextConnection.gatewayUrl, nextClient.recoveryScope);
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
        const mismatchId = readControlUiBuildMismatchId(error?.details);
        const buildMismatch = mismatchId !== null && error?.code !== "INVALID_REQUEST";
        if (mismatchId || lastErrorCode === ConnectErrorDetailCodes.PROTOCOL_MISMATCH) {
          const serverBuildId = normalizeNullableString(
            asOptionalRecord(error?.details)?.gatewayBuildId,
          );
          scheduleReload(mismatchId ?? serverBuildId ?? CONTROL_UI_BUILD_INFO.buildId, true);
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
        // Transport loss and announced unavailability keep this client's presentation;
        // any connect rejection (auth, pairing, protocol, build) fails closed.
        const retainPresentation = transient && !nextClient.offlineRecoveryRetired;
        if (!retainPresentation) {
          deferredIntents.discard();
          // A queue-count observer may stop or replace this client during discard.
          if (!isCurrentClient(nextClient)) {
            return;
          }
        }
        const closeReason = formatUiExternalText(reason);
        setConnectionSnapshot({
          client: nextClient,
          // An observed failure ends the initial presentation grace, through subsequent retries.
          offlineStable: true,
          // Retained capabilities describe this client, never its live dispatch authority.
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
          // Retain only established profileless display identity through transport loss.
          // Rejected admission and unresolved/replaced identities must stay fail-closed.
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
        // The protocol reconnects its socket after dropping the gapped frame.
        // Keep the client so conditional reads retain their raw row bases.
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
    const hint = coldHistoryHint;
    coldHistoryHint = undefined;
    let takeColdHistory: ReturnType<typeof readColdStartHistory>;
    const adopted = early?.transport.adopt(clientOptions);
    const nextClient = adopted ?? new GatewayBrowserClient(clientOptions);
    client = nextClient;
    updateAvatarContext();
    setConnectionSnapshot({
      client: nextClient,
      // Keep the shell mounted while a fresh client attempts event-gap
      // recovery or a manual retry when a session already existed.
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
      if (hint && nextClient.pipelineStartupHistory && !clientOptions.offlineRecoveryScope) {
        const dispatch = nextClient.connectSent;
        void dispatch.then((sent) => {
          if (sent && client === nextClient && nextClient.connectSent === dispatch) {
            takeColdHistory = readColdStartHistory(nextClient, hint, true);
          }
        });
      }
    }
  };

  const gateway: ApplicationGateway = {
    get snapshot() {
      return snapshot;
    },
    readPresence: presenceObserver.read,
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
    connect,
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
        client?.retireOfflineRecoveryScope?.();
        deferredIntents.discard();
        everConnected = false;
        connectionRevision += 1;
      },
    }),
  };
  return gateway;
}
