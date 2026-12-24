import Foundation
import OpenClawKit
import Synchronization

/// Restart inputs select the existing enrollment and identity, never grant a dial.
struct MacNodeOpenClawIDTarget: Sendable {
    let hostname: String
    let enrollmentID: UUID
    let databaseURL: URL
    let identityStore: any OpenClawIDNodeIdentityStore
    let clawID: String?
    let discoveryOrigin: URL?

    init(
        hostname: String,
        enrollmentID: UUID,
        databaseURL: URL,
        identityStore: any OpenClawIDNodeIdentityStore,
        clawID: String? = nil,
        discoveryOrigin: URL? = nil)
    {
        self.hostname = hostname
        self.enrollmentID = enrollmentID
        self.databaseURL = databaseURL
        self.identityStore = identityStore
        self.clawID = clawID
        self.discoveryOrigin = discoveryOrigin
    }

    func restoreV2(in store: OpenClawIDNodeNativeTrustStore) async throws
        -> (clawID: String, origin: URL, credential: OpenClawIDV2Credential)?
    {
        guard self.clawID != nil || self.discoveryOrigin != nil else { return nil }
        guard let clawID, let discoveryOrigin else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        let credential = try await OpenClawIDV2Credential.restore(
            enrollmentID: self.enrollmentID,
            hostname: self.hostname,
            clawID: clawID,
            discoveryOrigin: discoveryOrigin,
            store: store)
        guard credential.isNode else { throw OpenClawIDNodeEnrollmentError.invalidIdentity }
        return (clawID, discoveryOrigin, credential)
    }

    func matches(_ other: Self) -> Bool {
        self.enrollmentID == other.enrollmentID && self.hostname == other.hostname &&
            self.clawID == other.clawID && self.discoveryOrigin == other.discoveryOrigin
    }
}

/// Synchronous guard shared with SQLite while the coordinator retires a route.
final class MacNodeOpenClawIDRouteAuthority: Sendable {
    private let current = Mutex(true)

    func revoke() {
        self.current.withLock { $0 = false }
    }

    func check() throws {
        try Task.checkCancellation()
        guard self.current.withLock({ $0 }) else { throw CancellationError() }
    }
}

/// Resources for one node route. The node coordinator owns their lifetime; operator
/// connections never receive this session or the node's identity.
final class MacNodeOpenClawIDTransport: Sendable {
    let logicalOrigin: URL
    let clawID: String
    let sessionBox: WebSocketSessionBox
    let workerGatewayURL: String
    private let tunnel: OpenClawIDNodeTunnel
    private let bridge: MacNodeOpenClawIDBridge
    private let trustStore: OpenClawIDNodeNativeTrustStore

    private init(
        logicalOrigin: URL,
        clawID: String,
        tunnel: OpenClawIDNodeTunnel,
        bridge: MacNodeOpenClawIDBridge,
        trustStore: OpenClawIDNodeNativeTrustStore)
    {
        self.logicalOrigin = logicalOrigin
        self.clawID = clawID
        self.trustStore = trustStore
        self.tunnel = tunnel
        self.bridge = bridge
        self.workerGatewayURL = bridge.gatewayURL
        self.sessionBox = WebSocketSessionBox(session: OpenClawIDNodeWebSocketSession(
            tunnel: tunnel, logicalOrigin: logicalOrigin))
    }

    static func prepare(
        selection: MacNodeOpenClawIDTarget,
        authority: MacNodeOpenClawIDRouteAuthority,
        onInvalidated: @escaping @Sendable () -> Void,
        onRetired: @escaping @Sendable (OpenClawIDNodeEnrollmentError) -> Void) async throws
        -> MacNodeOpenClawIDTransport
    {
        guard let origin = URL(string: "wss://\(selection.hostname)/") else {
            throw OpenClawIDNodeEnrollmentError.wrongHost
        }
        let store = OpenClawIDNodeNativeTrustStore(
            databaseURL: selection.databaseURL,
            enrollmentID: selection.enrollmentID,
            assertCurrent: { try authority.check() })
        do {
            let (clawID, tunnel) = try await self.prepareTunnel(
                selection: selection,
                trustStore: store,
                authority: authority,
                onInvalidated: onInvalidated,
                onRetired: onRetired)
            do {
                if selection.clawID != nil { try await tunnel.authenticate() }
                try authority.check()
                let bridge = try await MacNodeOpenClawIDBridge.start(
                    tunnel: tunnel,
                    logicalOrigin: origin,
                    onUnexpectedStop: onInvalidated)
                do {
                    try authority.check()
                } catch {
                    await bridge.shutdown()
                    throw error
                }
                return MacNodeOpenClawIDTransport(
                    logicalOrigin: origin,
                    clawID: clawID,
                    tunnel: tunnel,
                    bridge: bridge,
                    trustStore: store)
            } catch {
                await tunnel.shutdown()
                throw error
            }
        } catch {
            await store.close()
            throw error
        }
    }

