import ConcurrencyExtras
import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@MainActor
struct BrowserTunnelStatusTests {
    @Test func `Connection follows the admitted browser tunnel without a native operator hello`() async throws {
        try await TestIsolation.withIsolatedState {
            let url = try #require(URL(string: "wss://claw.example.test/"))
            let endpoint = StatusEndpoint()
            let tunnel = try OpenClawIDNodeTunnel(
                endpoint: endpoint,
                relayURL: #require(URL(string: "https://relay.example.test/")),
                clock: .init(),
                requiresProof: true)
            {
                .init(serverKey: "server", admission: { _ in })
            }
            try await tunnel.authenticate()
            let revision = LockIsolated<UInt64>(1)
            let gateway = GatewayConnection(
                testEndpointProvider: {
                    .init(
                        config: (url, nil, nil),
                        routeAuthority: 1,
                        revision: 1,
                        openClawIDTransport: .browser(tunnel))
                },
                currentEndpointRevision: { revision.value })
            let control = ControlChannel(gateway: gateway, endpointRevision: { revision.value })
            await control.configure()
            let health = HealthStore(control: control)
            await health.refresh()
            #expect(health.lastError == nil)
            #expect(health.snapshot == nil)
            #expect(control.gatewayStatus == .connected)
            #expect(control.state == .disconnected)
            #expect(await gateway.captureServerLease() == nil)
            #expect(await gateway.configuredGatewayURL() == nil)
            await #expect(throws: GatewayConnection.BrowserOnly.self) {
                try await control.request(method: "health")
            }
            #expect(control.gatewayStatus == .connected)
            #expect(await endpoint.dials == 1)
            let success = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 5000)
            #expect(success == .ready(.init(authSource: nil)))
            #expect(await endpoint.dials == 2)
            await endpoint.rejectNextDial()
            let failure = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 5000)
            #expect(failure == .failed(OpenClawIDNodeTransportError.wrongRoute.localizedDescription))
            #expect(control.gatewayStatus == .disconnected)
            let restored = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 5000)
            #expect(restored == success)
            #expect(control.gatewayStatus == .connected)
            revision.setValue(2)
            #expect(control.gatewayStatus == .disconnected)
            await control.disconnect()
            await tunnel.shutdown()
        }
    }

    @Test func `Settings test passes when liveness verifies a changed server key`() async throws {
        let url = try #require(URL(string: "wss://claw.example.test/"))
        let endpoint = StatusEndpoint()
        let serverKey = LockIsolated("server")
        let revision = LockIsolated<UInt64>(1)
        let tunnel = try OpenClawIDNodeTunnel(
            endpoint: endpoint,
            relayURL: #require(URL(string: "https://relay.example.test/")),
            clock: .init(),
            requiresProof: true)
        {
            if serverKey.value == "reselected" { revision.setValue(2) }
            return .init(serverKey: serverKey.value, admission: { _ in })
        }
        try await tunnel.authenticate()
        let gateway = GatewayConnection(
            testEndpointProvider: {
                .init(config: (url, nil, nil), routeAuthority: 1, revision: 1, openClawIDTransport: .browser(tunnel))
            },
            currentEndpointRevision: { revision.value })
        serverKey.setValue("moved")
        let moved = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 5000)
        #expect(moved == .ready(.init(authSource: nil)))
        #expect(await endpoint.keys == ["server", "moved"])
        #expect(!tunnel.isConnected)
        serverKey.setValue("reselected")
        let stale = await RemoteGatewayProbe.probeGateway(connection: gateway, timeoutMs: 5000)
        #expect(stale == .failed(OpenClawIDNodeTransportError.closed.localizedDescription))
        #expect(await endpoint.keys == ["server", "moved", "reselected"])
        await tunnel.shutdown()
    }
}

/// Test connections answer keep-alives unless they override this.
extension OpenClawIDNodeConnection {
    func receivedDatagrams() async -> UInt64 {
        DispatchTime.now().uptimeNanoseconds
    }
}

private actor StatusEndpoint: OpenClawIDNodeEndpoint {
    private var reject = false
    private(set) var dials = 0
    private(set) var keys: [String] = []

    func rejectNextDial() {
        self.reject = true
    }

    func connect(serverKey: String, relayURL _: URL, alpn: Data) throws -> any OpenClawIDNodeConnection {
        #expect(alpn == Data("openclaw/tunnel/2".utf8))
        self.dials += 1
        self.keys.append(serverKey)
        if self.reject {
            self.reject = false
            throw OpenClawIDNodeTransportError.wrongRoute
        }
        return StatusConnection()
    }

    func relayStatus() -> [OpenClawIDNodeRelayStatus] {
        []
    }

    func shutdown() {}
}

private struct StatusConnection: OpenClawIDNodeConnection {
    func openBi() throws -> any OpenClawIDNodeStream {
        Issue.record("Status must not open a native application stream")
        throw OpenClawIDNodeTransportError.closed
    }

    func closed() async throws -> OpenClawIDNodeClose {
        try await Task.sleep(for: .seconds(3600))
        throw CancellationError()
    }

    func close(code _: Int64) {}
}
