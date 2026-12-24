import Foundation
import OpenClawKit
import Synchronization

/// This Mac's OpenClaw ID access to one claw, as recorded by its enrollment owner. Selecting
/// the claw is synchronous so a saved primary connection is recognized before any dial.
struct MacOpenClawIDOperatorEnrollment: Sendable {
    let id: UUID
    let hostname: String
    /// Loads the human key and its verification hook when a route starts.
    let credential: @Sendable () async throws -> MacOpenClawIDOperatorCredential
}

/// The in-process owner or member peer key for a claw, and how to re-verify the claw before a
/// dial. The key never leaves the app process, and the node transport never receives it.
struct MacOpenClawIDOperatorCredential: Sendable {
    let identity: OpenClawIDNodeIdentity
    /// Returns the server key and relay from a binding re-verified for this dial.
    let verifiedTarget: @Sendable () async throws -> (serverKey: String, relayURL: URL)
    /// Releases enrollment-owned resources (such as a trust store) after the route retires.
    let close: @Sendable () async -> Void
    var verifiedChannel: (@Sendable () async throws -> OpenClawIDV2Channel)?
    var signMembership: DashboardMembershipSigner?
}

/// One live operator route: the tunnel the primary Gateway connection uses directly, and the
/// loopback dashboard proxy the dashboard WebView reaches with a per-launch cookie.
struct MacOpenClawIDOperatorLive: Sendable {
    let generation: UInt64
    let logicalOrigin: URL
    let transport: GatewayConnection.OpenClawIDTransport
    let dashboardURL: URL
    let dashboardCookie: HTTPCookie
    var usesBrowserChannel: Bool {
        if case .browser = self.transport { return true }
        return false
    }

    /// For this device's own signed membership writes (Settings); never handed to the node worker.
    let tunnel: OpenClawIDNodeTunnel
}

/// Owns the Mac's chat and dashboard access to its OpenClaw ID claw over the human key.
@MainActor
final class MacOpenClawIDOperatorRoute {
    static let shared = MacOpenClawIDOperatorRoute { MacOpenClawIDDeviceStore.shared.operatorEnrollment() }

    /// Synchronous guard checked while a route is prepared and after it is published.
    private final class Authority: Sendable {
        private let current = Mutex(true)

        func revoke() {
            self.current.withLock { $0 = false }
        }

        func check() throws {
            try Task.checkCancellation()
            guard self.current.withLock({ $0 }) else { throw CancellationError() }
        }
    }

    private struct Resources: Sendable {
        let tunnel: OpenClawIDNodeTunnel
        let proxy: MacOpenClawIDDashboardProxy
        let credential: MacOpenClawIDOperatorCredential
    }

    /// The enrollment owner's current device; nil while this Mac has no OpenClaw ID claw.
    var enrollment: @MainActor () -> MacOpenClawIDOperatorEnrollment?
    private var generation: UInt64 = 0
    private var route: (
        enrollmentID: UUID,
        authority: Authority,
        signMembership: DashboardMembershipSigner?,
        task: Task<(MacOpenClawIDOperatorLive, Resources), Error>)?
    /// Read synchronously by dashboard URL derivation, which runs off the main actor.
    private nonisolated static let published = Mutex<(host: String, live: MacOpenClawIDOperatorLive)?>(nil)

    init(enrollment: @escaping @MainActor () -> MacOpenClawIDOperatorEnrollment? = { nil }) {
        self.enrollment = enrollment
    }

    /// The claw hostname whose primary Gateway connection this route serves, if enrolled.
    var hostname: String? {
        self.enrollment()?.hostname
    }

    /// Whether a configured Gateway URL is this Mac's OpenClaw ID claw.
    func serves(_ url: URL) -> Bool {
        guard let hostname = self.hostname, let host = url.host else { return false }
        return host.lowercased() == hostname.lowercased()
    }

    /// Starts or joins the route. A refused or retired route throws; the next call retries.
    func current() async throws -> MacOpenClawIDOperatorLive {
        guard let enrollment = self.enrollment() else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        if let route = self.route, route.enrollmentID != enrollment.id {
            self.stop()
        }
        if self.route == nil {
            self.generation &+= 1
            let generation = self.generation
            let authority = Authority()
            let invalidate: @Sendable () -> Void = { [weak self] in
                guard let self else { return }
                Task { @MainActor in await self.invalidated(authority) }
            }
            let task = Task {
                try await Self.prepare(
                    enrollment: enrollment, generation: generation, authority: authority, onInvalidated: invalidate)
            }
            self.route = (enrollment.id, authority, nil, task)
        }
        guard let route = self.route else { throw CancellationError() }
        do {
            let (live, resources) = try await route.task.value
            try route.authority.check()
            self.route?.signMembership = resources.credential.signMembership
            Self.published.withLock { $0 = (enrollment.hostname.lowercased(), live) }
            return live
        } catch {
            if self.route?.authority === route.authority { self.stop() }
            throw error
        }
    }

    func requireOwnerToolsRoute(enrollmentID: UUID, generation: UInt64, tunnel: OpenClawIDNodeTunnel) throws {
        guard let route = self.route, route.enrollmentID == enrollmentID, self.generation == generation,
              let live = Self.published.withLock({ $0?.live }), live.generation == generation,
              live.usesBrowserChannel, live.tunnel === tunnel else { throw CancellationError() }
        try route.authority.check()
    }

