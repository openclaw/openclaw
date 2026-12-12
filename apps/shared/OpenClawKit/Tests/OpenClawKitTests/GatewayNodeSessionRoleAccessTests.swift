#if os(macOS) || os(iOS)
import Foundation
import Testing
@testable import OpenClawKit

struct GatewayNodeSessionRoleAccessTests {
    @Test(.stateDirectoryIsolated)
    @MainActor
    func `route access facts carry the role admin ceiling for the current connection only`() async throws {
        let fixture = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [nil, nil, nil])
        defer { fixture.stop() }
        fixture.acceptedOperatorScopes = ["operator.read", "operator.write"]
        let gatewayID = "role-access-\(UUID().uuidString)"
        let options = GatewayConnectOptions(
            role: "operator",
            scopes: ["operator.admin", "operator.read", "operator.write"],
            scopesAreExplicit: true,
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "openclaw-ios",
            clientMode: "ui",
            clientDisplayName: "Role Access Test",
            includeDeviceIdentity: true,
            allowStoredDeviceAuth: false,
            deviceAuthGatewayID: gatewayID)
        let gateway = GatewayNodeSession()

        fixture.advertisedRoleAllowsAdmin = false
        try await self.connect(gateway, fixture: fixture, options: options)
        let limited = try #require(await gateway.currentRoute(ifGatewayID: gatewayID))
        let limitedAccess = try #require(await gateway.currentReactionAccess(ifCurrentRoute: limited))
        #expect(limitedAccess.scopes == ["operator.read", "operator.write"])
        #expect(limitedAccess.roleAllowsAdmin == false)

        await gateway.disconnect()
        #expect(await gateway.currentReactionAccess(ifCurrentRoute: limited) == nil)

        fixture.advertisedRoleAllowsAdmin = true
        try await self.connect(gateway, fixture: fixture, options: options)
        let allowed = try #require(await gateway.currentRoute(ifGatewayID: gatewayID))
        #expect(await gateway.currentReactionAccess(ifCurrentRoute: allowed)?.roleAllowsAdmin == true)
        #expect(await gateway.currentReactionAccess(ifCurrentRoute: limited) == nil)

        await gateway.disconnect()
        fixture.advertisedRoleAllowsAdmin = nil
        try await self.connect(gateway, fixture: fixture, options: options)
        let unknown = try #require(await gateway.currentRoute(ifGatewayID: gatewayID))
        let unknownAccess = try #require(await gateway.currentReactionAccess(ifCurrentRoute: unknown))
        #expect(unknownAccess.roleAllowsAdmin == nil)

        await gateway.disconnect()
    }

    private func connect(
        _ gateway: GatewayNodeSession,
        fixture: NativeGatewayWebSocketFixture,
        options: GatewayConnectOptions) async throws
    {
        try await gateway.connect(
            url: fixture.url(),
            credentials: .init(),
            connectOptions: options,
            sessionBox: nil,
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
    }
}
#endif
