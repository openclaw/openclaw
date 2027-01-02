import Foundation
import Network
import os
import Testing
@testable import OpenClaw
@testable import OpenClawKit

@Suite(.serialized) struct GatewayConnectionSecurityTests {
    @MainActor
    private func waitUntil(
        timeout: Duration = .seconds(3),
        _ condition: @MainActor () -> Bool) async
    {
        let deadline = ContinuousClock().now.advanced(by: timeout)
        while !condition(), ContinuousClock().now < deadline {
            await Task.yield()
        }
    }

    @MainActor
    private func makeController() -> GatewayConnectionController {
        GatewayConnectionController(appModel: NodeAppModel(), startDiscovery: false)
    }

    @MainActor
    private func ordinaryIngress() -> (GatewayIngressController, OSAllocatedUnfairLock<Int>) {
        let probeCalls = OSAllocatedUnfairLock(initialState: 0)
        let ingress = GatewayIngressController(
            persistence: .init(
                load: { _ in nil },
                save: { _, _ in true },
                delete: { _ in true }),
            requestFactory: { _ in
                { request, _ in
                    probeCalls.withLock { $0 += 1 }
                    guard let url = request.url,
                          let response = HTTPURLResponse(
                              url: url, statusCode: 200, httpVersion: nil, headerFields: nil)
                    else { throw URLError(.badURL) }
                    return (Data(), response)
                }
            },
            profiles: { [] },
            saveProfileOrigin: { _, _ in true },
            retireTransports: { _ in })
        return (ingress, probeCalls)
    }

    private func makeDiscoveredGateway(
        stableID: String,
        lanHost: String?,
        tailnetDns: String?,
        gatewayPort: Int?,
        fingerprint: String?,
        tlsEnabled: Bool = true) -> GatewayDiscoveryModel.DiscoveredGateway
    {
        let endpoint: NWEndpoint = .service(name: "Test", type: "_openclaw-gw._tcp", domain: "local.", interface: nil)
        return GatewayDiscoveryModel.DiscoveredGateway(
            name: "Test",
            endpoint: endpoint,
            stableID: stableID,
            debugID: "debug",
            lanHost: lanHost,
            tailnetDns: tailnetDns,
            gatewayPort: gatewayPort,
            tlsEnabled: tlsEnabled,
            tlsFingerprintSha256: fingerprint,
            cliPath: nil)
    }

    private func clearTLSFingerprint(stableID: String) {
        GatewayTLSStore.clearFingerprint(stableID: stableID)
    }

    @Test @MainActor func `discovered gateway availability requires advertised TLS or a stored pin`() {
        let unpinnedID = "test|\(UUID().uuidString)"
        let pinnedID = "test|\(UUID().uuidString)"
        defer {
            clearTLSFingerprint(stableID: unpinnedID)
            clearTLSFingerprint(stableID: pinnedID)
        }
        self.clearTLSFingerprint(stableID: unpinnedID)
        self.clearTLSFingerprint(stableID: pinnedID)

        let controller = self.makeController()
        let unavailable = self.makeDiscoveredGateway(
            stableID: unpinnedID,
            lanHost: "gateway.local",
            tailnetDns: nil,
            gatewayPort: 18789,
            fingerprint: "untrusted-txt-fingerprint",
            tlsEnabled: false)
        let advertisedTLS = self.makeDiscoveredGateway(
            stableID: unpinnedID,
            lanHost: "gateway.local",
            tailnetDns: nil,
            gatewayPort: 18789,
            fingerprint: nil)
        let pinned = self.makeDiscoveredGateway(
            stableID: pinnedID,
            lanHost: "gateway.local",
            tailnetDns: nil,
            gatewayPort: 18789,
            fingerprint: nil,
            tlsEnabled: false)

        #expect(controller.discoveredGatewayConnectionAvailability(unavailable) == .secureTransportRequired)
        #expect(controller.discoveredGatewayConnectionAvailability(unavailable).canConnect == false)
        #expect(controller.discoveredGatewayConnectionAvailability(unavailable).guidanceText?
            .contains("trusted private-LAN") == true)
        #expect(controller.discoveredGatewayConnectionAvailability(advertisedTLS) == .available)

