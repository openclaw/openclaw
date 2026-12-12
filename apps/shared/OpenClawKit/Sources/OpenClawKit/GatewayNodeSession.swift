import CryptoKit
import Foundation
import OpenClawProtocol
import OSLog

private struct NodeInvokeRequestPayload: Codable {
    var id: String
    var nodeId: String
    var command: String
    var paramsJSON: String?
    var timeoutMs: Int?
    var idempotencyKey: String?
    var sessionKey: String?
}

/// Binds suspended work to one installed gateway channel generation.
/// Callers use this lease so an actor hop cannot retarget a payload to a replacement gateway.
public struct GatewayNodeSessionRoute: Sendable, Equatable {
    fileprivate let channelGeneration: UInt64
    fileprivate let admissionGeneration: UInt64
    fileprivate let socketGeneration: UInt64

    /// Compare routes from the same GatewayNodeSession. Socket reconnects retain this context;
    /// replacing its endpoint, credentials, or connection options creates a different context.
    public func hasSameConnectionContext(as other: GatewayNodeSessionRoute) -> Bool {
        self.channelGeneration == other.channelGeneration
    }
}

/// Owns a server-event stream until its caller is finished or canceled.
public struct GatewayServerEventSubscription: Sendable {
    public let events: AsyncStream<EventFrame>
    private let continuation: AsyncStream<EventFrame>.Continuation

    fileprivate init(
        events: AsyncStream<EventFrame>,
        continuation: AsyncStream<EventFrame>.Continuation)
    {
        self.events = events
        self.continuation = continuation
    }

    /// Finishes the stream and unregisters its Gateway subscriber.
    public func cancel() {
        self.continuation.finish()
    }
}

