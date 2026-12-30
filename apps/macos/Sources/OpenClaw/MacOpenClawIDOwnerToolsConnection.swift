import Foundation
import OpenClawKit

@MainActor
struct MacOpenClawIDOwnerToolsConnection {
    private let client: GatewayChannelActor
    private let generation: UInt64
    private let checkRoute: @MainActor () throws -> Void

    static func withConnection<T>(
        endpoint: GatewayConnection.EndpointSnapshot,
        device: MacOpenClawIDDevice,
        checkRoute: @escaping @MainActor (UInt64, OpenClawIDNodeTunnel) throws -> Void,
        perform: @MainActor (Self) async throws -> T) async throws -> T
    {
        let origin = endpoint.config.url
        guard case let .browser(tunnel) = endpoint.openClawIDTransport,
              let authority = endpoint.routeAuthority, endpoint.revision != nil,
              origin.host == device.hostname, origin.absoluteString == "wss://\(device.hostname)/"
        else {
            throw OpenClawIDNodeEnrollmentError.wrongHost
        }
        try Task.checkCancellation()
        try checkRoute(authority, tunnel)
        try await tunnel.authenticate()
        let check: @MainActor () throws -> Void = {
            try Task.checkCancellation()
            guard tunnel.isConnected else { throw OpenClawIDNodeTransportError.closed }
            try checkRoute(authority, tunnel)
        }
        try check()
        let session = OpenClawIDNodeWebSocketSession(tunnel: tunnel, logicalOrigin: origin, role: .operator)
        let client = GatewayChannelActor(
            url: origin,
            token: nil,
            session: WebSocketSessionBox(session: session),
            connectOptions: GatewayConnectOptions(
                role: "operator",
                scopes: ["operator.admin"],
                scopesAreExplicit: true,
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-macos",
                clientMode: "ui",
                clientDisplayName: InstanceIdentity.displayName,
                allowStoredDeviceAuth: false))
        do {
            let generation = try await client.connectOnce()
            try check()
            let result = try await perform(Self(client: client, generation: generation, checkRoute: check))
            await client.shutdown()
            return result
        } catch {
            await client.shutdown()
            throw error
        }
    }

    func request(_ method: String, params: [String: AnyCodable]) async throws -> Data {
        guard method == "openclawId.membership" else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        try self.checkRoute()
        let data = try await self.client.request(
            method: method, params: params, ifCurrentConnectionGeneration: self.generation)
        try self.checkRoute()
        return data
    }
}