    func membershipSigner(for dashboardURL: URL) -> DashboardMembershipSigner? {
        guard let authority = self.route?.authority, let live = Self.published.withLock({ $0?.live }),
              live.usesBrowserChannel, live.dashboardURL == dashboardURL else { return nil }
        return { [weak self, weak tunnel = live.tunnel] statement in
            try authority.check()
            guard let self, let route = self.route, route.authority === authority,
                  self.enrollment()?.id == route.enrollmentID, tunnel?.isConnected == true,
                  let sign = route.signMembership else { throw CancellationError() }
            return try sign(statement)
        }
    }

    func didRefreshRoute(from previousID: UUID, to nextID: UUID) {
        guard self.route?.enrollmentID == previousID else { return }
        self.route?.enrollmentID = nextID
    }

    /// A tunnel or proxy failure retires only the route it belongs to, then re-resolves chat.
    private func invalidated(_ authority: Authority) async {
        guard self.route?.authority === authority else { return }
        self.stop()
        await GatewayEndpointStore.shared.refresh()
    }

    /// Retires the route; its tunnel, proxy and credential close in the background.
    func stop() {
        guard let route = self.route else { return }
        self.route = nil
        route.authority.revoke()
        route.task.cancel()
        Self.published.withLock { $0 = nil }
        Task {
            guard let (_, resources) = try? await route.task.value else { return }
            await resources.tunnel.shutdown()
            await resources.proxy.shutdown()
            await resources.credential.close()
        }
    }

    /// The dashboard proxy URL standing in for a Gateway URL on this route, with its cookie.
    typealias DashboardRoute = (url: URL, cookie: HTTPCookie, usesBrowserChannel: Bool)

    nonisolated static func dashboardRoute(for gatewayURL: URL) -> DashboardRoute? {
        self.published.withLock { published in
            guard let published, gatewayURL.host?.lowercased() == published.host else { return nil }
            return (published.live.dashboardURL, published.live.dashboardCookie, published.live.usesBrowserChannel)
        }
    }

    /// Checks the claw again before a live route redials. When its identity no longer holds, the route
    /// retires so its endpoint reports why. Before the route is live, `prepare` reports the error itself.
    nonisolated static func recheck<T: Sendable>(
        live: borrowing Mutex<Bool>,
        onInvalidated: @Sendable () -> Void,
        _ verify: @Sendable () async throws -> T) async throws -> T
    {
        do {
            return try await verify()
        } catch {
            if error is OpenClawIDRetirementError, live.withLock({ $0 }) { onInvalidated() }
            throw error
        }
    }

    private nonisolated static func prepare(
        enrollment: MacOpenClawIDOperatorEnrollment,
        generation: UInt64,
        authority: Authority,
        onInvalidated: @escaping @Sendable () -> Void) async throws
        -> (MacOpenClawIDOperatorLive, Resources)
    {
        let credential = try await enrollment.credential()
        do {
            let relayURL = try await credential.verifiedTarget().relayURL
            guard let origin = URL(string: "wss://\(enrollment.hostname)/") else {
                throw OpenClawIDNodeEnrollmentError.wrongHost
            }
            try authority.check()
            let endpoint = try await OpenClawIDNodeNativeEndpoint.bind(
                identity: credential.identity, relayURL: relayURL)
            let isLive = Mutex(false)
            let tunnel = if let verifiedChannel = credential.verifiedChannel {
                OpenClawIDNodeTunnel(
                    endpoint: endpoint,
                    verifiedChannel: {
                        try await Self.recheck(live: isLive, onInvalidated: onInvalidated, verifiedChannel)
                    },
                    relayURL: relayURL)
            } else {
                OpenClawIDNodeTunnel(
                    endpoint: endpoint,
                    verifiedServerKey: {
                        let refreshed = try await Self.recheck(
                            live: isLive, onInvalidated: onInvalidated, credential.verifiedTarget)
                        guard refreshed.relayURL == relayURL else {
                            onInvalidated()
                            throw OpenClawIDNodeTransportError.closed
                        }
                        return refreshed.serverKey
                    },
                    relayURL: relayURL)
            }
            do {
                if credential.verifiedChannel != nil { try await tunnel.authenticate() }
                try authority.check()
                let proxy = try await MacOpenClawIDDashboardProxy.start(
                    tunnel: tunnel, logicalOrigin: origin, onUnexpectedStop: onInvalidated)
                do {
                    try authority.check()
                } catch {
                    await proxy.shutdown()
                    throw error
                }
                let transport: GatewayConnection.OpenClawIDTransport = if credential.verifiedChannel != nil {
                    .browser(tunnel)
                } else {
                    .native(WebSocketSessionBox(session: OpenClawIDNodeWebSocketSession(
                        tunnel: tunnel, logicalOrigin: origin, role: .operator)))
                }
                let live = MacOpenClawIDOperatorLive(
                    generation: generation,
                    logicalOrigin: origin,
                    transport: transport,
                    dashboardURL: proxy.baseURL,
                    dashboardCookie: proxy.cookie,
                    tunnel: tunnel)
                isLive.withLock { $0 = true }
                return (live, Resources(tunnel: tunnel, proxy: proxy, credential: credential))
            } catch {
                await tunnel.shutdown()
                throw error
            }
        } catch {
            await credential.close()
            throw error
        }
    }
}