        GatewayTLSStore.saveFingerprint("stored-pin", stableID: pinnedID)
        #expect(controller.discoveredGatewayConnectionAvailability(pinned) == .available)
    }

    @Test @MainActor func `blocked discovered gateway does no connection work`() async {
        let stableID = "test|\(UUID().uuidString)"
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)
        let tcpCalls = OSAllocatedUnfairLock(initialState: 0)
        let tlsCalls = OSAllocatedUnfairLock(initialState: 0)
        let resolverCalls = OSAllocatedUnfairLock(initialState: 0)
        let appModel = NodeAppModel()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in
                tcpCalls.withLock { $0 += 1 }
                return .reachable
            },
            tlsFingerprintProbe: { _ in
                tlsCalls.withLock { $0 += 1 }
                return .fingerprint("unexpected")
            },
            serviceEndpointResolver: { _ in
                resolverCalls.withLock { $0 += 1 }
                return (host: "unexpected.example", port: 443)
            })
        let gateway = self.makeDiscoveredGateway(
            stableID: stableID,
            lanHost: "untrusted-txt.example",
            tailnetDns: nil,
            gatewayPort: 18789,
            fingerprint: "untrusted-txt-fingerprint",
            tlsEnabled: false)

        let message = await controller.connectWithDiagnostics(gateway)

        #expect(message?.contains("Manual Setup") == true)
        #expect(resolverCalls.withLock { $0 } == 0)
        #expect(tcpCalls.withLock { $0 } == 0)
        #expect(tlsCalls.withLock { $0 } == 0)
        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.activeGatewayConnectConfig == nil)
    }

    @Test @MainActor func `quick setup prefers an eligible discovered gateway`() {
        let blockedID = "test|\(UUID().uuidString)"
        let eligibleID = "test|\(UUID().uuidString)"
        defer {
            clearTLSFingerprint(stableID: blockedID)
            clearTLSFingerprint(stableID: eligibleID)
        }
        self.clearTLSFingerprint(stableID: blockedID)
        self.clearTLSFingerprint(stableID: eligibleID)
        let controller = self.makeController()
        let blocked = self.makeDiscoveredGateway(
            stableID: blockedID,
            lanHost: nil,
            tailnetDns: nil,
            gatewayPort: nil,
            fingerprint: nil,
            tlsEnabled: false)
        let eligible = self.makeDiscoveredGateway(
            stableID: eligibleID,
            lanHost: nil,
            tailnetDns: nil,
            gatewayPort: nil,
            fingerprint: nil)
        controller._test_setGateways([blocked, eligible])

        #expect(controller.preferredDiscoveredGateway()?.stableID == eligibleID)
    }

    @Test @MainActor func `autoconnect requires stored pin for discovered gateways`() async {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let stableID = "test|\(UUID().uuidString)"
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)

        withUserDefaults([
            "gateway.autoconnect": true,
            "gateway.manual.enabled": false,
            "gateway.preferredStableID": nil,
            "gateway.lastDiscoveredStableID": stableID,
        ]) {
            let gateway = self.makeDiscoveredGateway(
                stableID: stableID,
                lanHost: "test.local",
                tailnetDns: nil,
                gatewayPort: 18789,
                fingerprint: nil)
            let controller = self.makeController()
            controller._test_setGateways([gateway])
            controller._test_triggerAutoConnect()

            #expect(controller._test_didAutoConnect() == false)
        }
    }

    @Test @MainActor func `manual connections force TLS for non loopback hosts`() {
        let controller = self.makeController()

        #expect(controller._test_resolveManualUseTLS(host: "gateway.example.com", useTLS: false) == true)
        #expect(controller._test_resolveManualUseTLS(host: "127.attacker.example", useTLS: false) == true)
        #expect(controller._test_resolveManualUseTLS(host: "gateway.ts.net", useTLS: false) == true)
        #expect(controller._test_resolveManualUseTLS(host: "100.64.0.9", useTLS: false) == true)

        #expect(controller._test_resolveManualUseTLS(host: "localhost", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "127.0.0.1", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "::1", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "[::1]", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "::ffff:127.0.0.1", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "0.0.0.0", useTLS: false) == false)
    }

    @Test @MainActor func `manual transport presentation shows effective remote security`() {
        let presentation = GatewayConnectionController.manualTransportPresentation(
            host: "gateway.example.com",
            requestedTLS: false)

        #expect(presentation.requiresTLS)
        #expect(presentation.effectiveTLS)
        #expect(presentation.helperText == "Secure connection is required for this host.")
    }

    @Test @MainActor func `manual transport presentation allows unencrypted private LAN`() {
        let presentation = GatewayConnectionController.manualTransportPresentation(
            host: "192.168.1.20",
            requestedTLS: false)

        #expect(!presentation.requiresTLS)
        #expect(!presentation.effectiveTLS)
        #expect(presentation.helperText == "Use only on a trusted private network.")
    }

    @Test @MainActor func `manual transport presentation does not repeat selected private LAN TLS state`() {
        let presentation = GatewayConnectionController.manualTransportPresentation(
            host: "192.168.1.20",
            requestedTLS: true)

        #expect(!presentation.requiresTLS)
        #expect(presentation.effectiveTLS)
        #expect(presentation.helperText == nil)
    }

    @Test @MainActor func `manual host validation explains URL schemes`() {
        for host in ["https://gateway.example.com", "wss://192.168.1.20", " WSS://device.sample.ts.net "] {
            #expect(
                GatewayConnectionController.manualHostValidationMessage(host: host)
                    == "Enter the host without https:// or wss://.")
        }
    }

    @Test @MainActor func `manual host validation rejects hosts that cannot form a gateway URL`() {
        #expect(
            GatewayConnectionController.manualHostValidationMessage(host: "gateway.example.com:8443")
                == "Enter only a host name or IP address.")
    }

    @Test @MainActor func `manual host validation accepts dialable hosts`() {
        for host in ["", "gateway.example.com", "openclaw.local", "192.168.1.20", "[fd00::1]", "localhost"] {
            #expect(GatewayConnectionController.manualHostValidationMessage(host: host) == nil)
        }
    }

    @Test @MainActor func `manual connections allow private lan plaintext`() {
        let controller = self.makeController()

        #expect(controller._test_resolveManualUseTLS(host: "openclaw.local", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "192.168.1.20", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "10.0.0.5", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "172.16.1.5", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "169.254.1.5", useTLS: false) == false)
        #expect(controller._test_resolveManualUseTLS(host: "fd00::1", useTLS: false) == false)
    }

    @Test @MainActor func `manual default port uses 443 only for tailnet TLS hosts`() {
        let controller = self.makeController()

        #expect(controller._test_resolveManualPort(host: "gateway.example.com", port: 0, useTLS: true) == 18789)
        #expect(controller._test_resolveManualPort(host: "device.sample.ts.net", port: 0, useTLS: true) == 443)
        #expect(controller._test_resolveManualPort(host: "device.sample.ts.net.", port: 0, useTLS: true) == 443)
        #expect(controller._test_resolveManualPort(host: "device.sample.ts.net", port: 18789, useTLS: true) == 18789)
    }

    @Test @MainActor func `setup route selection falls back to reachable tailnet endpoint`() async {
        let probes = OSAllocatedUnfairLock(initialState: [(String, Int)]())
        let controller = GatewayConnectionController(
            appModel: NodeAppModel(),
            startDiscovery: false,
            tcpReachabilityProbe: { host, port, _, _ in
                probes.withLock { $0.append((host, port)) }
                return host.hasSuffix(".ts.net") ? .reachable : .unreachable
            })
        let link = GatewayConnectDeepLink(
            host: "192.168.139.3",
            port: 18789,
            tls: false,
            bootstrapToken: "boot",
            token: nil,
            password: nil,
            fallbackEndpoints: [
                .init(host: "clawmac.tail.ts.net", port: 8443, tls: true),
            ])

        let selected = await controller.selectReachableSetupLink(link)

        #expect(selected.host == "clawmac.tail.ts.net")
        #expect(selected.port == 8443)
        #expect(selected.tls)
        #expect(selected.bootstrapToken == "boot")
        #expect(probes.withLock { $0.map(\.0) } == ["192.168.139.3", "clawmac.tail.ts.net"])
    }

    @Test @MainActor func `setup route selection keeps legacy endpoint when every probe fails`() async {
        let controller = GatewayConnectionController(
            appModel: NodeAppModel(),
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .unreachable })
        let link = GatewayConnectDeepLink(
            host: "192.168.139.3",
            port: 18789,
            tls: false,
            bootstrapToken: "boot",
            token: nil,
            password: nil,
            fallbackEndpoints: [
                .init(host: "clawmac.tail.ts.net", port: 8443, tls: true),
            ])

        #expect(await controller.selectReachableSetupLink(link) == link)
    }

    @Test @MainActor func `manual TLS preflight reads a saved pin once`() async throws {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let host = "127.0.0.1"
        let port = 29482
        let stableID = "manual|\(host)|\(port)"
        let fingerprint = String(repeating: "ab", count: 32)
        defer { clearTLSFingerprint(stableID: stableID) }
        try #require(GatewayTLSStore.replaceFingerprint(fingerprint, stableID: stableID))

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let (ingress, _) = self.ordinaryIngress()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            ingress: ingress)
        let keychainCalls = OSAllocatedUnfairLock(initialState: (reads: 0, deletes: 0))
        let operations = GatewayTLSKeychainOperations(
            copyMatching: { query, result in
                keychainCalls.withLock { $0.reads += 1 }
                return GatewayTLSKeychainOperations.live.copyMatching(query, result)
            },
            add: GatewayTLSKeychainOperations.live.add,
            update: GatewayTLSKeychainOperations.live.update,
            delete: { query in
                keychainCalls.withLock { $0.deletes += 1 }
                return GatewayTLSKeychainOperations.live.delete(query)
            })

        let result = await GatewayTLSStore.$keychainOperations.withValue(operations) {
            await controller.connectManual(host: host, port: port, useTLS: true)
        }
        let calls = keychainCalls.withLock { $0 }
        print("manual TLS preflight: reads=\(calls.reads) deletes=\(calls.deletes)")
        #expect(calls.reads == 1)
        await controller.pendingAutoConnectTask?.value

        #expect(result == .accepted)
        #expect(controller.pendingTrustPrompt == nil)
        let config = try #require(appModel.activeGatewayConnectConfig)
        #expect(config.tls?.expectedFingerprint == fingerprint)
        #expect(config.stableID == stableID)
    }

    @Test @MainActor func `manual first use TLS probe shows trust prompt after fingerprint capture`() async {
        let host = "gateway-\(UUID().uuidString).example.com"
        let port = 18789
        let stableID = "manual|\(host.lowercased())|\(port)"
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)

        let appModel = NodeAppModel()
        let probeState = DisplayStateRecorder()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in
                await probeState.record(GatewayStatusBuilder.build(appModel: appModel))
                return .fingerprint("abc123")
            })

        await controller.connectManual(host: host, port: port, useTLS: true)

        #expect(controller.pendingTrustPrompt?.fingerprintSha256 == "abc123")
        #expect(controller.pendingTrustPrompt?.host == host)
        #expect(controller.pendingTrustPrompt?.port == port)
        #expect(appModel.gatewayConnectionProgress == .awaitingTrust)
        // Every status surface reads this: connecting while probing, attention while the user decides.
        #expect(probeState.states == [.connecting])
        #expect(GatewayStatusBuilder.build(appModel: appModel) == .error)
    }

    @Test(arguments: [false, true])
    @MainActor func `system-trusted first use TLS still requires trust prompt`(discovered: Bool) async {
        await withUserDefaults(["node.instanceId": "ios-security-test"]) {
            let host = "gateway-\(UUID().uuidString).example.com"
            let port = 443
            let stableID = discovered ? "discovered|\(host)" : "manual|\(host.lowercased())|\(port)"
            defer { clearTLSFingerprint(stableID: stableID) }
            self.clearTLSFingerprint(stableID: stableID)

            let appModel = NodeAppModel()
            defer { appModel.disconnectGateway() }
            let controller = GatewayConnectionController(
                appModel: appModel,
                startDiscovery: false,
                tcpReachabilityProbe: { _, _, _, _ in .reachable },
                tlsFingerprintProbe: { _ in .systemTrusted(fingerprint: "system-trusted") },
                serviceEndpointResolver: { _ in (host: host, port: port) })

            if discovered {
                let gateway = self.makeDiscoveredGateway(
                    stableID: stableID,
                    lanHost: nil,
                    tailnetDns: nil,
                    gatewayPort: nil,
                    fingerprint: nil)
                #expect(await controller.connectWithDiagnostics(gateway) == nil)
            } else {
                #expect(await controller.connectManual(host: host, port: port, useTLS: true) == .accepted)
            }

            #expect(controller.pendingTrustPrompt?.fingerprintSha256 == "system-trusted")
            #expect(controller.pendingTrustPrompt?.isManual == !discovered)
            #expect(appModel.activeGatewayConnectConfig == nil)
            #expect(GatewayTLSStore.loadFingerprint(stableID: stableID) == nil)
        }
    }

    @Test(arguments: [false, true])
    @MainActor func `system-trusted setup TLS connects without trust prompt`(pinSavedDuringProbe: Bool) async {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let link = GatewayConnectDeepLink(
            host: "gateway-\(UUID().uuidString).example.com",
            port: 443,
            tls: true,
            bootstrapToken: "bootstrap",
            token: nil,
            password: nil)
        let setupAuth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        defer { clearTLSFingerprint(stableID: setupAuth.targetStableID) }
        self.clearTLSFingerprint(stableID: setupAuth.targetStableID)

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let (ingress, probeCalls) = self.ordinaryIngress()
        let stableID = setupAuth.targetStableID
        let fingerprint = "setup-system-trusted"
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in
                if pinSavedDuringProbe {
                    GatewayTLSStore.saveFingerprint(fingerprint, stableID: stableID)
                }
                return .systemTrusted(fingerprint: fingerprint)
            },
            ingress: ingress)

        let result = await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: true,
            authOverride: setupAuth.manualAuthOverride)
        await controller.pendingAutoConnectTask?.value

        #expect(result == .accepted)
        #expect(probeCalls.withLock { $0 } > 0)
        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.activeGatewayConnectConfig?.tls?.required == true)
        let expectedFingerprint = pinSavedDuringProbe ? fingerprint : nil
        #expect(appModel.activeGatewayConnectConfig?.tls?.expectedFingerprint == expectedFingerprint)
        #expect(GatewayTLSStore.loadFingerprint(stableID: stableID) == expectedFingerprint)
    }

    @Test @MainActor func `setup TLS fingerprint connects after matching probe without prompt`() async throws {
        let fingerprint = String(repeating: "ab", count: 32)
        let link = GatewayConnectDeepLink(
            host: "gateway-\(UUID().uuidString).example.com",
            port: 443,
            tls: true,
            tlsFingerprintSha256: fingerprint,
            bootstrapToken: "bootstrap",
            token: nil,
            password: nil)
        let setupAuth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        let tlsProbeCalls = OSAllocatedUnfairLock(initialState: 0)
        let persistedFingerprint = OSAllocatedUnfairLock<(String, String)?>(initialState: nil)
        defer { clearTLSFingerprint(stableID: setupAuth.targetStableID) }
        self.clearTLSFingerprint(stableID: setupAuth.targetStableID)

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let (ingress, probeCalls) = self.ordinaryIngress()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in
                tlsProbeCalls.withLock { $0 += 1 }
                return .fingerprint(fingerprint)
            },
            persistTLSFingerprint: { fingerprint, stableID in
                persistedFingerprint.withLock { $0 = (fingerprint, stableID) }
                return true
            },
            ingress: ingress)

        let result = await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: link.tls,
            authOverride: setupAuth.manualAuthOverride)
        await self.waitUntil { !controller.hasPendingConnectionHandoff }

        #expect(result == .accepted)
        #expect(probeCalls.withLock { $0 } > 0)
        #expect(tlsProbeCalls.withLock { $0 } == 1)
        #expect(controller.pendingTrustPrompt == nil)
        let config = try #require(appModel.activeGatewayConnectConfig)
        #expect(config.tls?.expectedFingerprint == fingerprint)
        let persisted = try #require(persistedFingerprint.withLock { $0 })
        #expect(persisted.0 == fingerprint)
        #expect(persisted.1 == setupAuth.targetStableID)
    }

    @Test @MainActor func `setup TLS fingerprint persistence failure stops connection`() async {
        let fingerprint = String(repeating: "ab", count: 32)
        let link = GatewayConnectDeepLink(
            host: "gateway-\(UUID().uuidString).example.com",
            port: 443,
            tls: true,
            tlsFingerprintSha256: fingerprint,
            bootstrapToken: "bootstrap",
            token: nil,
            password: nil)
        let setupAuth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        let tlsProbeCalls = OSAllocatedUnfairLock(initialState: 0)
        defer { clearTLSFingerprint(stableID: setupAuth.targetStableID) }
        self.clearTLSFingerprint(stableID: setupAuth.targetStableID)

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in
                tlsProbeCalls.withLock { $0 += 1 }
                return .fingerprint(fingerprint)
            },
            persistTLSFingerprint: { _, _ in false })

        let result = await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: link.tls,
            authOverride: setupAuth.manualAuthOverride)

        #expect(result == .failed("Could not save gateway certificate"))
        #expect(tlsProbeCalls.withLock { $0 } == 1)
        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.activeGatewayConnectConfig == nil)
    }

    @Test(arguments: [false, true])
    @MainActor func `setup TLS fingerprint mismatch does not replace stored trust`(systemTrusted: Bool) async {
        let oldFingerprint = String(repeating: "ab", count: 32)
        let setupFingerprint = String(repeating: "cd", count: 32)
        let observedFingerprint = String(repeating: "ef", count: 32)
        let link = GatewayConnectDeepLink(
            host: "gateway-\(UUID().uuidString).example.ts.net",
            port: 443,
            tls: true,
            tlsFingerprintSha256: setupFingerprint,
            bootstrapToken: "bootstrap",
            token: nil,
            password: nil)
        let setupAuth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        let persistedFingerprint = OSAllocatedUnfairLock<(String, String)?>(initialState: nil)
        defer { clearTLSFingerprint(stableID: setupAuth.targetStableID) }
        self.clearTLSFingerprint(stableID: setupAuth.targetStableID)
        GatewayTLSStore.saveFingerprint(oldFingerprint, stableID: setupAuth.targetStableID)

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in
                systemTrusted
                    ? .systemTrusted(fingerprint: observedFingerprint)
                    : .fingerprint(observedFingerprint)
            },
            persistTLSFingerprint: { fingerprint, stableID in
                persistedFingerprint.withLock { $0 = (fingerprint, stableID) }
                return true
            })

        let result = await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: link.tls,
            authOverride: setupAuth.manualAuthOverride)

        guard case .failed = result else {
            Issue.record("Expected mismatched setup pin to fail before persistence")
            return
        }
        #expect(persistedFingerprint.withLock { $0 } == nil)
        #expect(GatewayTLSStore.loadFingerprint(stableID: setupAuth.targetStableID) == oldFingerprint)
        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.activeGatewayConnectConfig == nil)
        #expect(appModel.lastGatewayProblem?.kind == .tlsPinMismatch)
        #expect(appModel.lastGatewayProblem?.canTrustRotatedCertificate == false)
        #expect(appModel.lastGatewayProblem?.docsURL != GatewayConnectionIssue.tailscaleSetupURL)
        #expect(appModel.gatewayDisplayStatusText == "Gateway certificate mismatch")
        #expect(OnboardingConnectPhase.resolve(
            problem: appModel.lastGatewayProblem,
            connectingDetail: "Connecting…",
            localFailure: nil,
            retryableFailure: nil) == appModel.lastGatewayProblem.map(OnboardingConnectPhase.failed))
    }

    @Test(arguments: [false, true])
    @MainActor func `setup TLS verification publishes transport failure without changing trust`(reachable: Bool) async {
        let link = GatewayConnectDeepLink(
            host: "gateway-\(UUID().uuidString).example.ts.net",
            port: 443,
            tls: true,
            contextPath: "/gateway",
            tlsFingerprintSha256: String(repeating: "ab", count: 32),
            bootstrapToken: "bootstrap",
            token: nil,
            password: nil)
        let setupAuth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        defer { clearTLSFingerprint(stableID: setupAuth.targetStableID) }
        let persistenceCalls = OSAllocatedUnfairLock(initialState: 0)
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in reachable ? .reachable : .unreachable },
            tlsFingerprintProbe: { _ in .failure(.tlsHandshakeTimeout) },
            persistTLSFingerprint: { _, _ in
                persistenceCalls.withLock { $0 += 1 }
                return true
            })

        let result = await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: link.tls,
            contextPath: link.contextPath,
            authOverride: setupAuth.manualAuthOverride)

        guard case .failed = result else {
            Issue.record("Expected setup verification to fail")
            return
        }
        #expect(persistenceCalls.withLock { $0 } == 0)
        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.activeGatewayConnectConfig == nil)
        #expect(appModel.lastGatewayProblem?.kind == (reachable ? .timeout : .reachabilityFailed))
        #expect(appModel.lastGatewayProblem?.docsURL == GatewayConnectionIssue.tailscaleSetupURL)
        #expect(appModel.lastGatewayProblem?.retryable == true)
        #expect(OnboardingConnectPhase.resolve(
            problem: appModel.lastGatewayProblem,
            connectingDetail: "Connecting…",
            localFailure: nil,
            retryableFailure: nil) == appModel.lastGatewayProblem.map(OnboardingConnectPhase.failed))
    }

    @Test @MainActor func `setup preflight retry and replacement retain exact context path ownership`() async throws {
        let host = "gateway-\(UUID().uuidString).example.ts.net"
        let fingerprint = String(repeating: "ab", count: 32)
        let links = ["/first", "/second"].map { contextPath in
            GatewayConnectDeepLink(
                host: host,
                port: 443,
                tls: true,
                contextPath: contextPath,
                tlsFingerprintSha256: fingerprint,
                bootstrapToken: "bootstrap",
                token: nil,
                password: nil)
        }
        let setupAuths = links.map(GatewayConnectionController.ManualAuthOverride.setupAuth)
        defer {
            for setupAuth in setupAuths {
                clearTLSFingerprint(stableID: setupAuth.targetStableID)
            }
        }
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let tcpCalls = OSAllocatedUnfairLock(initialState: 0)
        let persistenceCalls = OSAllocatedUnfairLock(initialState: 0)
        let continuations = OSAllocatedUnfairLock(
            initialState: [String: CheckedContinuation<GatewayTLSFingerprintProbeResult, Never>]())
        let started = AsyncStream<String>.makeStream()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in
                tcpCalls.withLock {
                    $0 += 1
                    return ($0 > 1) ? .reachable : .unreachable
                }
            },
            tlsFingerprintProbe: { url in
                await withCheckedContinuation { continuation in
                    continuations.withLock { $0[url.path] = continuation }
                    started.continuation.yield(url.path)
                }
            },
            persistTLSFingerprint: { _, _ in
                persistenceCalls.withLock { $0 += 1 }
                return true
            })
        await controller.connectManual(
            host: host,
            port: 443,
            useTLS: true,
            contextPath: links[0].contextPath,
            authOverride: setupAuths[0].manualAuthOverride)
        let problem = try #require(appModel.lastGatewayProblem)
        var startedIterator = started.stream.makeAsyncIterator()
        let retry = Task {
            await controller.connectManual(
                host: host,
                port: 443,
                useTLS: true,
                contextPath: links[0].contextPath,
                authOverride: setupAuths[0].manualAuthOverride)
        }
        #expect(await startedIterator.next() == "/first")
        #expect(appModel.lastGatewayProblem == problem)

        let replacement = Task {
            await controller.connectManual(
                host: host,
                port: 443,
                useTLS: true,
                contextPath: links[1].contextPath,
                authOverride: setupAuths[1].manualAuthOverride)
        }
        #expect(await startedIterator.next() == "/second")
        #expect(appModel.lastGatewayProblem == nil)
        let retryContinuation = try #require(continuations.withLock { $0.removeValue(forKey: "/first") })
        retryContinuation.resume(returning: .fingerprint(fingerprint))
        #expect(await retry.value == .superseded)
        #expect(appModel.lastGatewayProblem == nil)
        #expect(persistenceCalls.withLock { $0 } == 0)

        let replacementContinuation = try #require(continuations.withLock { $0.removeValue(forKey: "/second") })
        replacementContinuation.resume(returning: .failure(.tlsHandshakeTimeout))
        guard case .failed = await replacement.value else {
            Issue.record("Expected the replacement setup verification to fail")
            return
        }
        #expect(appModel.lastGatewayProblem?.kind == .timeout)
        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.activeGatewayConnectConfig == nil)
    }

    @Test @MainActor func `expired setup auth is rejected before probing or persistence`() async {
        let fingerprint = String(repeating: "ab", count: 32)
        let link = GatewayConnectDeepLink(
            host: "gateway-\(UUID().uuidString).example.com",
            port: 443,
            tls: true,
            tlsFingerprintSha256: fingerprint,
            expiresAtMs: 1,
            bootstrapToken: "bootstrap",
            token: nil,
            password: nil)
        let setupAuth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        let tlsProbeCalls = OSAllocatedUnfairLock(initialState: 0)
        let persistenceCalls = OSAllocatedUnfairLock(initialState: 0)

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in
                tlsProbeCalls.withLock { $0 += 1 }
                return .fingerprint(fingerprint)
            },
            persistTLSFingerprint: { _, _ in
                persistenceCalls.withLock { $0 += 1 }
                return true
            })

        let result = await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: link.tls,
            authOverride: setupAuth.manualAuthOverride)

        #expect(result == .failed("Gateway setup code has expired."))
        #expect(tlsProbeCalls.withLock { $0 } == 0)
        #expect(persistenceCalls.withLock { $0 } == 0)
        #expect(appModel.activeGatewayConnectConfig == nil)
    }

    @Test(arguments: [false, true])
    @MainActor func `stale trust acceptance does not persist or replace active selection`(cancelTask: Bool) async {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let host = "gateway-\(UUID().uuidString).example.com"
        let port = 18789
        let stableID = "manual|\(host.lowercased())|\(port)"
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)
        let active = GatewaySettingsStore.GatewayRegistryEntry(
            stableID: "manual|previous.example.com|443",
            kind: .manual,
            name: "Previous",
            host: "previous.example.com",
            port: 443,
            useTLS: true,
            lastConnectedAtMs: nil)
        #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(active, activate: true))
        let previousRegistry = GatewaySettingsStore.loadGatewayRegistry()
        let persistenceCalls = OSAllocatedUnfairLock(initialState: 0)

        let appModel = NodeAppModel()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in .fingerprint("abc123") },
            persistTLSFingerprint: { _, _ in
                persistenceCalls.withLock { $0 += 1 }
                return true
            })

        await controller.connectManual(host: host, port: port, useTLS: true)
        let prompt = controller.pendingTrustPrompt
        if cancelTask {
            let task = Task { await controller.acceptPendingTrustPrompt(prompt) }
            task.cancel()
            await task.value
        } else {
            _ = appModel.beginGatewayConnectAttempt()
            await controller.acceptPendingTrustPrompt(prompt)
        }

        #expect(controller.pendingTrustPrompt == nil)
        #expect(persistenceCalls.withLock { $0 } == 0)
        #expect(GatewayTLSStore.loadFingerprint(stableID: stableID) == nil)
        #expect(GatewaySettingsStore.loadGatewayRegistry() == previousRegistry)
        #expect(GatewaySettingsStore.activeGatewayEntry()?.stableID == active.stableID)
        #expect(appModel.activeGatewayConnectConfig == nil)
        #expect(!controller._test_isAutoConnectSuppressed())
    }

    @Test(arguments: [false, true])
    @MainActor func `stale trust action leaves a replacement prompt and suppression intact`(cancel: Bool) async throws {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let host = "gateway-\(UUID().uuidString).example.com"
        let stableID = "manual|\(host.lowercased())|443"
        defer { clearTLSFingerprint(stableID: stableID) }
        let persistenceCalls = OSAllocatedUnfairLock(initialState: 0)
        let appModel = NodeAppModel()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in .fingerprint("same-certificate") },
            persistTLSFingerprint: { _, _ in
                persistenceCalls.withLock { $0 += 1 }
                return true
            })
        await controller.connectManual(host: host, port: 443, useTLS: true)
        let oldPrompt = try #require(controller.pendingTrustPrompt)
        await controller.connectManual(host: host, port: 443, useTLS: true)
        let replacement = try #require(controller.pendingTrustPrompt)
        #expect(oldPrompt != replacement)

        if cancel {
            controller.declinePendingTrustPrompt(oldPrompt)
        } else {
            await controller.acceptPendingTrustPrompt(oldPrompt)
        }

        #expect(controller.pendingTrustPrompt == replacement)
        #expect(controller._test_isAutoConnectSuppressed())
        #expect(persistenceCalls.withLock { $0 } == 0)
        #expect(GatewaySettingsStore.activeGatewayEntry() == nil)
        #expect(appModel.activeGatewayConnectConfig == nil)
    }

    @Test(arguments: [false, true])
    @MainActor func `retry targets the failed gateway instead of the saved gateway`(discovered: Bool) async {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let active = GatewaySettingsStore.GatewayRegistryEntry(
            stableID: "manual|previous.example.com|443",
            kind: .manual,
            name: "Previous",
            host: "previous.example.com",
            port: 443,
            useTLS: true,
            lastConnectedAtMs: nil)
        #expect(GatewaySettingsStore.upsertGatewayRegistryEntry(active, activate: true))
        let link = GatewayConnectDeepLink(
            host: "replacement-\(UUID().uuidString).example.ts.net",
            port: 443,
            tls: true,
            contextPath: "/gateway",
            tlsFingerprintSha256: String(repeating: "ab", count: 32),
            bootstrapToken: "unconsumed-bootstrap",
            token: nil,
            password: nil)
        let auth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        let discoveredID = "discovered|\(UUID().uuidString)"
        defer {
            clearTLSFingerprint(stableID: auth.targetStableID)
            clearTLSFingerprint(stableID: discoveredID)
        }
        let gateway = self.makeDiscoveredGateway(
            stableID: discoveredID,
            lanHost: nil,
            tailnetDns: link.host,
            gatewayPort: link.port,
            fingerprint: nil)
        let probes = OSAllocatedUnfairLock(initialState: [String]())
        let tlsURLs = OSAllocatedUnfairLock(initialState: [URL]())
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { host, _, _, _ in
                probes.withLock {
                    $0.append(host)
                    return ($0.count > 1) ? .reachable : .unreachable
                }
            },
            tlsFingerprintProbe: { url in
                tlsURLs.withLock { $0.append(url) }
                return .systemTrusted(fingerprint: String(repeating: "cd", count: 32))
            },
            serviceEndpointResolver: { _ in (host: link.host, port: link.port) })
        if discovered {
            _ = await controller.connectWithDiagnostics(gateway)
        } else {
            await controller.connectManual(
                host: link.host,
                port: link.port,
                useTLS: link.tls,
                contextPath: link.contextPath,
                authOverride: auth.manualAuthOverride)
        }
        #expect(appModel.lastGatewayProblem?.kind == .reachabilityFailed)
        #expect(controller.pendingGatewayRetryKind == (discovered ? .discovered : .manual))
        #expect(GatewaySettingsStore.activeGatewayEntry()?.stableID == active.stableID)

        let result = await controller.retryGatewayConnection()

        #expect(result == (discovered ? .accepted : .failed("Gateway certificate does not match setup code.")))
        #expect(probes.withLock { $0 } == [link.host, link.host])
        #expect(tlsURLs.withLock { $0.first?.path } == (discovered ? "" : link.contextPath))
        if discovered {
            #expect(controller.pendingTrustPrompt?.stableID == discoveredID)
            #expect(controller.pendingGatewayRetryKind == nil)
        } else {
            #expect(appModel.lastGatewayProblem?.kind == .tlsPinMismatch)
            #expect(controller.pendingTrustPrompt == nil)
        }
        #expect(GatewayTLSStore.loadFingerprint(stableID: auth.targetStableID) == nil)
        #expect(GatewaySettingsStore.activeGatewayEntry()?.stableID == active.stableID)
    }

    @Test(arguments: [false, true])
    @MainActor func `root retry consumes setup still retained by manual input`(editAfterHandoff: Bool) async throws {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let fingerprint = String(repeating: "ab", count: 32)
        let link = GatewayConnectDeepLink(
            host: "127.0.0.1",
            port: 1,
            tls: true,
            contextPath: "/\(UUID().uuidString)",
            tlsFingerprintSha256: fingerprint,
            expiresAtMs: Int64(Date().timeIntervalSince1970 * 1000) + 60000,
            bootstrapToken: "unconsumed-bootstrap",
            token: "initial-token",
            password: nil)
        let auth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: link)
        let instanceID = GatewaySettingsStore.currentInstanceID()
        defer {
            clearTLSFingerprint(stableID: auth.targetStableID)
            GatewaySettingsStore.deleteGatewayCredentials(instanceId: instanceID, stableID: auth.targetStableID)
        }
        let tcpCalls = OSAllocatedUnfairLock(initialState: 0)
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let (ingress, probeCalls) = self.ordinaryIngress()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in
                tcpCalls.withLock {
                    $0 += 1
                    return ($0 > 1) ? .reachable : .unreachable
                }
            },
            tlsFingerprintProbe: { _ in .fingerprint(fingerprint) },
            ingress: ingress)
        var pending: GatewayConnectionController.ManualAuthOverride? = auth.manualAuthOverride
        let firstInput = GatewayConnectionController.ManualAuthOverride.currentManualInput(
            token: "edited-token",
            pendingOverride: pending,
            password: nil,
            targetStableID: auth.targetStableID)
        let failed = await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: link.tls,
            contextPath: link.contextPath,
            authOverride: firstInput)
        #expect(failed != .accepted)
        pending = firstInput?.unconsumed

        let selected = GatewayConnectionController.ManualAuthOverride.selectingCredentialTarget(
            current: pending,
            instanceId: instanceID,
            targetStableID: auth.targetStableID,
            allowManualOverride: true)
        let retryInput = try #require(GatewayConnectionController.ManualAuthOverride.currentManualInput(
            token: "edited-token",
            pendingOverride: selected,
            password: nil,
            targetStableID: auth.targetStableID))
        #expect(retryInput.tlsFingerprintSha256 == fingerprint)
        #expect(retryInput.expiresAtMs == link.expiresAtMs)
        #expect(retryInput.isSetupCodeOrigin)
        #expect(retryInput.suppressStoredDeviceAuth)
        #expect(retryInput.token == "edited-token")
        let accepted = await controller.retryGatewayConnection()
        #expect(accepted == .accepted)
        await self.waitUntil { appModel.activeGatewayConnectConfig != nil }
        await self.waitUntil { !controller.hasPendingConnectionHandoff }
        #expect(probeCalls.withLock { $0 } > 0)
        // Settings did not receive this result and still owns its old value. The controller's
        // shared handoff receipt, not a view-local clear, must retire its setup credentials.
        #expect(pending != nil)
        #expect(pending?.wasHandedOff == true)
        #expect(pending?.bootstrapToken == "unconsumed-bootstrap")
        #expect(controller.pendingGatewayRetryKind == nil)
        let config = try #require(appModel.activeGatewayConnectConfig)
        #expect(config.token == "edited-token")
        #expect(config.bootstrapToken == "unconsumed-bootstrap")

        // Model the durable credential handoff before a later Retry. The spent setup context
        // must not win over the store, either in the form-input owner or the root retry route.
        #expect(GatewaySettingsStore.saveGatewayCredentials(
            token: "durable-token",
            bootstrapToken: nil,
            password: nil,
            gatewayStableID: auth.targetStableID,
            suppressStoredDeviceAuth: false,
            instanceId: instanceID))
        let expectedToken = editAfterHandoff ? "new-form-edit" : "durable-token"
        let fields = try #require(pending?.refreshedFieldsAfterHandoff(
            token: editAfterHandoff ? "new-form-edit" : "edited-token",
            password: "",
            instanceId: instanceID,
            targetStableID: auth.targetStableID))
        let reloaded = GatewayConnectionController.ManualAuthOverride.selectingCredentialTarget(
            current: pending,
            instanceId: instanceID,
            targetStableID: auth.targetStableID,
            allowManualOverride: true)
        #expect(reloaded?.bootstrapToken == nil)
        #expect(reloaded?.isSetupCodeOrigin == false)
        let nextInput = try #require(GatewayConnectionController.ManualAuthOverride.currentManualInput(
            token: fields.token,
            pendingOverride: reloaded,
            password: fields.password,
            targetStableID: auth.targetStableID))
        #expect(nextInput.token == expectedToken)
        #expect(nextInput.bootstrapToken == nil)
        #expect(nextInput.tlsFingerprintSha256 == nil)
        #expect(nextInput.expiresAtMs == nil)
        #expect(!nextInput.isSetupCodeOrigin)
        #expect(!nextInput.suppressStoredDeviceAuth)
        // Both manual callers save the selected input before invoking the controller.
        #expect(GatewaySettingsStore.saveGatewayCredentials(
            token: nextInput.token,
            bootstrapToken: nextInput.bootstrapToken,
            password: nextInput.password,
            gatewayStableID: auth.targetStableID,
            suppressStoredDeviceAuth: nextInput.suppressStoredDeviceAuth,
            instanceId: instanceID))
        #expect(GatewaySettingsStore.loadGatewayCredentials(
            instanceId: instanceID,
            gatewayStableID: auth.targetStableID).bootstrapToken == nil)
        #expect(await controller.connectManual(
            host: link.host,
            port: link.port,
            useTLS: link.tls,
            contextPath: link.contextPath,
            authOverride: nextInput) == .accepted)
        await self.waitUntil { appModel.activeGatewayConnectConfig?.token == expectedToken }
        #expect(appModel.activeGatewayConnectConfig?.token == expectedToken)
        #expect(appModel.activeGatewayConnectConfig?.bootstrapToken == nil)
    }

    @Test @MainActor func `manual first use TLS probe skips TLS when TCP is unreachable`() async {
        let host = "gateway-\(UUID().uuidString).example.com"
        let port = 18789
        let stableID = "manual|\(host.lowercased())|\(port)"
        let tlsProbeCalls = OSAllocatedUnfairLock(initialState: 0)
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)

        let appModel = NodeAppModel()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .unreachable },
            tlsFingerprintProbe: { _ in
                tlsProbeCalls.withLock { $0 += 1 }
                return .fingerprint("abc123")
            })

        await controller.connectManual(host: host, port: port, useTLS: true)

        #expect(tlsProbeCalls.withLock { $0 } == 0)
        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.lastGatewayProblem?.kind == .reachabilityFailed)
        #expect(appModel.lastGatewayProblem?.message.contains("\(host):\(port)") == true)
        #expect(appModel.gatewayDisplayStatusText == "Gateway is not reachable")
        #expect(OnboardingConnectPhase.resolve(
            problem: appModel.lastGatewayProblem,
            connectingDetail: "Connecting…",
            localFailure: nil,
            retryableFailure: nil) == appModel.lastGatewayProblem.map(OnboardingConnectPhase.failed))
    }

    @Test @MainActor func `unreachable tailscale host offers setup and retry`() async {
        let host = "gateway-\(UUID().uuidString).example.ts.net"
        let port = 443
        let stableID = "manual|\(host.lowercased())|\(port)"
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)
        let appModel = NodeAppModel()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .unreachable })

        await controller.connectManual(host: host, port: port, useTLS: true)

        #expect(appModel.lastGatewayProblem?.kind == .reachabilityFailed)
        #expect(appModel.lastGatewayProblem?.docsURL == GatewayConnectionIssue.tailscaleSetupURL)
        #expect(appModel.lastGatewayProblem?.message.contains("same tailnet") == true)
        #expect(appModel.lastGatewayProblem?.actionLabel == "Retry")
        #expect(appModel.lastGatewayProblem?.retryable == true)
        #expect(appModel.gatewayDisplayStatusText == "Gateway is not reachable")
    }

    /// A tailnet address on a gateway's loopback-only port is refused while Tailscale works. The
    /// TCP check reported only "not reachable", so the user was told to open Tailscale.
    @Test @MainActor func `refused tailscale route names the address and the Serve route`() async {
        let host = "100.77.74.91"
        let port = 18809
        let stableID = "manual|\(host)|\(port)"
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)
        let appModel = NodeAppModel()
        let tlsProbeCalls = OSAllocatedUnfairLock(initialState: 0)
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .refused },
            tlsFingerprintProbe: { _ in
                tlsProbeCalls.withLock { $0 += 1 }
                return .fingerprint("unused")
            })

        await controller.connectManual(host: host, port: port, useTLS: true)

        let problem = appModel.lastGatewayProblem
        #expect(problem?.kind == .connectionRefused)
        #expect(problem?.localizedMessage.contains("100.77.74.91:18809 refused the connection") == true)
        #expect(problem?.localizedMessage.contains("Tailscale Serve") == true)
        #expect(problem?.localizedMessage.contains("install or open Tailscale") == false)
        #expect(problem?.actionCommand == "openclaw qr")
        #expect(problem?.docsURL == GatewayConnectionIssue.tailscaleServeDocsURL)
        #expect(problem?.retryable == true)
        #expect(tlsProbeCalls.withLock { $0 } == 0)
    }

    @Test @MainActor func `manual first use TLS probe reports handshake timeout without trust prompt`() async {
        let host = "gateway-\(UUID().uuidString).example.com"
        let port = 18789
        let stableID = "manual|\(host.lowercased())|\(port)"
        defer { clearTLSFingerprint(stableID: stableID) }
        self.clearTLSFingerprint(stableID: stableID)

        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let staleProblem = GatewayConnectionProblem(
            kind: .pairingRequired,
            owner: .gateway,
            title: "Pairing required",
            message: "Approve an old request.",
            requestId: "stale-request",
            retryable: true,
            pauseReconnect: true)
        appModel.applyOperatorGatewayConnectionProblem(staleProblem, route: nil)
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in .failure(.tlsHandshakeTimeout) })

        await controller.connectManual(host: host, port: port, useTLS: true)

        #expect(controller.pendingTrustPrompt == nil)
        #expect(appModel.lastGatewayProblem?.kind == .timeout)
        #expect(appModel.lastGatewayProblem?.requestId == nil)
        #expect(appModel.gatewayDisplayStatusText == "TLS verification timed out")
        #expect(appModel.lastGatewayProblem?.message.contains("TLS fingerprint verification timed out") == true)
        #expect(appModel.lastGatewayProblem?.message.contains("\(host):\(port)") == true)
    }

    @Test @MainActor func `discovered first use TLS probe failure clears stale trust prompt`() async {
        let staleHost = "stale-\(UUID().uuidString).example.com"
        let stalePort = 18789
        let staleStableID = "manual|\(staleHost.lowercased())|\(stalePort)"
        let discoveredStableID = "discovered|\(UUID().uuidString)"
        let discoveredHost = "gateway.tailnet.ts.net"
        let discoveredPort = 443
        defer {
            clearTLSFingerprint(stableID: staleStableID)
            clearTLSFingerprint(stableID: discoveredStableID)
        }
        self.clearTLSFingerprint(stableID: staleStableID)
        self.clearTLSFingerprint(stableID: discoveredStableID)

        let tlsResults = OSAllocatedUnfairLock(initialState: [
            GatewayTLSFingerprintProbeResult.fingerprint("abc123"),
            .failure(.tlsHandshakeTimeout),
        ])
        let resolverStarted = AsyncStream<Void>.makeStream()
        let resolverResults = AsyncStream<(host: String, port: Int)>.makeStream()
        let appModel = NodeAppModel()
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in tlsResults.withLock { $0.removeFirst() } },
            serviceEndpointResolver: { _ in
                resolverStarted.continuation.yield()
                for await result in resolverResults.stream {
                    return result
                }
                return nil
            })

        await controller.connectManual(host: staleHost, port: stalePort, useTLS: true)
        #expect(controller.pendingTrustPrompt?.fingerprintSha256 == "abc123")

        let gateway = self.makeDiscoveredGateway(
            stableID: discoveredStableID,
            lanHost: nil,
            tailnetDns: discoveredHost,
            gatewayPort: discoveredPort,
            fingerprint: nil)
        var startedIterator = resolverStarted.stream.makeAsyncIterator()
        let connectTask = Task { await controller.connectWithDiagnostics(gateway) }
        _ = await startedIterator.next()

        #expect(controller.pendingTrustPrompt == nil)
        resolverResults.continuation.yield((host: discoveredHost, port: discoveredPort))
        resolverResults.continuation.finish()
        let message = await connectTask.value

        #expect(message?.contains("TLS fingerprint verification timed out") == true)
        #expect(message?.contains("\(discoveredHost):\(discoveredPort)") == true)
        #expect(appModel.lastGatewayProblem?.kind == .timeout)
        #expect(appModel.lastGatewayProblem?.message.hasPrefix(message ?? "") == true)
        #expect(appModel.gatewayDisplayStatusText == "TLS verification timed out")
    }

    @Test @MainActor func `same target preflight retry keeps failure through trust verification`() async throws {
        let host = "retry-\(UUID().uuidString).example.ts.net"
        let stableID = "manual|\(host)|443"
        defer { self.clearTLSFingerprint(stableID: stableID) }
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let firstController = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .unreachable })
        await firstController.connectManual(host: host, port: 443, useTLS: true)
        let problem = try #require(appModel.lastGatewayProblem)
        let started = AsyncStream<Void>.makeStream()
        let results = AsyncStream<GatewayTLSFingerprintProbeResult>.makeStream()
        let retryController = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            tcpReachabilityProbe: { _, _, _, _ in .reachable },
            tlsFingerprintProbe: { _ in
                started.continuation.yield()
                for await result in results.stream {
                    return result
                }
                return .failure(.certificateUnavailable)
            })
        var startedIterator = started.stream.makeAsyncIterator()
        let retry = Task { await retryController.connectManual(host: host, port: 443, useTLS: true) }
        _ = await startedIterator.next()

        #expect(appModel.lastGatewayProblem == problem)
        #expect(appModel.gatewayDisplayStatusText == problem.localizedStatusText)
        results.continuation.yield(.fingerprint("retry-pin"))
        results.continuation.finish()
        await retry.value
        #expect(retryController.pendingTrustPrompt?.fingerprintSha256 == "retry-pin")
        #expect(appModel.lastGatewayProblem == problem)

        appModel.clearGatewayConnectionProblem()
        #expect(appModel.lastGatewayProblem == nil)
    }

    @Test(arguments: [
        (
            result: GatewayTLSFingerprintProbeResult.failure(.tlsHandshakeTimeout),
            setupFingerprint: String?.none,
            discovered: false),
        (.fingerprint("stale-pin"), nil, false),
        (.failure(.tlsHandshakeTimeout), String(repeating: "ab", count: 32), false),
        (.fingerprint(String(repeating: "ab", count: 32)), String(repeating: "ab", count: 32), false),
        (.fingerprint("mismatched-pin"), String(repeating: "ab", count: 32), false),
        (.failure(.tlsHandshakeTimeout), nil, true),
        (.systemTrusted(fingerprint: "stale-pin"), nil, true),
    ], [false, true])
    @MainActor func `invalidated preflight cannot publish its late result`(
        probe: (result: GatewayTLSFingerprintProbeResult, setupFingerprint: String?, discovered: Bool),
        cancelTask: Bool) async throws
    {
        try await withUserDefaults(["node.instanceId": "ios-security-test"]) {
            let host = "stale-\(UUID().uuidString).example.ts.net"
            let setupAuth = GatewayConnectionController.ManualAuthOverride.setupAuth(from: GatewayConnectDeepLink(
                host: host,
                port: 443,
                tls: true,
                tlsFingerprintSha256: probe.setupFingerprint,
                bootstrapToken: "bootstrap",
                token: nil,
                password: nil))
            let stableID = probe.discovered ? "discovered|\(host)" : setupAuth.targetStableID
            defer { clearTLSFingerprint(stableID: stableID) }
            let appModel = NodeAppModel()
            defer { appModel.disconnectGateway() }
            let persistenceCalls = OSAllocatedUnfairLock(initialState: 0)
            let started = AsyncStream<Void>.makeStream()
            let resultContinuation =
                OSAllocatedUnfairLock<CheckedContinuation<GatewayTLSFingerprintProbeResult, Never>?>(initialState: nil)
            let controller = GatewayConnectionController(
                appModel: appModel,
                startDiscovery: false,
                tcpReachabilityProbe: { _, _, _, _ in .reachable },
                tlsFingerprintProbe: { _ in
                    await withCheckedContinuation { continuation in
                        resultContinuation.withLock { $0 = continuation }
                        started.continuation.yield()
                    }
                },
                serviceEndpointResolver: { _ in (host: host, port: 443) },
                persistTLSFingerprint: { _, _ in
                    persistenceCalls.withLock { $0 += 1 }
                    return true
                })
            var startedIterator = started.stream.makeAsyncIterator()
            let attempt = Task {
                if probe.discovered {
                    let gateway = self.makeDiscoveredGateway(
                        stableID: stableID,
                        lanHost: nil,
                        tailnetDns: nil,
                        gatewayPort: nil,
                        fingerprint: nil)
                    #expect(await controller.connectWithDiagnostics(gateway) == nil)
                } else {
                    #expect(await controller.connectManual(
                        host: host,
                        port: 443,
                        useTLS: true,
                        authOverride: probe.setupFingerprint == nil ? nil : setupAuth.manualAuthOverride) ==
                        .superseded)
                }
            }
            _ = await startedIterator.next()
            if cancelTask {
                attempt.cancel()
            } else {
                _ = appModel.beginGatewayConnectAttempt()
                appModel.beginGatewayPreconnectVerification(stableID: "manual|replacement.example.com|443")
            }
            let continuation = try #require(resultContinuation.withLock { $0 })
            continuation.resume(returning: probe.result)
            await attempt.value

            #expect(appModel.lastGatewayProblem == nil)
            #expect(persistenceCalls.withLock { $0 } == 0)
            #expect(appModel.activeGatewayConnectConfig == nil)
            // A stale probe result neither ends the current verification nor writes a notice.
            #expect(appModel.gatewayConnectionProgress == .verifyingTLS)
            #expect(appModel.gatewayStatusText == nil)
            #expect(controller.pendingTrustPrompt == nil)
        }
    }

    @Test @MainActor func `target switch cancels suspended discovery resolution`() async {
        let defaults = UserDefaults.standard
        let previousInstanceID = defaults.string(forKey: "node.instanceId")
        defer {
            if let previousInstanceID {
                defaults.set(previousInstanceID, forKey: "node.instanceId")
            } else {
                defaults.removeObject(forKey: "node.instanceId")
            }
        }
        defaults.set("ios-test", forKey: "node.instanceId")
        let resolverStarted = AsyncStream<Void>.makeStream()
        let resolverResults = AsyncStream<(host: String, port: Int)>.makeStream()
        let appModel = NodeAppModel()
        defer { appModel.disconnectGateway() }
        let controller = GatewayConnectionController(
            appModel: appModel,
            startDiscovery: false,
            serviceEndpointResolver: { _ in
                resolverStarted.continuation.yield()
                for await result in resolverResults.stream {
                    return result
                }
                return nil
            })
        let stableID = "discovered|\(UUID().uuidString)"
        defer { self.clearTLSFingerprint(stableID: stableID) }
        let gateway = self.makeDiscoveredGateway(
            stableID: stableID,
            lanHost: nil,
            tailnetDns: nil,
            gatewayPort: nil,
            fingerprint: nil)
        var startedIterator = resolverStarted.stream.makeAsyncIterator()

        let connectTask = Task { await controller.connectWithDiagnostics(gateway) }
        _ = await startedIterator.next()
        controller.cancelPendingConnectionAttempts()
        resolverResults.continuation.yield((host: "stale.gateway.invalid", port: 443))
        resolverResults.continuation.finish()
        let message = await connectTask.value

        #expect(message == nil)
        #expect(appModel.activeGatewayConnectConfig == nil)
        #expect(controller.pendingTrustPrompt == nil)
    }

    @Test func `TLS fingerprints preserve exact unicode gateway owners`() {
        let suffix = UUID().uuidString
        let composedOwner = "gateway-\u{00E9}-\(suffix)"
        let decomposedOwner = "gateway-e\u{0301}-\(suffix)"
        defer {
            GatewayTLSStore.clearFingerprint(stableID: composedOwner)
            GatewayTLSStore.clearFingerprint(stableID: decomposedOwner)
        }

        #expect(composedOwner == decomposedOwner)
        GatewayTLSStore.saveFingerprint("composed-pin", stableID: composedOwner)
        GatewayTLSStore.saveFingerprint("decomposed-pin", stableID: decomposedOwner)

        #expect(GatewayTLSStore.loadFingerprint(stableID: composedOwner) == "composed-pin")
        #expect(GatewayTLSStore.loadFingerprint(stableID: decomposedOwner) == "decomposed-pin")
        #expect(GatewayTLSStore.clearFingerprint(stableID: decomposedOwner))
        #expect(GatewayTLSStore.loadFingerprint(stableID: composedOwner) == "composed-pin")
        #expect(GatewayTLSStore.loadFingerprint(stableID: decomposedOwner) == nil)
    }

    @Test func `ASCII legacy TLS fingerprint migrates to encoded account`() {
        let stableID = "legacy-tls-owner-\(UUID().uuidString)"
        let service = "ai.openclaw.tls-pinning"
        defer {
            GatewayTLSStore.clearFingerprint(stableID: stableID)
            GenericPasswordKeychainStore.delete(service: service, account: stableID)
        }
        GatewayTLSStore.clearFingerprint(stableID: stableID)
        #expect(GenericPasswordKeychainStore.saveString(
            "legacy-pin",
            service: service,
            account: stableID))

        #expect(GatewayTLSStore.loadFingerprint(stableID: stableID) == "legacy-pin")
        #expect(GenericPasswordKeychainStore.loadString(service: service, account: stableID) == nil)
    }

    @Test func `ambiguous unicode legacy TLS fingerprint fails closed`() {
        let suffix = UUID().uuidString
        let composedOwner = "legacy-gateway-\u{00E9}-\(suffix)"
        let decomposedOwner = "legacy-gateway-e\u{0301}-\(suffix)"
        let service = "ai.openclaw.tls-pinning"
        defer {
            GatewayTLSStore.clearFingerprint(stableID: composedOwner)
            GatewayTLSStore.clearFingerprint(stableID: decomposedOwner)
            GenericPasswordKeychainStore.delete(service: service, account: composedOwner)
        }
        GatewayTLSStore.clearFingerprint(stableID: composedOwner)
        GatewayTLSStore.clearFingerprint(stableID: decomposedOwner)
        #expect(GenericPasswordKeychainStore.saveString(
            "ambiguous-legacy-pin",
            service: service,
            account: composedOwner))

        #expect(GatewayTLSStore.loadFingerprint(stableID: composedOwner) == nil)
        #expect(GatewayTLSStore.loadFingerprint(stableID: decomposedOwner) == nil)
    }

    @Test func `legacy TLS account cannot alias encoded owner account`() {
        let exactOwner = "gateway-\(UUID().uuidString)"
        let component = Data(exactOwner.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let collidingLegacyOwner = "fingerprint.v2.\(component)"
        defer {
            GatewayTLSStore.clearFingerprint(stableID: exactOwner)
            GatewayTLSStore.clearFingerprint(stableID: collidingLegacyOwner)
        }

        GatewayTLSStore.saveFingerprint("exact-owner-pin", stableID: exactOwner)

        #expect(GatewayTLSStore.loadFingerprint(stableID: collidingLegacyOwner) == nil)
        #expect(GatewayTLSStore.clearFingerprint(stableID: collidingLegacyOwner))
        #expect(GatewayTLSStore.loadFingerprint(stableID: exactOwner) == "exact-owner-pin")
    }

    @Test func `trusted pin mismatch can be recovered by replacing stored pin`() {
        let stableID = "test|\(UUID().uuidString)"
        defer { GatewayTLSStore.clearFingerprint(stableID: stableID) }
        GatewayTLSStore.saveFingerprint("old", stableID: stableID)

        let error = GatewayTLSValidationError(
            failure: GatewayTLSValidationFailure(
                kind: .pinMismatch,
                host: "gateway.tailnet.ts.net",
                storeKey: stableID,
                expectedFingerprint: "old",
                observedFingerprint: "new",
                systemTrustOk: true),
            context: "connect to gateway")

        let problem = GatewayConnectionProblemMapper.map(error: error)

        #expect(problem?.kind == .tlsPinMismatch)
        #expect(problem?.canTrustRotatedCertificate == true)
        #expect(problem?.tlsStoreKey == stableID)
        #expect(problem?.tlsExpectedFingerprint == "old")
        #expect(problem?.tlsObservedFingerprint == "new")

        #expect(GatewayTLSStore.replaceFingerprint(problem?.tlsObservedFingerprint ?? "", stableID: stableID))
        #expect(GatewayTLSStore.loadFingerprint(stableID: stableID) == "new")
    }

    @Test func `untrusted pin mismatch cannot be recovered in app`() {
        let error = GatewayTLSValidationError(
            failure: GatewayTLSValidationFailure(
                kind: .pinMismatch,
                host: "gateway.tailnet.ts.net",
                storeKey: "gateway",
                expectedFingerprint: "old",
                observedFingerprint: "new",
                systemTrustOk: false),
            context: "connect to gateway")

        let problem = GatewayConnectionProblemMapper.map(error: error)

        #expect(problem?.kind == .tlsPinMismatch)
        #expect(problem?.canTrustRotatedCertificate == false)
    }
}

@MainActor
private final class DisplayStateRecorder {
    private(set) var states: [GatewayDisplayState] = []

    func record(_ state: GatewayDisplayState) {
        self.states.append(state)
    }
}