public actor GatewayNodeSession {
    @TaskLocal private static var executingLifecycleCallbackID: UUID?
    private static let pluginSurfaceRefreshTimeoutMs = 8000.0

    private static let staleRouteInvokeMessage = "UNAVAILABLE: node route changed before dispatch"
    private struct ComputerInvokeReceipt {
        let id: UUID
        let fingerprint: String
        let task: Task<BridgeInvokeResponse, Never>
        var completed = false
        var operationSettled: Bool
    }

    private struct ComputerInvokeReceiptKey: Hashable {
        let receiptScopeBytes: [UInt8]
        let idempotencyKeyBytes: [UInt8]

        init(receiptScope: String, idempotencyKey: String) {
            self.receiptScopeBytes = Array(receiptScope.utf8)
            self.idempotencyKeyBytes = Array(idempotencyKey.utf8)
        }
    }

    private struct LifecycleCallbackBarrier {
        let id: UUID
        let task: Task<Void, Never>
    }

    private let logger = Logger(subsystem: "ai.openclaw", category: "node.gateway")
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()
    static let defaultInvokeTimeoutMs = 30000
    static let maxInvokeTimeoutMs = Int(Int32.max)
    private static let computerInvokeReceiptLimit = 256
    private var channel: GatewayChannelActor?
    private var activeURL: URL?
    private var activeWorkerTransportURL: String?
    private var activeCredentials: GatewayNodeSessionCredentials?
    private var activeSessionIdentity: ObjectIdentifier?
    private var channelGeneration: UInt64 = 0
    private var admissionGeneration: UInt64 = 0
    private var activeTLSRouteMetadataProvider: GatewayTLSRouteMetadataProviding?
    // A delayed push keeps its physical socket epoch. Once disconnect cleanup
    // retires that epoch, it cannot adopt the replacement route's admission.
    private var socketGenerationState = GatewaySocketGenerationState()
    private var routeTeardownBarrier: Task<Void, Never>?
    private var lifecycleCallbackBarrier: LifecycleCallbackBarrier?
    private var executingLifecycleCallbackIDs: Set<UUID> = []
    private var activeInvokes = GatewayNodeInvocationRegistry()
    private var connectOptions: GatewayConnectOptions?
    private var onConnected: (@Sendable () async -> Void)?
    private var onDisconnected: (@Sendable (String) async -> Void)?
    private var onInvoke: (@Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse)?
    private var onInvokeInput: (@Sendable (NodeInvokeInputEvent) async -> Void)?
    private var onInvokeCancel: (@Sendable (String) async -> Void)?
    private var onRouteInvalidated: (@Sendable () async -> Void)?
    private var hasEverConnected = false
    private var hasNotifiedConnected = false
    private var workerHello: (protocolVersion: Int, capabilities: [String])?
    private var serverMethods: Set<String>?
    private var serverCapabilities: Set<GatewayServerCapability>?
    private var operatorScopes: Set<String>?
    private var multipleSessionSharingIdentities: Bool?
    var reactionAccess: GatewayReactionAccessFacts?
    private var attachmentLimits: GatewayAttachmentLimits?
    private var mainSessionKey: String?
    private var controlUiBasePath: String?
    // `computer.act` is not safe to repeat after a response is lost. Keep recent
    // in-flight/results on the long-lived node session so a channel reconnect can
    // replay the receipt without posting input twice. App restart intentionally
    // remains a wider durable-storage boundary.
    private var computerInvokeReceipts: [ComputerInvokeReceiptKey: ComputerInvokeReceipt] = [:]
    private var computerInvokeReceiptOrder: [ComputerInvokeReceiptKey] = []
    #if DEBUG
    private var computerInvokeReceiptJoinCounts: [UUID: Int] = [:]
    private var computerInvokeReceiptJoinWaiters: [CheckedContinuation<Void, Never>] = []
    var testBeforeChannelShutdown: (@Sendable () async -> Void)?
    #endif

    private struct ServerEventSubscriber {
        let continuation: AsyncStream<EventFrame>.Continuation
        /// Filters before buffering so unrelated traffic cannot evict awaited events.
        let matches: @Sendable (EventFrame) -> Bool
        let signalsBufferGaps: Bool
        var droppedCount = 0
    }

    private var serverEventSubscribers: [UUID: ServerEventSubscriber] = [:]
    private var pluginSurfaceUrls: [String: String] = [:]

    private struct PluginSurfaceRefresh {
        let id: UUID
        let task: Task<String?, Never>
        var waiters: Int
    }

    /// Surface tokens belong to the shared session. A second rotation can invalidate
    /// the URL returned to another chat before its web view has loaded it.
    private var pluginSurfaceRefreshes: [String: PluginSurfaceRefresh] = [:]

    private struct PluginSurfaceRefreshResponse: Decodable {
        let pluginSurfaceUrls: [String: AnyCodable]?
    }

    public init() {}

    public func connect(
        url: URL,
        credentials: GatewayNodeSessionCredentials,
        connectOptions: GatewayConnectOptions,
        sessionBox: WebSocketSessionBox?,
        workerTransportURL: String? = nil,
        extraHeadersProvider: (@Sendable () async throws -> [String: String])? = nil,
        onConnected: @escaping @Sendable () async -> Void,
        onDisconnected: @escaping @Sendable (String) async -> Void,
        onInvoke: @escaping @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse,
        onInvokeInput: (@Sendable (NodeInvokeInputEvent) async -> Void)? = nil,
        onInvokeCancel: (@Sendable (String) async -> Void)? = nil,
        onRouteInvalidated: (@Sendable () async -> Void)? = nil) async throws
    {
        let nextSessionIdentity = sessionBox.map { ObjectIdentifier($0.session) }
        let nextTLSRouteMetadataProvider = sessionBox?.session as? GatewayTLSRouteMetadataProviding
        // Gateway owners are opaque byte identities, not Unicode-normalized strings.
        let ownerChanged = self.connectOptions?.deviceAuthGatewayID.map { Array($0.utf8) } !=
            connectOptions.deviceAuthGatewayID.map { Array($0.utf8) }
        let shouldReconnect = self.activeURL != url ||
            self.activeWorkerTransportURL != workerTransportURL ||
            self.activeCredentials != credentials ||
            self.connectOptions != connectOptions || ownerChanged ||
            self.activeSessionIdentity != nextSessionIdentity ||
            self.channel == nil

        // Replacing a route from its own lifecycle callback would either await
        // itself or install ahead of its post-callback cleanup. Fail closed; the
        // owner can retry after the callback returns.
        guard !shouldReconnect || !self.isExecutingLifecycleCallback()
        else { throw CancellationError() }

        let channelGeneration: UInt64
        if shouldReconnect {
            let detached = self.detachChannel(resetConnectionHistory: false)
            channelGeneration = self.channelGeneration
            await detached.teardown?.value
            // A newer connect or disconnect can run while teardown suspends. Never let the
            // superseded call install its endpoint or credentials afterward.
            guard self.channelGeneration == channelGeneration else { throw CancellationError() }
            let channel = GatewayChannelActor(
                url: url,
                token: credentials.token,
                bootstrapToken: credentials.bootstrapToken,
                password: credentials.password,
                session: sessionBox,
                connectSnapshotAdmissionHandler: { [weak self] snapshot, socketGeneration in
                    await self?.admitSnapshot(
                        snapshot,
                        channelGeneration: channelGeneration,
                        socketGeneration: socketGeneration)
                },
                pushHandler: { [weak self] push, socketGeneration in
                    await self?.handlePush(
                        push,
                        channelGeneration: channelGeneration,
                        socketGeneration: socketGeneration)
                },
                connectOptions: connectOptions,
                disconnectHandler: { [weak self] reason, socketGeneration in
                    await self?.handleChannelDisconnected(
                        reason,
                        channelGeneration: channelGeneration,
                        socketGeneration: socketGeneration)
                },
                // Intentionally outside the shouldReconnect identity key: the channel re-reads
                // the provider on every upgrade, so header edits ride the next reconnect
                // without forcing a new channel.
                extraHeadersProvider: extraHeadersProvider)
            self.channel = channel
            self.activeURL = url
            self.activeWorkerTransportURL = workerTransportURL
            self.activeCredentials = credentials
            self.activeSessionIdentity = nextSessionIdentity
            self.activeTLSRouteMetadataProvider = nextTLSRouteMetadataProvider
        } else {
            channelGeneration = self.channelGeneration
        }

        self.connectOptions = connectOptions
        self.onConnected = onConnected
        self.onDisconnected = onDisconnected
        self.onInvoke = onInvoke
        self.onInvokeInput = onInvokeInput
        self.onInvokeCancel = onInvokeCancel
        self.onRouteInvalidated = onRouteInvalidated

        guard let channel else {
            throw NSError(domain: "Gateway", code: 0, userInfo: [
                NSLocalizedDescriptionKey: "gateway channel unavailable",
            ])
        }

        // Bind this connect attempt to the admission epoch that owns the socket.
        // An in-place disconnect keeps the channel object/generation but advances
        // admission, so a drained snapshot waiter must not report a stale connect.
        let expectedAdmissionGeneration = self.admissionGeneration
        try await channel.connect()
        guard self.channelGeneration == channelGeneration,
              self.admissionGeneration == expectedAdmissionGeneration,
              self.channel === channel
        else { throw CancellationError() }
        await self.notifyConnectedIfNeeded(
            admissionGeneration: expectedAdmissionGeneration)
    }

    public func connectedDeviceId() async -> String? {
        guard let channel else { return nil }
        return await channel.connectedDeviceId()
    }

    public func disconnect() async {
        let detached = self.detachChannel(resetConnectionHistory: true)
        if detached.channel != nil || !self.isExecutingLifecycleCallback() {
            await detached.teardown?.value
        }
    }

    private func detachChannel(
        resetConnectionHistory: Bool) -> (channel: GatewayChannelActor?, teardown: Task<Void, Never>?)
    {
        self.channel?.retireSocketAdmission()
        let invalidatedAdmissionGeneration = self.admissionGeneration
        self.channelGeneration &+= 1
        self.admissionGeneration &+= 1
        if !resetConnectionHistory {
            self.resetConnectionState()
        }
        let channel = self.channel
        let onRouteInvalidated = channel == nil ? nil : self.onRouteInvalidated
        // Invalidate and detach synchronously. Every later connect/disconnect then waits
        // on the same serialized teardown before it can install another route.
        self.channel = nil
        self.clearActiveRoute()
        if resetConnectionHistory {
            self.hasEverConnected = false
            self.resetConnectionState()
        }
        let teardown = if let channel {
            self.enqueueRouteTeardown(
                channel: channel,
                admissionGeneration: invalidatedAdmissionGeneration,
                onRouteInvalidated: onRouteInvalidated)
        } else {
            self.routeTeardownBarrier
        }
        return (channel, teardown)
    }

    private func clearActiveRoute() {
        self.activeURL = nil
        self.activeWorkerTransportURL = nil
        self.activeCredentials = nil
        self.activeSessionIdentity = nil
        self.activeTLSRouteMetadataProvider = nil
        self.connectOptions = nil
        self.onConnected = nil
        self.onDisconnected = nil
        self.onInvoke = nil
        self.onInvokeInput = nil
        self.onInvokeCancel = nil
        self.onRouteInvalidated = nil
        self.socketGenerationState = GatewaySocketGenerationState()
    }

    private func enqueueRouteTeardown(
        channel: GatewayChannelActor,
        admissionGeneration: UInt64,
        onRouteInvalidated: (@Sendable () async -> Void)?) -> Task<Void, Never>
    {
        let isLifecycleReentry = self.isExecutingLifecycleCallback()
        let previous = self.routeTeardownBarrier
        let lifecycleCallback = self.lifecycleCallbackBarrier
        let activeInvokes = self.activeInvokes.cancel(admissionGeneration: admissionGeneration)
        let invalidationCallbackID = UUID()
        self.executingLifecycleCallbackIDs.insert(invalidationCallbackID)
        // Stop the detached transport concurrently with owner cleanup. Input release
        // must not wait on socket cancellation, but the old endpoint must not retain
        // automatic reconnect ownership while lifecycle callbacks are suspended.
        #if DEBUG
        let beforeChannelShutdown = self.testBeforeChannelShutdown
        #endif
        let channelShutdown = Task {
            #if DEBUG
            await beforeChannelShutdown?()
            #endif
            await channel.shutdown()
        }
        let immediateTeardown = Task {
            await Self.$executingLifecycleCallbackID.withValue(invalidationCallbackID) {
                await onRouteInvalidated?()
            }
            await channelShutdown.value
        }
        let fullTeardown = Task {
            await immediateTeardown.value
            await previous?.value
            await lifecycleCallback?.task.value
            if lifecycleCallback != nil {
                await Self.$executingLifecycleCallbackID.withValue(invalidationCallbackID) {
                    await onRouteInvalidated?()
                }
            }
            await self.awaitActiveInvokes(activeInvokes)
            self.executingLifecycleCallbackIDs.remove(invalidationCallbackID)
        }
        // Successor routes always wait for the full callback cleanup. Only the
        // callback that initiated teardown receives the short, non-cyclic wait.
        self.routeTeardownBarrier = fullTeardown
        return isLifecycleReentry ? immediateTeardown : fullTeardown
    }

    private func enqueueLifecycleCallback(
        immediate: (@Sendable () async -> Void)? = nil,
        final: @escaping @Sendable () async -> Void) -> LifecycleCallbackBarrier
    {
        let previous = self.lifecycleCallbackBarrier?.task
        let id = UUID()
        self.executingLifecycleCallbackIDs.insert(id)
        let task = Task { [weak self] in
            await Self.$executingLifecycleCallbackID.withValue(id) {
                await immediate?()
                await previous?.value
                await final()
            }
            await self?.finishLifecycleCallback(id)
        }
        let barrier = LifecycleCallbackBarrier(id: id, task: task)
        self.lifecycleCallbackBarrier = barrier
        return barrier
    }

    private func finishLifecycleCallback(_ id: UUID) {
        self.executingLifecycleCallbackIDs.remove(id)
        if self.lifecycleCallbackBarrier?.id == id {
            self.lifecycleCallbackBarrier = nil
        }
    }

    private func isExecutingLifecycleCallback() -> Bool {
        guard let id = Self.executingLifecycleCallbackID else { return false }
        return self.executingLifecycleCallbackIDs.contains(id)
    }

    public func currentDeviceAuthRoles() async -> (received: Set<String>, persisted: Set<String>) {
        guard let channel else { return ([], []) }
        return await channel.currentDeviceAuthRoles()
    }

    public func currentCanvasHostUrl() -> String? {
        self.pluginSurfaceUrls["canvas"]
    }

    public func currentCanvasHostRoute() -> GatewayCanvasHostRoute? {
        guard let url = currentCanvasHostUrl() else { return nil }
        return GatewayCanvasHostRoute(
            url: url,
            tlsFingerprintSHA256: GatewayPluginSurfaceURL.tlsFingerprintForSurface(
                self.activeTLSRouteMetadataProvider?.effectiveTLSFingerprintSHA256,
                surfaceURL: url,
                gatewayURL: self.activeURL))
    }

    @discardableResult
    public func refreshCanvasHostRoute(replacing observedURL: String?) async -> GatewayCanvasHostRoute? {
        _ = await self.refreshCanvasHostUrl(replacing: observedURL)
        // Re-read after the refresh suspension. A reconnect may have installed
        // both a replacement capability and a different certificate pin.
        return self.currentCanvasHostRoute()
    }

    @discardableResult
    public func refreshPluginSurfaceUrl(
        surface: String,
        replacing observedURL: String?) async -> String?
    {
        await self.refreshPluginSurfaceUrl(
            surface: surface,
            observedURL: observedURL,
            timeoutMs: Self.pluginSurfaceRefreshTimeoutMs)
    }

    // periphery:ignore - Shipped public refresh API; keep until a breaking OpenClawKit window.
    @discardableResult
    public func refreshPluginSurfaceUrl(surface: String, timeoutSeconds: Int = 8) async -> String? {
        let trimmedSurface = surface.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSurface.isEmpty else { return nil }
        return await self.refreshPluginSurfaceUrl(
            surface: trimmedSurface,
            observedURL: self.pluginSurfaceUrls[trimmedSurface],
            timeoutMs: Double(timeoutSeconds) * 1000)
    }

    private func refreshPluginSurfaceUrl(
        surface: String,
        observedURL: String?,
        timeoutMs: Double) async -> String?
    {
        guard let channel else { return nil }
        guard let method = self.pluginSurfaceRefreshMethod() else { return nil }
        let trimmedSurface = surface.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSurface.isEmpty else { return nil }
        if self.pluginSurfaceUrls[trimmedSurface] != observedURL {
            return self.pluginSurfaceUrls[trimmedSurface]
        }
        let channelGeneration = self.channelGeneration
        let admissionGeneration = self.admissionGeneration
        let refresh: PluginSurfaceRefresh
        if var activeRefresh = self.pluginSurfaceRefreshes[trimmedSurface] {
            activeRefresh.waiters += 1
            self.pluginSurfaceRefreshes[trimmedSurface] = activeRefresh
            refresh = activeRefresh
        } else {
            let id = UUID()
            let task = Task<String?, Never> { [weak self] in
                guard let self else { return nil }
                return await self.requestPluginSurfaceRefresh(
                    channel: channel,
                    channelGeneration: channelGeneration,
                    admissionGeneration: admissionGeneration,
                    method: method,
                    surface: trimmedSurface,
                    observedURL: observedURL)
            }
            refresh = PluginSurfaceRefresh(
                id: id,
                task: task,
                waiters: 1)
            self.pluginSurfaceRefreshes[trimmedSurface] = refresh
        }

        let value = await self.awaitPluginSurfaceRefresh(refresh.task, timeoutMs: timeoutMs)
        self.releasePluginSurfaceRefreshWaiter(
            surface: trimmedSurface,
            refreshID: refresh.id)
        return value
    }

    private func awaitPluginSurfaceRefresh(_ task: Task<String?, Never>, timeoutMs: Double) async -> String? {
        try? await AsyncTimeout.withTimeout(
            seconds: max(0, timeoutMs) / 1000,
            onTimeout: {
                NSError(
                    domain: "Gateway",
                    code: 8,
                    userInfo: [NSLocalizedDescriptionKey: "plugin surface refresh timed out"])
            },
            operation: { await task.value })
    }

    private func releasePluginSurfaceRefreshWaiter(surface: String, refreshID: UUID) {
        guard var refresh = self.pluginSurfaceRefreshes[surface], refresh.id == refreshID else { return }
        refresh.waiters -= 1
        if refresh.waiters == 0 {
            // The request itself has no deadline because callers may select different
            // timeouts. The last waiter cancels locally; observedUrl makes any retry
            // reuse an on-wire predecessor's rotation instead of invalidating it.
            self.pluginSurfaceRefreshes[surface] = nil
            refresh.task.cancel()
        } else {
            self.pluginSurfaceRefreshes[surface] = refresh
        }
    }

    @discardableResult
    public func refreshCanvasHostUrl(
        replacing observedURL: String?) async -> String?
    {
        await self.refreshPluginSurfaceUrl(surface: "canvas", replacing: observedURL)
    }

    // periphery:ignore - Shipped public refresh API; keep until a breaking OpenClawKit window.
    @discardableResult
    public func refreshCanvasHostUrl(timeoutSeconds: Int = 8) async -> String? {
        await self.refreshPluginSurfaceUrl(surface: "canvas", timeoutSeconds: timeoutSeconds)
    }

    public func currentRemoteAddress() -> String? {
        guard let url = activeURL else { return nil }
        guard let host = url.host else { return url.absoluteString }
        let port = url.port ?? (url.scheme == "wss" ? 443 : 80)
        if host.contains(":") {
            return "[\(host)]:\(port)"
        }
        return "\(host):\(port)"
    }

    public func resolveGatewayHTTPURL(_ raw: String) -> URL? {
        GatewayPluginSurfaceURL.resolveHTTPURL(raw: raw, against: self.activeURL)
    }

    /// Setup-code clients know the endpoint path is a Gateway mount. Resolve only
    /// against their captured route, never a replacement connection's namespace.
    public func resolveGatewayHTTPURL(
        _ raw: String,
        relativeToGatewayContextOf route: GatewayNodeSessionRoute) -> URL?
    {
        guard self.isCurrentRoute(route), self.channel != nil else { return nil }
        return GatewayPluginSurfaceURL.resolveHTTPURL(
            raw: raw, against: self.activeURL, relativeToGatewayContext: true)
    }

    public func currentRoute(ifGatewayID expectedGatewayID: String? = nil) async -> GatewayNodeSessionRoute? {
        guard let channel = self.channel else { return nil }
        if let expectedGatewayID {
            guard !expectedGatewayID.isEmpty,
                  let currentGatewayID = self.connectOptions?.deviceAuthGatewayID,
                  currentGatewayID.utf8.elementsEqual(expectedGatewayID.utf8)
            else { return nil }
        }
        let channelGeneration = self.channelGeneration
        let admissionGeneration = self.admissionGeneration
        guard let socketGeneration = await channel.currentConnectionGeneration(),
              self.channel === channel,
              self.channelGeneration == channelGeneration,
              self.admissionGeneration == admissionGeneration
        else { return nil }
        return GatewayNodeSessionRoute(
            channelGeneration: channelGeneration,
            admissionGeneration: admissionGeneration,
            socketGeneration: socketGeneration)
    }

    /// Private app-worker context from the authenticated socket. Native transports
    /// supply their bounded worker bridge rather than expose the logical public URL.
    /// That bridge carries worker ingress/HTTP transfers, not ticketed portal attachments.
    public func workerConnectionData(ifCurrentRoute route: GatewayNodeSessionRoute) async -> Data? {
        guard self.isCurrentRoute(route), let channel, let url = self.activeURL,
              let hello = self.workerHello else { return nil }
        let edge = await channel.currentWorkerEdgeCredentials()
        guard self.isCurrentRoute(route), self.channel === channel else { return nil }
        var connection: [String: Any] = [
            "url": self.activeWorkerTransportURL ?? url.absoluteString,
            "protocol": hello.protocolVersion,
            "capabilities": hello.capabilities.filter {
                self.activeWorkerTransportURL == nil || $0 != "node-worker-portal-stream-v1"
            }.sorted(),
        ]
        if let fingerprint = self.activeTLSRouteMetadataProvider?.effectiveTLSFingerprintSHA256 {
            connection["tlsFingerprint"] = fingerprint
        }
        if let edge { connection["cloudflareAccess"] = edge }
        return try? JSONSerialization.data(withJSONObject: connection)
    }

    /// HTTP readers reuse only credentials accepted by this physical socket.
    /// Bootstrap enrollment credentials never authorize resource downloads.
    public func httpResourceAuthorization(ifCurrentRoute route: GatewayNodeSessionRoute) async -> (
        url: URL, bearer: String?, tlsFingerprint: String?)?
    {
        guard self.isCurrentRoute(route), let channel, let url = self.activeURL else { return nil }
        let bearer = await channel.httpResourceBearer(ifCurrentConnectionGeneration: route.socketGeneration)
        guard self.isCurrentRoute(route), self.channel === channel else { return nil }
        return (url, bearer, self.activeTLSRouteMetadataProvider?.effectiveTLSFingerprintSHA256)
    }

    public func currentGatewayID(ifCurrentRoute route: GatewayNodeSessionRoute) -> String? {
        guard self.isCurrentRoute(route), self.channel != nil else { return nil }
        // iOS operator routes normalize this to the effective stable ID before connect.
        // Keep nil for unscoped clients rather than letting artifact HTTP bind to a guessed owner.
        return self.connectOptions?.deviceAuthGatewayID
    }

    public func supportsServerCapability(
        _ capability: GatewayServerCapability,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute) -> Bool?
    {
        self.currentRouteValue(self.serverCapabilities, ifCurrentRoute: expectedRoute)?
            .contains(capability)
    }

    public func supportsServerMethod(
        _ method: String,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute) -> Bool?
    {
        self.currentRouteValue(self.serverMethods, ifCurrentRoute: expectedRoute)?
            .contains(method)
    }

    public func hasMultipleSessionSharingIdentities(ifCurrentRoute route: GatewayNodeSessionRoute) -> Bool? {
        self.currentRouteValue(self.multipleSessionSharingIdentities, ifCurrentRoute: route)
    }

    public func currentOperatorScopes(ifCurrentRoute route: GatewayNodeSessionRoute) -> Set<String>? {
        self.currentRouteValue(self.operatorScopes, ifCurrentRoute: route)
    }

    /// The released Control UI accepts only shared startup credentials. Return
    /// them only when this exact live operator route selected them.
    public func controlUIDashboardLegacyCredentials(
        ifCurrentRoute route: GatewayNodeSessionRoute) async -> [String: String]?
    {
        guard self.isCurrentRoute(route),
              let channel = self.channel,
              self.connectOptions?.role == "operator",
              self.connectOptions?.clientMode == "ui"
        else { return nil }
        let credentials = await channel.controlUIDashboardLegacyCredentials(
            ifCurrentConnectionGeneration: route.socketGeneration)
        guard self.isCurrentRoute(route), self.channel === channel else { return nil }
        return credentials
    }

    /// Builds a native Dashboard challenge response from the current operator
    /// socket. Route and scope checks bracket the channel's signing operation.
    public func controlUIDashboardAuthorization(
        ifCurrentRoute route: GatewayNodeSessionRoute,
        nonce: String,
        signedAtMs: Int64) async throws -> Data
    {
        guard self.isCurrentRoute(route),
              let channel = self.channel,
              self.connectOptions?.role == "operator",
              self.connectOptions?.clientMode == "ui",
              let scopes = self.currentOperatorScopes(ifCurrentRoute: route)
        else { throw CancellationError() }
        let data = try await channel.controlUIDashboardAuthorization(
            ifCurrentConnectionGeneration: route.socketGeneration,
            scopes: scopes.sorted(),
            nonce: nonce,
            signedAtMs: signedAtMs)
        guard self.isCurrentRoute(route), self.channel === channel else { throw CancellationError() }
        return data
    }

    public func currentAttachmentLimits(ifCurrentRoute route: GatewayNodeSessionRoute) -> GatewayAttachmentLimits? {
        self.currentRouteValue(self.attachmentLimits, ifCurrentRoute: route)
    }

    public func currentControlUiBasePath(ifCurrentRoute route: GatewayNodeSessionRoute) -> String? {
        self.currentRouteValue(self.controlUiBasePath, ifCurrentRoute: route)
    }

    private func currentRouteValue<T>(
        _ value: T?,
        ifCurrentRoute route: GatewayNodeSessionRoute) -> T?
    {
        guard self.isCurrentRoute(route), self.channel != nil else { return nil }
        return value
    }

    public func waitForCurrentMainSessionKey(
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute) async -> String?
    {
        guard self.isCurrentRoute(expectedRoute), self.channel != nil else { return nil }
        return self.mainSessionKey
    }

    @discardableResult
    public func sendEvent(
        event: String,
        payloadJSON: String?,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute? = nil) async -> Bool
    {
        guard !Task.isCancelled else { return false }
        if let expectedRoute, !self.isCurrentRoute(expectedRoute) {
            return false
        }
        guard let channel else { return false }
        let params: [String: AnyCodable] = [
            "event": AnyCodable(event),
            "payloadJSON": AnyCodable(payloadJSON ?? NSNull()),
        ]
        do {
            try Task.checkCancellation()
            if let expectedRoute {
                try await channel.send(
                    method: "node.event",
                    params: params,
                    ifCurrentConnectionGeneration: expectedRoute.socketGeneration)
            } else {
                try await channel.send(method: "node.event", params: params)
            }
            return true
        } catch {
            self.logger.error("node event failed: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    /// Sends a node event on one captured socket and waits for the Gateway's
    /// handled result. A nil result is a legacy acknowledgement without the
    /// modern event contract, not proof that the event was applied.
    public func requestEventResult(
        event: String,
        payloadJSON: String?,
        timeoutMs: Double = 8000,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute) async throws -> NodeEventResult?
    {
        let params: [String: AnyCodable] = [
            "event": AnyCodable(event),
            "payloadJSON": AnyCodable(payloadJSON ?? NSNull()),
        ]
        let data = try await self.request(
            method: "node.event",
            params: params,
            timeoutMs: timeoutMs,
            ifCurrentRoute: expectedRoute)
        return try? self.decoder.decode(NodeEventResult.self, from: data)
    }

    public func request(
        method: String,
        paramsJSON: String?,
        timeoutSeconds: Int = 15,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute? = nil,
        distinguishPreDispatchRouteChange: Bool = false) async throws -> Data
    {
        let params = try decodeParamsJSON(paramsJSON)
        return try await self.request(
            method: method,
            params: params,
            timeoutMs: Double(timeoutSeconds * 1000),
            ifCurrentRoute: expectedRoute,
            distinguishPreDispatchRouteChange: distinguishPreDispatchRouteChange)
    }

    public func request(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double = 15000,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute? = nil,
        distinguishPreDispatchRouteChange: Bool = false,
        reportSocketLoss: Bool = false) async throws -> Data
    {
        try await self.request(
            ifCurrentRoute: expectedRoute,
            distinguishPreDispatchRouteChange: distinguishPreDispatchRouteChange)
        { channel in
            if let expectedRoute {
                return try await channel.request(
                    method: method,
                    params: params,
                    timeoutMs: timeoutMs,
                    ifCurrentConnectionGeneration: expectedRoute.socketGeneration,
                    reportSocketLoss: reportSocketLoss)
            }
            return try await channel.request(method: method, params: params, timeoutMs: timeoutMs)
        }
    }

    public func request<Value: Decodable & Sendable>(
        method: String,
        params: [String: AnyCodable]?,
        timeoutMs: Double = 15000,
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute? = nil,
        as type: Value.Type) async throws -> Value
    {
        try await self.request(ifCurrentRoute: expectedRoute) { channel in
            let data = try await channel.request(
                method: method,
                params: params,
                timeoutMs: timeoutMs,
                ifCurrentConnectionGeneration: expectedRoute?.socketGeneration,
                responseFormat: .envelope)
            return try await GatewayPayloadDecoding.decodeResponse(type, from: data)
        }
    }

    private func request<Value: Sendable>(
        ifCurrentRoute expectedRoute: GatewayNodeSessionRoute?,
        distinguishPreDispatchRouteChange: Bool = false,
        perform: @Sendable (GatewayChannelActor) async throws -> Value) async throws -> Value
    {
        if let expectedRoute, !self.isCurrentRoute(expectedRoute) {
            if distinguishPreDispatchRouteChange {
                throw GatewayNodeSessionRequestError.routeChangedBeforeDispatch
            }
            throw CancellationError()
        }
        guard let channel else {
            throw NSError(domain: "Gateway", code: 11, userInfo: [
                NSLocalizedDescriptionKey: "not connected",
            ])
        }

        if let expectedRoute {
            let result: Result<Value, Error>
            do {
                result = try await .success(perform(channel))
            } catch let loss as GatewayRequestSocketLost {
                // This is not a response from a retired route. Only report loss
                // to the opted-in caller when the connection context still owns it.
                try Task.checkCancellation()
                guard self.channel === channel else { throw CancellationError() }
                throw loss
            } catch {
                result = .failure(error)
            }
            // A late error has the same route authority as a late payload.
            // Revalidate before either outcome reaches a replacement owner.
            guard self.isCurrentRoute(expectedRoute), self.channel === channel else {
                throw CancellationError()
            }
            return try result.get()
        }
        return try await perform(channel)
    }

    public func subscribeServerEvents(bufferingNewest: Int = 200) -> AsyncStream<EventFrame> {
        self.makeServerEventSubscription(bufferingNewest: bufferingNewest).events
    }

    /// Snapshot consumers can opt into the same resync signal for local overflow as for wire gaps.
    public func makeServerEventSubscription(
        bufferingNewest: Int = 200,
        signalsBufferGaps: Bool = false,
        matching: @escaping @Sendable (EventFrame) -> Bool = { _ in true }) -> GatewayServerEventSubscription
    {
        let id = UUID()
        let session = self
        let (events, continuation) = AsyncStream<EventFrame>.makeStream(
            bufferingPolicy: .bufferingNewest(bufferingNewest))
        self.serverEventSubscribers[id] = ServerEventSubscriber(
            continuation: continuation,
            matches: matching,
            signalsBufferGaps: signalsBufferGaps)
        continuation.onTermination = { @Sendable _ in
            Task { await session.removeServerEventSubscriber(id) }
        }
        return GatewayServerEventSubscription(
            events: events,
            continuation: continuation)
    }
}

// MARK: - Inbound events and invokes

extension GatewayNodeSession {
    private func admitSnapshot(
        _ snapshot: HelloOk,
        channelGeneration: UInt64,
        socketGeneration: UInt64)
    {
        guard self.channelGeneration == channelGeneration,
              self.socketGenerationState.admit(socketGeneration)
        else { return }
        self.pluginSurfaceUrls = self.normalizePluginSurfaceUrls(snapshot.pluginsurfaceurls)
        let capabilities = snapshot.features["capabilities"]?.arrayValue?.compactMap(\.stringValue) ?? []
        self.workerHello = (snapshot._protocol, capabilities)
        self.serverMethods = snapshot.advertisedServerMethods()
        self.serverCapabilities = Set(
            GatewayServerCapability.allCases.filter { snapshot.supportsServerCapability($0) })
        self.operatorScopes = snapshot.advertisedOperatorScopes()
        self.multipleSessionSharingIdentities =
            snapshot.policy["hasMultipleSessionSharingIdentities"]?.value as? Bool
        self.reactionAccess = GatewayReactionAccessFacts(hello: snapshot)
        self.attachmentLimits = snapshot.advertisedAttachmentLimits()
        self.mainSessionKey = snapshot.snapshot.sessiondefaults?["mainSessionKey"]?.stringValue?.trimmedNonEmpty
        self.controlUiBasePath = snapshot.controluibasepath?.trimmedNonEmpty
    }

    private func handlePush(
        _ push: GatewayPush,
        channelGeneration: UInt64,
        socketGeneration: UInt64) async
    {
        guard self.channelGeneration == channelGeneration,
              self.socketGenerationState.admit(socketGeneration)
        else { return }
        switch push {
        case .snapshot:
            await self.notifyConnectedIfNeeded(
                admissionGeneration: self.admissionGeneration)
        case let .event(evt):
            guard let channel else { return }
            await self.handleEvent(
                evt,
                channel: channel,
                channelGeneration: channelGeneration,
                admissionGeneration: self.admissionGeneration,
                socketGeneration: socketGeneration)
        default:
            break
        }
    }

    private func resetConnectionState() {
        for refresh in self.pluginSurfaceRefreshes.values {
            refresh.task.cancel()
        }
        self.pluginSurfaceRefreshes.removeAll()
        self.hasNotifiedConnected = false
        self.workerHello = nil
        self.serverMethods = nil
        self.serverCapabilities = nil
        self.operatorScopes = nil
        self.multipleSessionSharingIdentities = nil
        self.reactionAccess = nil
        self.attachmentLimits = nil
        self.mainSessionKey = nil
        self.controlUiBasePath = nil
    }

    private func handleChannelDisconnected(
        _ reason: String,
        channelGeneration: UInt64,
        socketGeneration: UInt64) async
    {
        guard self.channelGeneration == channelGeneration,
              self.socketGenerationState.retire(socketGeneration)
        else { return }
        // The channel actor reconnects in place, so channelGeneration alone cannot
        // distinguish delayed work decoded before this socket loss. Revoke those
        // invoke leases before runtime cleanup; new events receive the fresh epoch.
        let invalidatedAdmissionGeneration = self.admissionGeneration
        self.admissionGeneration &+= 1
        let activeInvokes = self.activeInvokes.cancel(
            admissionGeneration: invalidatedAdmissionGeneration)
        let onRouteInvalidated = self.onRouteInvalidated
        let onDisconnected = self.onDisconnected
        // The underlying channel can auto-reconnect; resetting state here ensures we surface a fresh
        // onConnected callback once a new snapshot arrives after reconnect.
        self.resetConnectionState()
        // Transport reconnect must not wait on owner callbacks that can suspend
        // indefinitely. The lifecycle barrier still gates readiness and invokes.
        _ = self.enqueueLifecycleCallback(
            immediate: {
                // Release held input before waiting for a connected callback that
                // may already be suspended in owner code.
                await onRouteInvalidated?()
            },
            final: {
                // This cleanup runs after all older lifecycle callbacks, so they
                // cannot resume later and restore a disconnected route.
                await onDisconnected?(reason)
                await self.awaitActiveInvokes(activeInvokes)
            })
    }

    private func notifyConnectedIfNeeded(admissionGeneration: UInt64) async {
        guard admissionGeneration == self.admissionGeneration else { return }
        if self.hasNotifiedConnected {
            // The snapshot delivery task can enqueue the callback before connect()
            // reaches this method. Join that callback so connect never returns early.
            let lifecycleCallback = self.lifecycleCallbackBarrier
            if !self.isExecutingLifecycleCallback() {
                await lifecycleCallback?.task.value
            }
            return
        }
        self.hasNotifiedConnected = true
        if self.hasEverConnected {
            self.broadcastServerEvent(
                EventFrame(type: "event", event: "seqGap", payload: nil, seq: nil, stateversion: nil))
        }
        self.hasEverConnected = true
        guard let onConnected = self.onConnected else { return }
        let lifecycleCallback = self.enqueueLifecycleCallback(final: onConnected)
        // A lifecycle callback may deliberately disconnect or replace its route.
        // Queue the successor callback behind it, but never make it await itself.
        if !self.isExecutingLifecycleCallback() {
            await lifecycleCallback.task.value
        }
    }

    private func normalizePluginSurfaceUrls(_ raw: [String: AnyCodable]?) -> [String: String] {
        raw?.compactMapValues { value in
            GatewayPluginSurfaceURL.canonicalize(raw: value.value as? String, against: self.activeURL)
        } ?? [:]
    }

    private func pluginSurfaceRefreshMethod() -> String? {
        switch self.connectOptions?.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "node": "node.pluginSurface.refresh"
        case "operator": "plugin.surface.refresh"
        default: nil
        }
    }

    private func requestPluginSurfaceRefresh(
        channel: GatewayChannelActor,
        channelGeneration: UInt64,
        admissionGeneration: UInt64,
        method: String,
        surface: String,
        observedURL: String?) async -> String?
    {
        do {
            // Waiters own independent deadlines around this shared request. Zero
            // leaves its lifetime unbounded; the last waiter cancels channel work.
            var params = ["surface": AnyCodable(surface)]
            if let observedURL {
                // The gateway compares capability tokens, not hosts, because
                // native clients rewrite loopback surface URLs for remote access.
                params["observedUrl"] = AnyCodable(observedURL)
            }
            let data = try await channel.request(
                method: method,
                params: params,
                timeoutMs: 0)
            let decoded = try decoder.decode(PluginSurfaceRefreshResponse.self, from: data)
            let urls = self.normalizePluginSurfaceUrls(decoded.pluginSurfaceUrls)
            guard let refreshed = urls[surface] else { return nil }
            guard self.channel === channel,
                  self.channelGeneration == channelGeneration,
                  self.admissionGeneration == admissionGeneration
            else { return nil }
            if self.pluginSurfaceUrls[surface] != observedURL {
                return self.pluginSurfaceUrls[surface]
            }
            self.pluginSurfaceUrls[surface] = refreshed
            return refreshed
        } catch {
            self.logger.debug("\(method, privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    private func handleEvent(
        _ evt: EventFrame,
        channel: GatewayChannelActor,
        channelGeneration: UInt64,
        admissionGeneration: UInt64,
        socketGeneration: UInt64) async
    {
        self.broadcastServerEvent(evt)
        if evt.event == "node.invoke.input" {
            guard let payload = evt.payload, let onInvokeInput else { return }
            do {
                let input: NodeInvokeInputEvent = try self.decodeEventPayload(from: payload)
                await onInvokeInput(input)
            } catch {
                self.logger.error("node invoke input decode failed: \(error.localizedDescription, privacy: .public)")
            }
            return
        }
        if evt.event == "node.invoke.cancel" {
            guard let payload = evt.payload else { return }
            do {
                let cancel: NodeInvokeCancelEvent = try self.decodeEventPayload(from: payload)
                self.activeInvokes.cancel(
                    requestID: cancel.invokeid,
                    admissionGeneration: admissionGeneration)
                await self.onInvokeCancel?(cancel.invokeid)
            } catch {
                self.logger.error("node invoke cancel decode failed: \(error.localizedDescription, privacy: .public)")
            }
            return
        }
        guard evt.event == "node.invoke.request" else { return }
        guard let payload = evt.payload else { return }
        do {
            let request: NodeInvokeRequestPayload = try self.decodeEventPayload(from: payload)
            guard let onInvoke else { return }
            let route = GatewayNodeSessionRoute(
                channelGeneration: channelGeneration,
                admissionGeneration: admissionGeneration,
                socketGeneration: socketGeneration)
            let receiptScope = self.computerInvokeReceiptScope()
            // Register before returning to receive: a following cancel must retire
            // this request even while its detached timeout/receipt work is queued.
            let invokeID = self.activeInvokes.register(
                requestID: request.id,
                command: request.command,
                admissionGeneration: admissionGeneration)
            // GatewayChannel waits for push handling before it rearms receive. Run device work
            // separately so a long invoke cannot starve heartbeats or later node requests.
            Task.detached { [weak self] in
                await self?.handleInvokeRequest(
                    request: request,
                    invokeID: invokeID,
                    onInvoke: onInvoke,
                    route: route,
                    receiptScope: receiptScope,
                    channel: channel,
                    socketGeneration: socketGeneration)
            }
        } catch {
            self.logger.error("node invoke decode failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func handleInvokeRequest(
        request: NodeInvokeRequestPayload,
        invokeID: UUID?,
        onInvoke: @escaping @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse,
        route: GatewayNodeSessionRoute,
        receiptScope: String,
        channel: GatewayChannelActor,
        socketGeneration: UInt64) async
    {
        defer {
            self.activeInvokes.discardPending(invokeID)
        }
        guard self.isCurrentRoute(route),
              self.channel === channel
        else { return }
        // Lifecycle cleanup gates owner readiness. Reject while it is suspended instead of
        // holding the Gateway request until timeout; the replacement route stays fail-closed.
        if self.lifecycleCallbackBarrier != nil {
            self.logger.info("node invoke rejected during lifecycle transition id=\(request.id, privacy: .public)")
            await self.sendInvokeResult(
                request: request,
                response: BridgeInvokeResponse(
                    id: request.id,
                    ok: false,
                    error: OpenClawNodeError(
                        code: .notReady,
                        message: "Node lifecycle transition in progress")),
                channel: channel,
                socketGeneration: socketGeneration)
            return
        }
        let bridgeRequest = BridgeInvokeRequest(
            id: request.id,
            command: request.command,
            paramsJSON: request.paramsJSON,
            nodeId: request.nodeId,
            sessionKey: request.sessionKey,
            timeoutMs: request.timeoutMs,
            idempotencyKey: request.idempotencyKey)
        let routeBoundInvoke: @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse = { [weak self] req in
            guard let self else {
                return Self.staleRouteInvokeResponse(requestId: req.id)
            }
            return await self.invokeIfCurrentRoute(
                req,
                invokeID: invokeID,
                expectedRoute: route,
                onInvoke: onInvoke)
        }
        let response = await invokeWithComputerReceipt(
            requestPayload: request,
            request: bridgeRequest,
            timeoutMs: request.timeoutMs,
            receiptScope: receiptScope,
            onInvoke: routeBoundInvoke)
        // Invoke output belongs to the requesting channel. A target switch while the device
        // command is running must discard it instead of disclosing it to the replacement.
        guard self.isCurrentRoute(route),
              self.channel === channel
        else { return }
        await self.sendInvokeResult(
            request: request,
            response: response,
            channel: channel,
            socketGeneration: socketGeneration)
    }

    private func invokeIfCurrentRoute(
        _ request: BridgeInvokeRequest,
        invokeID: UUID?,
        expectedRoute: GatewayNodeSessionRoute,
        onInvoke: @escaping @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse) async
        -> BridgeInvokeResponse
    {
        guard self.isCurrentRoute(expectedRoute),
              self.channel != nil
        else { return Self.staleRouteInvokeResponse(requestId: request.id) }
        guard let invokeID else {
            return await onInvoke(request)
        }
        guard let task = self.activeInvokes.start(id: invokeID, makeTask: {
            Task { await onInvoke(request) }
        }) else {
            return BridgeInvokeResponse(
                id: request.id,
                ok: false,
                error: OpenClawNodeError(code: .unavailable, message: "node invoke cancelled"))
        }
        let response = await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
        self.activeInvokes.finish(invokeID)
        return response
    }

    private func isCurrentRoute(_ route: GatewayNodeSessionRoute) -> Bool {
        route.channelGeneration == self.channelGeneration &&
            route.admissionGeneration == self.admissionGeneration
    }

    #if DEBUG
    // periphery:ignore - package tests observe admission rollover without exposing mutable state.
    func _test_admissionGeneration() -> UInt64 {
        self.admissionGeneration
    }

    // periphery:ignore - package tests drive the private connection callback deterministically.
    func _test_notifyConnectedIfNeeded(admissionGeneration: UInt64) async {
        await self.notifyConnectedIfNeeded(admissionGeneration: admissionGeneration)
    }

    // periphery:ignore - package tests inject gateway pushes without a live socket.
    func _test_handlePush(_ push: GatewayPush, socketGeneration: UInt64) async {
        if case let .snapshot(snapshot) = push {
            self.admitSnapshot(
                snapshot, channelGeneration: self.channelGeneration, socketGeneration: socketGeneration)
        }
        await self.handlePush(
            push,
            channelGeneration: self.channelGeneration,
            socketGeneration: socketGeneration)
    }

    // periphery:ignore - package tests inject socket retirement without a live channel.
    func _test_handleChannelDisconnected(_ reason: String, socketGeneration: UInt64) async {
        await self.handleChannelDisconnected(
            reason,
            channelGeneration: self.channelGeneration,
            socketGeneration: socketGeneration)
    }

    // periphery:ignore - package tests wait for asynchronous lifecycle cleanup before replacement traffic.
    func _test_waitForLifecycleCallbacks() async {
        while let barrier = self.lifecycleCallbackBarrier {
            await barrier.task.value
        }
    }

    // periphery:ignore - package tests verify event stream filtering without a live gateway.
    @discardableResult
    func _test_broadcastServerEvent(_ event: EventFrame) -> [Int] {
        self.broadcastServerEvent(event)
        return self.serverEventSubscribers.values.map(\.droppedCount).sorted()
    }

    #endif

    private func awaitActiveInvokes(_ invokes: [GatewayNodeInvocationRegistry.Cleanup]) async {
        for invoke in invokes {
            _ = await invoke.task.value
            self.activeInvokes.finish(invoke.id)
        }
    }

    private static func staleRouteInvokeResponse(requestId: String) -> BridgeInvokeResponse {
        BridgeInvokeResponse(
            id: requestId,
            ok: false,
            error: OpenClawNodeError(
                code: .unavailable,
                message: self.staleRouteInvokeMessage))
    }

    private func invokeWithComputerReceipt(
        requestPayload: NodeInvokeRequestPayload,
        request: BridgeInvokeRequest,
        timeoutMs: Int?,
        receiptScope: String,
        onInvoke: @escaping @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse,
        retryStaleJoinedReceipt: Bool = true) async
        -> BridgeInvokeResponse
    {
        let idempotencyKey = requestPayload.idempotencyKey?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard requestPayload.command == "computer.act", !idempotencyKey.isEmpty else {
            return await Self.invokeWithTimeout(
                request: request,
                timeoutMs: timeoutMs,
                onInvoke: onInvoke)
        }

        let receiptKey = ComputerInvokeReceiptKey(
            receiptScope: receiptScope,
            idempotencyKey: idempotencyKey)
        let fingerprint = Self.computerInvokeFingerprint(requestPayload)
        if let receipt = computerInvokeReceipts[receiptKey] {
            guard receipt.fingerprint == fingerprint else {
                return BridgeInvokeResponse(
                    id: request.id,
                    ok: false,
                    error: OpenClawNodeError(
                        code: .invalidRequest,
                        message: "INVALID_REQUEST: computer.act idempotency key reused with different parameters"))
            }
            #if DEBUG
            self.computerInvokeReceiptJoinCounts[receipt.id, default: 0] += 1
            let waiters = self.computerInvokeReceiptJoinWaiters
            self.computerInvokeReceiptJoinWaiters.removeAll()
            for waiter in waiters {
                waiter.resume()
            }
            #endif
            let response = await receipt.task.value
            self.discardRetryableComputerInvokeReceipt(
                key: receiptKey,
                receiptID: receipt.id,
                fingerprint: fingerprint,
                response: response)
            if retryStaleJoinedReceipt, Self.isStaleRouteInvokeResponse(response) {
                // A reconnect retry can join the old route's in-flight receipt.
                // Once that receipt proves it never dispatched, retry exactly once
                // with this request's route-bound invoke closure.
                return await self.invokeWithComputerReceipt(
                    requestPayload: requestPayload,
                    request: request,
                    timeoutMs: timeoutMs,
                    receiptScope: receiptScope,
                    onInvoke: onInvoke,
                    retryStaleJoinedReceipt: false)
            }
            return Self.rebindInvokeResponse(response, requestId: request.id)
        }

        guard self.makeComputerInvokeReceiptCapacity() else {
            return BridgeInvokeResponse(
                id: request.id,
                ok: false,
                error: OpenClawNodeError(
                    code: .unavailable,
                    message: "UNAVAILABLE: computer.act receipt capacity exhausted"))
        }

        let receiptID = UUID()
        let task = Task { [self] in
            await Self.invokeWithTimeout(
                request: request,
                timeoutMs: timeoutMs,
                onInvoke: onInvoke,
                onOperationSettled: { [weak self] in
                    await self?.markComputerInvokeOperationSettled(
                        key: receiptKey,
                        receiptID: receiptID,
                        fingerprint: fingerprint)
                })
        }
        self.computerInvokeReceipts[receiptKey] = ComputerInvokeReceipt(
            id: receiptID,
            fingerprint: fingerprint,
            task: task,
            operationSettled: false)
        self.computerInvokeReceiptOrder.append(receiptKey)
        let response = await task.value
        if Self.isStaleRouteInvokeResponse(response) {
            self.discardRetryableComputerInvokeReceipt(
                key: receiptKey,
                receiptID: receiptID,
                fingerprint: fingerprint,
                response: response)
        } else if self.computerInvokeReceipts[receiptKey]?.id == receiptID,
                  self.computerInvokeReceipts[receiptKey]?.fingerprint == fingerprint
        {
            self.computerInvokeReceipts[receiptKey]?.completed = true
        }
        return Self.rebindInvokeResponse(response, requestId: request.id)
    }

    #if DEBUG
    // periphery:ignore - package tests exercise receipt dedupe around the private invoke path.
    func invokeComputerWithReceiptForTesting(
        requestId: String,
        paramsJSON: String,
        idempotencyKey: String,
        receiptScope: String,
        timeoutMs: Int = 0,
        onInvoke: @escaping @Sendable (BridgeInvokeRequest) async -> BridgeInvokeResponse) async
        -> BridgeInvokeResponse
    {
        let payload = NodeInvokeRequestPayload(
            id: requestId,
            nodeId: "test-node",
            command: "computer.act",
            paramsJSON: paramsJSON,
            timeoutMs: timeoutMs,
            idempotencyKey: idempotencyKey)
        return await self.invokeWithComputerReceipt(
            requestPayload: payload,
            request: BridgeInvokeRequest(
                id: requestId,
                command: "computer.act",
                paramsJSON: paramsJSON,
                nodeId: "test-node"),
            timeoutMs: timeoutMs,
            receiptScope: receiptScope,
            onInvoke: onInvoke)
    }

    // Waits for recorded receipt joins without a test-side deadline.
    // periphery:ignore - package tests await receipt joining without exposing the receipt store.
    func waitForComputerReceiptJoinsForTesting(
        idempotencyKey: String,
        receiptScope: String,
        count: Int) async
    {
        while self
            .computerReceiptJoinCountForTesting(idempotencyKey: idempotencyKey, receiptScope: receiptScope) < count
        {
            await withCheckedContinuation { continuation in
                self.computerInvokeReceiptJoinWaiters.append(continuation)
            }
        }
    }

    // periphery:ignore - package tests assert receipt joining without exposing the receipt store.
    func computerReceiptJoinCountForTesting(
        idempotencyKey: String,
        receiptScope: String) -> Int
    {
        let receiptKey = ComputerInvokeReceiptKey(
            receiptScope: receiptScope,
            idempotencyKey: idempotencyKey)
        guard let receiptID = self.computerInvokeReceipts[receiptKey]?.id else { return 0 }
        return self.computerInvokeReceiptJoinCounts[receiptID] ?? 0
    }
    #endif

    private func computerInvokeReceiptScope() -> String {
        if let gatewayID = self.connectOptions?.deviceAuthGatewayID,
           !gatewayID.isEmpty
        {
            return "gateway:\(gatewayID)"
        }
        return "url:\(self.activeURL?.absoluteString ?? "unknown")"
    }

    private static func computerInvokeFingerprint(_ request: NodeInvokeRequestPayload) -> String {
        let value = [request.nodeId, request.command, request.paramsJSON ?? ""].joined(separator: "\u{0}")
        return SHA256.hash(data: Data(value.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }

    private static func rebindInvokeResponse(
        _ response: BridgeInvokeResponse,
        requestId: String) -> BridgeInvokeResponse
    {
        BridgeInvokeResponse(
            type: response.type,
            id: requestId,
            ok: response.ok,
            payload: response.payload,
            payloadJSON: response.payloadJSON,
            error: response.error)
    }

    private static func isStaleRouteInvokeResponse(_ response: BridgeInvokeResponse) -> Bool {
        response.ok == false &&
            response.error?.code == .unavailable &&
            response.error?.message == self.staleRouteInvokeMessage
    }

    private func discardRetryableComputerInvokeReceipt(
        key: ComputerInvokeReceiptKey,
        receiptID: UUID,
        fingerprint: String,
        response: BridgeInvokeResponse)
    {
        guard Self.isStaleRouteInvokeResponse(response),
              self.computerInvokeReceipts[key]?.id == receiptID,
              self.computerInvokeReceipts[key]?.fingerprint == fingerprint
        else { return }
        self.computerInvokeReceipts.removeValue(forKey: key)
        self.computerInvokeReceiptOrder.removeAll { $0 == key }
        #if DEBUG
        self.computerInvokeReceiptJoinCounts.removeValue(forKey: receiptID)
        #endif
    }

    private func markComputerInvokeOperationSettled(
        key: ComputerInvokeReceiptKey,
        receiptID: UUID,
        fingerprint: String)
    {
        guard self.computerInvokeReceipts[key]?.id == receiptID,
              self.computerInvokeReceipts[key]?.fingerprint == fingerprint
        else { return }
        self.computerInvokeReceipts[key]?.operationSettled = true
    }

    private func makeComputerInvokeReceiptCapacity() -> Bool {
        while self.computerInvokeReceipts.count >= Self.computerInvokeReceiptLimit {
            guard let completedIndex = computerInvokeReceiptOrder.firstIndex(where: { key in
                guard let receipt = self.computerInvokeReceipts[key] else { return false }
                return receipt.completed && receipt.operationSettled
            }) else { return false }
            let evictedKey = self.computerInvokeReceiptOrder.remove(at: completedIndex)
            let evictedReceipt = self.computerInvokeReceipts.removeValue(forKey: evictedKey)
            #if DEBUG
            if let receiptID = evictedReceipt?.id {
                self.computerInvokeReceiptJoinCounts.removeValue(forKey: receiptID)
            }
            #endif
        }
        return true
    }

    private func decodeEventPayload<T: Decodable>(from payload: OpenClawProtocol.AnyCodable) throws -> T {
        do {
            let data = try encoder.encode(payload)
            return try self.decoder.decode(T.self, from: data)
        } catch {
            if let raw = payload.value as? String, let data = raw.data(using: .utf8) {
                return try self.decoder.decode(T.self, from: data)
            }
            throw error
        }
    }

    private func sendInvokeResult(
        request: NodeInvokeRequestPayload,
        response: BridgeInvokeResponse,
        channel: GatewayChannelActor,
        socketGeneration: UInt64) async
    {
        var params: [String: AnyCodable] = [
            "id": AnyCodable(request.id),
            "nodeId": AnyCodable(request.nodeId),
            "ok": AnyCodable(response.ok),
        ]
        if let payloadJSON = response.payloadJSON {
            params["payloadJSON"] = AnyCodable(payloadJSON)
        }
        if let payload = response.payload {
            params["payload"] = payload
        }
        if let error = response.error {
            var fields: [String: Any] = ["code": error.code.rawValue, "message": error.message]
            // v2026.10.2 closes this object to code/message; opt in through the current hello.
            if self.serverCapabilities?.contains(.nodePermissionErrors) == true, let details = error.details {
                fields["details"] = ["capabilities": details.capabilities, "state": details.state.rawValue]
            }
            params["error"] = AnyCodable(fields)
        }
        do {
            try await channel.send(
                method: "node.invoke.result",
                params: params,
                ifCurrentConnectionGeneration: socketGeneration)
        } catch {
            self.logger.error(
                """
                node invoke result failed id=\(request.id, privacy: .public) \
                error=\(error.localizedDescription, privacy: .public)
                """)
        }
    }

    private func decodeParamsJSON(
        _ paramsJSON: String?) throws -> [String: AnyCodable]?
    {
        guard let paramsJSON, !paramsJSON.isEmpty else { return nil }
        return try self.decoder.decode([String: AnyCodable].self, from: Data(paramsJSON.utf8))
    }

    /// Delivers a subscription's snapshot through the same stream as live events, so consumers handle
    /// both one way. Dropped once the route it was read on is gone.
    public func deliverReplayedServerEvent(_ evt: EventFrame, ifCurrentRoute route: GatewayNodeSessionRoute) async {
        guard await self.currentRoute() == route else { return }
        self.broadcastServerEvent(evt)
    }

    private func broadcastServerEvent(_ evt: EventFrame) {
        for (id, subscriber) in self.serverEventSubscribers where subscriber.matches(evt) {
            switch subscriber.continuation.yield(evt) {
            case .dropped:
                if subscriber.signalsBufferGaps {
                    subscriber.continuation.yield(
                        EventFrame(type: "event", event: "seqGap", payload: nil, seq: nil, stateversion: nil))
                }
                // Only overflow mutates diagnostics; ordinary delivery does no logging work.
                if subscriber.droppedCount < Int.max {
                    self.serverEventSubscribers[id]?.droppedCount += 1
                }
                if subscriber.droppedCount == 0 {
                    self.logger.warning(
                        "server event subscriber buffer overflow; further drops counted until termination")
                }
            case .terminated:
                self.removeServerEventSubscriber(id)
            case .enqueued:
                break
            @unknown default:
                break
            }
        }
    }

    private func removeServerEventSubscriber(_ id: UUID) {
        guard let subscriber = self.serverEventSubscribers.removeValue(forKey: id),
              subscriber.droppedCount > 0 else { return }
        // At most two content-free records per subscriber: first drop and lifetime total.
        self.logger.warning("server event subscriber ended; dropped=\(subscriber.droppedCount, privacy: .public)")
    }
}
