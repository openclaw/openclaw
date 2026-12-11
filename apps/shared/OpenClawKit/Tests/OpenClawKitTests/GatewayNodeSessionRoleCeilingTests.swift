#if os(macOS) || os(iOS)
import Foundation
import Testing
@testable import OpenClawKit

struct GatewayNodeSessionRoleCeilingTests {
    @Test(.stateDirectoryIsolated)
    @MainActor
    func `operator hello keeps the role admin ceiling for the current route only`() async throws {
        let fixture = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [nil, nil, nil])
        defer { fixture.stop() }
        fixture.acceptedOperatorScopes = ["operator.read", "operator.write"]
        let gatewayID = "role-ceiling-\(UUID().uuidString)"
        let options = GatewayConnectOptions(
            role: "operator",
            scopes: ["operator.admin", "operator.read", "operator.write"],
            scopesAreExplicit: true,
            caps: [],
            commands: [],
            permissions: [:],
            clientId: "openclaw-ios",
            clientMode: "ui",
            clientDisplayName: "Role Ceiling Test",
            includeDeviceIdentity: true,
            allowStoredDeviceAuth: false,
            deviceAuthGatewayID: gatewayID)
        let gateway = GatewayNodeSession()

        fixture.advertisedRoleAllowsAdmin = false
        try await self.connect(gateway, fixture: fixture, options: options)
        let limited = try #require(await gateway.currentRoute(ifGatewayID: gatewayID))
        #expect(await gateway.currentOperatorScopes(ifCurrentRoute: limited) == ["operator.read", "operator.write"])
        #expect(await gateway.currentOperatorRoleAllowsAdmin(ifCurrentRoute: limited) == false)

        await gateway.disconnect()
        #expect(await gateway.currentOperatorRoleAllowsAdmin(ifCurrentRoute: limited) == nil)

        fixture.advertisedRoleAllowsAdmin = true
        try await self.connect(gateway, fixture: fixture, options: options)
        let allowed = try #require(await gateway.currentRoute(ifGatewayID: gatewayID))
        #expect(await gateway.currentOperatorRoleAllowsAdmin(ifCurrentRoute: allowed) == true)
        #expect(await gateway.currentOperatorRoleAllowsAdmin(ifCurrentRoute: limited) == nil)

        await gateway.disconnect()
        fixture.advertisedRoleAllowsAdmin = nil
        try await self.connect(gateway, fixture: fixture, options: options)
        let unknown = try #require(await gateway.currentRoute(ifGatewayID: gatewayID))
        #expect(await gateway.currentOperatorRoleAllowsAdmin(ifCurrentRoute: unknown) == nil)

        await gateway.disconnect()
    }

    private func connect(
        _ gateway: GatewayNodeSession,
        fixture: NativeGatewayWebSocketFixture,
        options: GatewayConnectOptions) async throws
    {
        try await gateway.connect(
            url: fixture.url(), credentials: .init(), connectOptions: options, sessionBox: nil,
            onConnected: {}, onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
    }
}
#endif