    private static func prepareTunnel(
        selection: MacNodeOpenClawIDTarget,
        trustStore: OpenClawIDNodeNativeTrustStore,
        authority: MacNodeOpenClawIDRouteAuthority,
        onInvalidated: @escaping @Sendable () -> Void,
        onRetired: @escaping @Sendable (OpenClawIDNodeEnrollmentError) -> Void) async throws
        -> (String, OpenClawIDNodeTunnel)
    {
        let hostname = selection.hostname
        if let v2 = try await selection.restoreV2(in: trustStore) {
            try authority.check()
            let endpoint = try await OpenClawIDNodeNativeEndpoint.bind(
                identity: v2.credential.identity, relayURL: v2.credential.relayURL)
            let discovery = OpenClawIDDiscoveryAccount(origin: v2.origin)
            return (v2.clawID, self.makeV2Tunnel(
                endpoint: endpoint,
                relayURL: v2.credential.relayURL,
                authority: authority,
                verifiedChannel: {
                    try await v2.credential.resolveNodeChannel(
                        discovery: discovery, assertCurrent: { try authority.check() })
                },
                onRetired: onRetired))
        }
        guard let enrollment = try await trustStore.savedEnrollment(hostname: hostname),
              enrollment.enrollmentID == selection.enrollmentID
        else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        let identity = try await OpenClawIDNodeIdentity.loadOrCreate(store: selection.identityStore)
        let client = OpenClawIDNodeEnrollmentClient(trustStore: trustStore)
        let target: OpenClawIDNodeTrustTarget
        do {
            target = try await client.refresh(hostname: hostname, enrollment: enrollment, identity: identity)
        } catch OpenClawIDNodeEnrollmentError.ownerReset {
            onRetired(.ownerReset)
            throw OpenClawIDNodeEnrollmentError.ownerReset
        }
        try authority.check()
        let endpoint = try await OpenClawIDNodeNativeEndpoint.bind(identity: identity, relayURL: target.relayURL)
        let tunnel = self.makeTunnel(
            endpoint: endpoint,
            relayURL: target.relayURL,
            verifiedTarget: {
                let refreshed = try await client.refresh(hostname: hostname, enrollment: enrollment, identity: identity)
                return (refreshed.serverKey, refreshed.relayURL)
            },
            onInvalidated: onInvalidated,
            onOwnerReset: { onRetired(.ownerReset) })
        return (target.state.clawID, tunnel)
    }

    static func makeV2Tunnel(
        endpoint: any OpenClawIDNodeEndpoint,
        relayURL: URL,
        authority: MacNodeOpenClawIDRouteAuthority,
        verifiedChannel: @escaping @Sendable () async throws -> OpenClawIDV2Channel,
        onRetired: @escaping @Sendable (OpenClawIDNodeEnrollmentError) -> Void) -> OpenClawIDNodeTunnel
    {
        OpenClawIDNodeTunnel(
            endpoint: endpoint,
            verifiedChannel: {
                try authority.check()
                do {
                    let channel = try await verifiedChannel()
                    try authority.check()
                    return channel
                } catch let error as OpenClawIDNodeEnrollmentError {
                    try authority.check()
                    let reason: OpenClawIDNodeEnrollmentError
                    switch error {
                    case .ownerReset, .notAdmitted:
                        reason = error
                    case .discoveryRejected(403), .discoveryRejected(404), .discoveryRejected(410):
                        reason = .notAdmitted
                    default:
                        throw error
                    }
                    onRetired(reason)
                    throw reason
                } catch is URLError {
                    try authority.check()
                    throw OpenClawIDNodeEnrollmentError.unavailable
                }
            }, relayURL: relayURL)
    }

    static func makeTunnel(
        endpoint: any OpenClawIDNodeEndpoint,
        relayURL: URL,
        verifiedTarget: @escaping @Sendable () async throws -> (serverKey: String, relayURL: URL),
        onInvalidated: @escaping @Sendable () -> Void,
        onOwnerReset: @escaping @Sendable () -> Void = {}) -> OpenClawIDNodeTunnel
    {
        OpenClawIDNodeTunnel(
            endpoint: endpoint,
            verifiedServerKey: {
                let refreshed: (serverKey: String, relayURL: URL)
                do { refreshed = try await verifiedTarget() } catch {
                    if error as? OpenClawIDNodeEnrollmentError == .ownerReset { onOwnerReset() }
                    // The coordinator prepares again and stops there, instead of this tunnel redialing.
                    if case OpenClawIDRetirementError.retired = error { onInvalidated() }
                    throw error
                }
                // The endpoint and tunnel bind one relay; the coordinator must replace both.
                guard refreshed.relayURL == relayURL else {
                    onInvalidated()
                    throw OpenClawIDNodeTransportError.closed
                }
                return refreshed.serverKey
            }, relayURL: relayURL)
    }

    func shutdown() async {
        // Release upstream reads before draining the local bridge's accepted handlers.
        await self.tunnel.shutdown()
        await self.bridge.shutdown()
        await self.trustStore.close()
    }
}
