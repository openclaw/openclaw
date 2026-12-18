import Darwin
import Foundation
import Observation
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawKit
@testable import OpenClawNativeState

@Suite(.serialized)
@MainActor
struct GatewayProcessManagerTests {
    /// Recovery integration suites exercise the app singleton concurrently. Each
    /// unit test owns its manager so readiness state cannot leak into their requests.
    private let manager = GatewayProcessManager()

    @Test func `colliding profile ports cannot attach another profile gateway`() {
        let first = AppProfile(environment: ["OPENCLAW_PROFILE": "p1402"])
        let second = AppProfile(environment: ["OPENCLAW_PROFILE": "p2380"])
        #expect(first.defaultGatewayPort == 55636)
        #expect(second.defaultGatewayPort == 55636)
        #expect(GatewayProcessManager.profileAllowsExistingGatewayAttachment(
            profile: first,
            listenerPID: 1402,
            managedServicePID: 1402))
        #expect(!GatewayProcessManager.profileAllowsExistingGatewayAttachment(
            profile: second,
            listenerPID: 1402,
            managedServicePID: 2380,
            parentPID: { _ in 1 }))
        // The release launcher is the service process; its Gateway child listens.
        #expect(GatewayProcessManager.profileAllowsExistingGatewayAttachment(
            profile: second,
            listenerPID: 2381,
            managedServicePID: 2380,
            parentPID: { $0 == 2381 ? 2380 : nil }))
        #expect(!GatewayProcessManager.profileAllowsExistingGatewayAttachment(
            profile: second,
            listenerPID: 1402,
            managedServicePID: nil))
        #expect(GatewayProcessManager.profileAllowsExistingGatewayAttachment(
            profile: AppProfile(environment: [:]),
            listenerPID: 1402,
            managedServicePID: nil))
        #expect(!GatewayProcessManager.serviceOwnsListener(listenerPID: 1402, managedServicePID: nil))
        #expect(!GatewayProcessManager.serviceOwnsListener(
            listenerPID: 1402, managedServicePID: 2380, parentPID: { _ in 1 }))
    }

    @Test func `local readiness addresses are loopback or an assigned interface address`() {
        let assigned = ["192.168.4.10", "100.64.5.10"]
        var enumerations = 0
        func isLocal(_ host: String?) -> Bool {
            GatewayProcessManager.isLocalReadinessHost(host) {
                enumerations += 1
                return assigned
            }
        }
        for host in ["localhost", "127.0.0.2", "::1", "[::1]"] { #expect(isLocal(host)) }
        #expect(enumerations == 0)
        for host in assigned { #expect(isLocal(host)) }
        let otherHosts: [String?] = [
            nil, "", "192.168.4.11", "100.64.5.11", "203.0.113.1", "0.0.0.0", "::", "[::]",
            "gateway.local", "localhost.example", " localhost", "::1%en0",
        ]
        for host in otherHosts { #expect(!isLocal(host)) }
    }

    @Test func `verified listener identifies one process bound to the selected address`() {
        let loopback = "p42\0cnode\0\nf7\0tIPv4\0n127.0.0.1:18789\0\n"
        let other = "p73\0cbun\0\nf8\0tIPv4\0n127.0.0.2:18789\0\n"
        let process = "p42\0cnode\0\n"
        let v4 = "f7\0tIPv4\0n*:18789\0\n"
        let v6 = "f8\0tIPv6\0n*:18789\0\n"
        let cases: [(output: String, host: String, timedOut: Bool, pid: Int32?, command: String?)] = [
            (process + v4 + v6, "127.0.0.1", false, 42, "node"),
            (process + v6 + v4, "127.0.0.1", false, 42, "node"),
            (process + v4 + "p73\0cbun\0\n" + v6, "127.0.0.1", false, nil, nil),
            (process + v6, "127.0.0.1", false, nil, nil),
            (loopback + other, "127.0.0.2", false, 73, "bun"),
            (other + loopback, "127.0.0.1", false, 42, "node"),
            (loopback + other, "127.0.0.3", false, nil, nil),
            (loopback + other.replacingOccurrences(of: "127.0.0.2", with: "127.0.0.1"), "127.0.0.1", false, nil, nil),
            (loopback + other.replacingOccurrences(of: "127.0.0.2", with: "*"), "127.0.0.1", false, nil, nil),
            (loopback + "f8\0tIPv4\0n127.0.0.1:18789\0\n", "127.0.0.1", false, 42, "node"),
            (loopback, "127.0.0.1", true, nil, nil),
            (loopback + "p73\0cbun\0\nf8\0tIPv4\0n127.0.0.2:18789", "127.0.0.1", false, nil, nil),
            (loopback + "p73\0cbun\0\nf8\0tIPv4\0ninvalid:18789\0\n", "127.0.0.1", false, nil, nil),
        ]
        for item in cases {
            let result = ShellExecutor.ShellResult(
                stdout: item.output, stderr: "", exitCode: 0, timedOut: item.timedOut, success: true,
                errorMessage: nil, preflightError: nil, terminationSignal: nil)
            let listener = PortGuardian.verifiedListener(from: result, host: item.host, port: 18789)
            #expect(listener?.pid == item.pid)
            #expect(listener?.command == item.command)
        }
    }

    @Test(arguments: [(false, false), (false, true), (true, true)])
    func `transport recovery cannot activate an inactive or paused Gateway`(
        desiredActive: Bool,
        paused: Bool) async throws
    {
        try await self.withLaunchAgentEnvironment(port: AppProfile.current.defaultGatewayPort) {
            let appState = AppStateStore.shared
            let previousPause = appState.isPaused
            let previousHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            let manager = self.manager
            appState.isPaused = paused
            manager.desiredActive = desiredActive
            defer {
                manager._testResetGatewayStartTask()
                appState.isPaused = previousPause
                AppDefaults.standard.set(previousHosting, forKey: GatewayHosting.defaultsKey)
            }

            manager.setActive(true, source: .recovery)

            #expect(manager.desiredActive == desiredActive)
            #expect(manager.status == .stopped)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test(arguments: [false, true], [false, true])
    func `transport recovery rechecks a service attachment or managed app Gateway before starting`(
        listenerRemains: Bool, appHosting: Bool) async throws
    {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://example.invalid"))
        let supervisor = GatewayChildSupervisor(launcher: { _ in throw CocoaError(.userCancelled) })
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        try await self.withLaunchAgentEnvironment(port: port) {
            let appState = AppStateStore.shared
            let previousPause = appState.isPaused
            let previousMode = appState.connectionMode
            let previousHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            appState.connectionMode = .local
            appState.isPaused = false
            defer {
                manager._testResetGatewayStartTask()
                appState.isPaused = previousPause
                appState.connectionMode = previousMode
                AppDefaults.standard.set(previousHosting, forKey: GatewayHosting.defaultsKey)
            }
            let hosting: GatewayHosting = appHosting ? .app : .service
            AppDefaults.standard.set(hosting.rawValue, forKey: GatewayHosting.defaultsKey)
            if appHosting { manager.setTestingHostingIsBundled(true) }
            try #require(manager.gatewayHosting == hosting)
            let attached: GatewayProcessManager.Status = appHosting
                ? .running(details: "pid 4343") : .attachedExisting(details: "pid 4343")
            manager.desiredActive = true
            if appHosting {
                if AppProfile.current.isActive {
                    GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
                }
                let instance = self.gatewayDescriptor(pid: 4343)
                let context = manager.gatewayReadinessContext(
                    purpose: .audit, port: port, generation: manager.gatewayStartGeneration, launchAgentInstalled: true)
                let ready = await manager.publishGatewayReadinessTerminal(
                    .ready(instance: instance, startingPID: instance.pid, snapshot: nil), context: context)
                try #require(ready)
                try #require(manager.status == attached)
                try #require(manager.gatewayOwnership?.installation == .managed)
            } else {
                manager.setTestingStatus(attached)
            }
            manager.recoveryListenerPresence = { _ in listenerRemains ? .present : .absent }
            let generation = manager.gatewayStartGeneration

            manager.setActive(true, source: .recovery)
            // The recovery check runs as the start task; a restart replaces it with the next one.
            await manager.gatewayStartTask?.value

            if listenerRemains {
                #expect(manager.status == attached)
                #expect(manager.gatewayStartGeneration == generation)
            } else {
                #expect(manager.status != attached)
                #expect(manager.gatewayStartGeneration > generation)
            }
            manager.setActive(false)
            await manager.waitForStartupAttempt()
        }
        await connection.shutdown()
    }

    private func childConfiguration(port: Int) -> GatewayChildSupervisor.Configuration {
        .init(
            bun: URL(fileURLWithPath: "/fixture/bun"),
            packageRoot: URL(fileURLWithPath: "/fixture/package"), environment: [:],
            logPath: "/unused/gateway.log", port: port, allowUnconfigured: false)
    }

    @Test(.testWaitLimit, arguments: [false, true])
    func `queued app child start checks current permission after teardown`(withdraw: Bool) async throws {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let terminating = AsyncTestGate()
        let finishStop = AsyncTestGate()
        var launches = 0
        let supervisor = GatewayChildSupervisor(clock: ManualTestClock()) { _ in
            launches += 1
            let pid = Int32(4200 + launches)
            let exited = AsyncTestGate()
            return .init(
                waitUntilStarted: { pid },
                wait: {
                    await exited.wait()
                    return .launch("fixture stopped")
                },
                terminate: {
                    terminating.open()
                    await finishStop.wait()
                    exited.open()
                })
        }
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            GatewayTestWebSocketTask()
        }
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            manager._testBeginGatewayStartGeneration()
            let generation = manager.gatewayStartGeneration
            let configuration = self.childConfiguration(port: port)
            let permits: @MainActor () -> Bool = {
                manager.permitsAppHostedChildStart(generation: generation, port: port)
            }
            var events: [GatewayChildSupervisor.Event] = []
            let onEvent: @MainActor (GatewayChildSupervisor.Event) -> Void = { events.append($0) }
            let first = try await supervisor.start(configuration: configuration, mayLaunch: permits, onEvent: onEvent)
            #expect(first == 4201)
            let stop = Task { await supervisor.stop() }
            defer { finishStop.open() }
            try await terminating.wait("previous fake child entered teardown")
            #expect(permits())
            // This main-actor task cannot run until the direct start below suspends on the held stop.
            Task { @MainActor in
                if withdraw { manager.desiredActive = false }
                finishStop.open()
            }
            do {
                let second = try await supervisor.start(
                    configuration: configuration, mayLaunch: permits, onEvent: onEvent)
                #expect(!withdraw && second == 4202)
            } catch {
                #expect(withdraw && error is CancellationError)
            }
            await stop.value
            #expect(launches == (withdraw ? 1 : 2))
            #expect(supervisor.processIdentifier == (withdraw ? nil : 4202))
            #expect(supervisor.isActive == !withdraw)
            #expect(events.isEmpty && manager.gatewayStartGeneration == generation)
            await supervisor.stop()
        }
    }

    @Test(.testWaitLimit, .gatewayTLSStoreIsolated, arguments: [false, true])
    func `cold attachment publishes the listener on the renewed local TLS route`(retireSelection: Bool) async throws {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "wss://127.0.0.1:\(port)"))
        let key = GatewayTLSRoute.storeKey(for: url)
        let old = String(repeating: "a", count: 64)
        let new = String(repeating: "b", count: 64)
        GatewayTLSStore.saveFingerprint(old, stableID: key)
        let failure = GatewayTLSValidationError(failure: .init(
            kind: .pinMismatch, host: "127.0.0.1", storeKey: key, expectedFingerprint: old,
            observedFingerprint: new, systemTrustOk: true, port: port), context: "fixture handshake")
        let rejectedSocket = GatewayTestWebSocketTask(receiveHook: { _, _ in throw failure })
        let first = Mutex<GatewayTestWebSocketTask?>(rejectedSocket)
        let reads = Mutex(0)
        let session = GatewayTestWebSocketSession {
            first.withLock { socket in
                defer { socket = nil }
                return socket
            } ?? self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { reads.withLock { $0 += 1 } })
        }
        // Construct the real store only after the fixture has installed its isolated TLS config.
        let selected = Mutex<GatewayEndpointStore?>(nil)
        let connection = GatewayConnection(testEndpointProvider: {
            let store = try #require(selected.withLock { $0 })
            if retireSelection, store.routeRevision == 1, GatewayTLSStore.loadFingerprint(stableID: key) == new {
                // Losing the endpoint also advances 1 -> 2, but returning to the same settings
                // does not restore the failed client's authority to finish the pin handoff.
                await store.setLocalUnavailableReason("fixture selection unavailable")
                await store.setLocalUnavailableReason(nil)
            }
            return try await store.requireEndpoint()
        }, currentEndpointRevision: { selected.withLock { $0?.routeRevision ?? 0 } },
        sessionBox: WebSocketSessionBox(session: session))
        var starts = 0
        let manager = GatewayProcessManager(childSupervisor: GatewayChildSupervisor(launcher: { _ in
            starts += 1
            throw CocoaError(.userCancelled)
        }))
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            if AppProfile.current.isActive {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
            }
            let config: [String: Any] = ["gateway": ["mode": "local", "port": port, "tls": ["enabled": true]]]
            try JSONSerialization.data(withJSONObject: config).write(to: OpenClawPaths.configURL, options: .atomic)
            let store = GatewayEndpointStore()
            selected.withLock { $0 = store }
            let before = try await connection.captureRequiredRoute()
            try #require(store.routeRevision == 1 && before.url == url)
            try #require(before.tls?.params.expectedFingerprint == old && !connection.hasConnectedServer)
            if retireSelection {
                do {
                    _ = try await connection.request(
                        method: "health", params: nil, timeoutMs: 0, ifCurrentRoute: before)
                    Issue.record("Expected the original socket to reject the old pin")
                } catch let error as GatewayTLSValidationError {
                    await #expect(throws: CancellationError.self) {
                        try await connection.renewedReadinessRoute(after: error, ifCurrentRoute: before)
                    }
                }
                let returned = try await store.requireEndpoint()
                #expect(returned.revision == 2 && returned.config.url == url)
                #expect(returned.tls?.params.expectedFingerprint == new)
                #expect(!connection.hasConnectedServer && session.snapshotMakeCount() == 1)
                #expect(reads.withLock { $0 } == 0 && starts == 0)
                return
            }
            manager.setActive(true)
            await manager.waitForStartupAttempt()
            let lease = try #require(await connection.captureServerLease())
            #expect(lease.route != before && lease.route.url == url && lease.endpointRevision == 2)
            #expect(store.routeRevision == 2 && connection.hasConnectedServer)
            #expect(lease.route.tls?.params.expectedFingerprint == new)
            #expect(connection.serverLeaseMatchesCurrentState(lease))
            #expect(GatewayTLSStore.loadFingerprint(stableID: key) == new)
            #expect(session.snapshotMakeCount() == 2 && rejectedSocket.snapshotSendCount() == 0)
            #expect(reads.withLock { $0 } == 2 && self.displaysAttachedPID(4343, manager: manager))
            #expect(manager.gatewayOwnership?.installation == .external && manager.gatewayOwnership?.port == port)
            #expect(!manager.permitsAppHostedChildStart(generation: manager.gatewayStartGeneration, port: port))
            #expect(starts == 0 && !manager.hasAppHostedGateway)
        }
    }

    @Test(
        .testWaitLimit, .gatewayTLSStoreIsolated,
        arguments: [false, true], ["owner", "other-writer", "authority", "credentials"])
    func `only the pin renewal owner can reattach the external listener`(
        requestFirst: Bool, scenario: String) async throws
    {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "wss://127.0.0.1:\(port)"))
        let key = GatewayTLSRoute.storeKey(for: url)
        let old = String(repeating: "a", count: 64)
        let new = String(repeating: "b", count: 64)
        GatewayTLSStore.saveFingerprint(old, stableID: key)
        let failure = GatewayTLSValidationError(failure: .init(
            kind: .pinMismatch, host: "127.0.0.1", storeKey: key, expectedFingerprint: old,
            observedFingerprint: new, systemTrustOk: true, port: port), context: "fixture reconnect")
        // The original answers startup health. Its optional snapshot reads stay pending until disconnect,
        // so a late heartbeat reply cannot turn Control back to connected after the shutdown frame.
        let original = GatewayTestWebSocketTask(sendHook: { task, message, _ in
            guard GatewayWebSocketTestSupport.requestMethod(from: message) == "health",
                  let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
            task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id, payload: #"{"ok":true}"#)))
        })
        let mismatch = Mutex(false)
        let rejected = GatewayTestWebSocketTask(receiveHook: { _, _ in
            mismatch.withLock { $0 = true }
            throw failure
        })
        let reads = Mutex(0)
        let replacement = self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { reads.withLock { $0 += 1 } })
        let automaticHandshake = AsyncTestGate()
        let releaseAutomatic = AsyncTestGate()
        let permitRepair = AsyncTestGate()
        defer {
            permitRepair.open()
            releaseAutomatic.open()
        }
        // The automatic attempt on the old client cannot supply the request's TLS failure.
        let parked = GatewayTestWebSocketTask(receiveHook: { _, _ in
            automaticHandshake.open()
            await releaseAutomatic.wait()
            throw CancellationError()
        })
        let sockets = Mutex(requestFirst ? [original, rejected, parked] : [original, rejected])
        let session = GatewayTestWebSocketSession {
            sockets.withLock { $0.isEmpty ? replacement : $0.removeFirst() }
        }
        let changedSelection = scenario == "authority" || scenario == "credentials"
        let needsFreshRequest = changedSelection || (requestFirst && scenario == "other-writer")
        let checkedSelection = AsyncTestGate()
        let otherWriter = Mutex(scenario == "other-writer")
        let selected = Mutex<GatewayEndpointStore?>(nil)
        let revision: @Sendable () -> UInt64 = { selected.withLock { $0?.routeRevision ?? 0 } }
        let connection = GatewayConnection(testEndpointProvider: {
            let store = try #require(selected.withLock { $0 })
            if requestFirst, mismatch.withLock({ $0 }) { await permitRepair.wait() }
            let endpoint = try await store.requireEndpoint()
            if mismatch.withLock({ $0 }), endpoint.tls?.params.expectedFingerprint == old, otherWriter.withLock({
                let pending = $0
                $0 = false
                return pending
            }) {
                // A second writer wins after the endpoint read but before the conditional repair.
                try #require(GatewayTLSStore.replaceFingerprint(new, ifCurrent: old, stableID: key))
            }
            if needsFreshRequest, endpoint.tls?.params.expectedFingerprint == new { checkedSelection.open() }
            if changedSelection, endpoint.tls?.params.expectedFingerprint == new {
                let token = scenario == "credentials" ? "fixture-replacement" : endpoint.config.token
                let authority = scenario == "authority" ? (endpoint.routeAuthority ?? 0) &+ 1 : endpoint.routeAuthority
                return .init(
                    config: (url, token, endpoint.config.password), tls: endpoint.tls,
                    previousReadyRevision: endpoint.previousReadyRevision, routeAuthority: authority,
                    deviceAuthGatewayID: endpoint.deviceAuthGatewayID, revision: endpoint.revision)
            }
            return endpoint
        }, currentEndpointRevision: revision, sessionBox: WebSocketSessionBox(session: session))
        var starts = 0
        let manager = GatewayProcessManager(childSupervisor: GatewayChildSupervisor(launcher: { _ in
            starts += 1
            throw CocoaError(.userCancelled)
        }))
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            let config: [String: Any] = ["gateway": ["mode": "local", "port": port, "tls": ["enabled": true]]]
            try JSONSerialization.data(withJSONObject: config).write(to: OpenClawPaths.configURL, options: .atomic)
            let store = GatewayEndpointStore()
            selected.withLock { $0 = store }
            if AppProfile.current.isActive {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
            }
            manager.setActive(true)
            await manager.waitForStartupAttempt()
            try #require(self.displaysAttachedPID(4343, manager: manager))
            let previous = try #require(await connection.captureServerLease())
            let generation = manager.gatewayStartGeneration
            try #require(previous.route.tls?.params.expectedFingerprint == old && session.latestTask() === original)
            try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
            let pushes = await connection.subscribe()
            var returning = !requestFirst
            if AppProfile.current.isActive {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4545))
            }
            var lookups = 0
            manager.recoveryListenerPresence = { requestedPort in
                #expect(requestedPort == port)
                return returning ? .present : .absent
            }
            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == port && host == url.host)
                lookups += 1
                return self.gatewayDescriptor(pid: 4545)
            }
            let subscribed: ControlChannel?
            if requestFirst {
                let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: revision)
                subscribed = control
                try await TestWait.observed("Control consumed the original hello") {
                    control.state == .connected && control.gatewayAccentReadTask != nil
                }
                // A final shutdown frame can reach Control before URLSession delivers its receive error.
                // Its recovery health call discovers the stopped socket; only that first handshake fails TLS.
                original.state = .suspended
                original.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.eventData(event: "shutdown", seq: 1)))
                try await automaticHandshake.wait("old client parked its automatic reconnect after the failed request")
                try await TestWait.observed("disconnect recovery withdrew the old listener") {
                    manager.status == .stopped && manager.existingGatewayDetails == nil
                }
                try #require(GatewayTLSStore.loadFingerprint(stableID: key) == old)
                try #require(!connection.serverLeaseMatchesCurrentState(previous) && starts == 0)
                returning = true
                permitRepair.open()
            } else {
                subscribed = nil
                original.emitReceiveFailure()
            }
            if needsFreshRequest {
                // A fresh caller may connect on someone else's pin or a changed selection, but cannot claim the old origin.
                try await checkedSelection.wait("renewal observed the independently selected endpoint")
                _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
            }
            let hello = await pushes.first { @Sendable delivery in
                if case .snapshot = delivery.push { return delivery.serverLease != previous }
                return false
            }
            let current = try #require(hello?.serverLease)
            try #require(hello?.isCurrent == true)
            try #require(await connection.captureServerLease() == current)
            try #require(current.route.url == url && current.route.tls?.params.expectedFingerprint == new)
            try #require(current.endpointRevision == 2 && !current.route.hasSameEndpointSettings(as: previous.route))
            try #require(!connection.serverLeaseMatchesCurrentState(previous) && session.latestTask() === replacement)
            try #require(mismatch.withLock { $0 } && rejected.snapshotSendCount() == 0)
            try #require(session.snapshotMakeCount() == (requestFirst ? 4 : 3))
            if requestFirst { try #require(parked.snapshotSendCount() == 0 && parked.snapshotCancelCount() > 0) }
            try #require(connection.serverLease(current, isLearnedPinRenewalOf: previous.route) == (scenario == "owner"))
            try #require(GatewayTLSStore.loadFingerprint(stableID: key) == new)
            if scenario == "authority" { try #require(current.route.authority != previous.route.authority) }
            if scenario == "credentials" {
                try #require(current.route.matches(config: (url, "fixture-replacement", nil)))
                try #require(!previous.route.matches(config: (url, "fixture-replacement", nil)))
            }
            let control = subscribed ?? ControlChannel(
                gateway: connection, processManager: manager, endpointRevision: revision)
            do {
                try await TestWait.observed("Control consumed the replacement hello") {
                    control.state == .connected && control.gatewayAccentReadTask != nil
                }
                await manager.waitForStartupAttempt()
                if scenario == "owner" {
                    #expect(self.displaysAttachedPID(4545, manager: manager) && lookups == 2)
                    // The original unbound read may be cancelled by Control adopting revision 2.
                    let healthReads = reads.withLock { $0 }
                    #expect(requestFirst ? (1...2).contains(healthReads) : healthReads == 1)
                } else {
                    #expect(manager.status == .stopped && manager.existingGatewayDetails == nil)
                    #expect(lookups == 0)
                    let before = reads.withLock { $0 }
                    if !requestFirst { #expect(before == 0) }
                    _ = try await control.health(ifCurrentServerLease: current)
                    await manager.waitForStartupAttempt()
                    let after = reads.withLock { $0 }
                    #expect(requestFirst ? after > before : after == 1)
                    #expect(lookups == 0 && manager.status == .stopped)
                }
                #expect(manager.desiredActive && manager.gatewayStartGeneration == generation && starts == 0)
                #expect(manager.gatewayOwnership?.installation == .external && manager.gatewayOwnership?.port == port)
                #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
            } catch {
                await control.disconnect()
                throw error
            }
            await control.disconnect()
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [false, true])
    func `only a peer connect denial retains external custody before hello`(denied: Bool) async throws {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let clock = ManualTestClock()
        let returned = Mutex(false)
        let healthReads = Mutex(0)
        let awaitingChallenge = AsyncTestGate()
        let release = AsyncTestGate()
        let supervisor = GatewayChildSupervisor(launcher: { _ in
            Issue.record("A wait for an external Gateway launched a child")
            throw CocoaError(.userCancelled)
        })
        let (session, connection, manager) = self.makeGatewayReadinessFixture(
            url: url, clock: clock, childSupervisor: supervisor, endpointRevision: { 1 })
        {
            if returned.withLock({ $0 }) {
                return self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { healthReads.withLock { $0 += 1 } })
            }
            return GatewayTestWebSocketTask(receiveHook: { socket, index in
                if !denied {
                    awaitingChallenge.open()
                    await release.wait()
                    throw URLError(.timedOut)
                }
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                let id = try #require(socket.snapshotConnectRequestID())
                return .data(GatewayWebSocketTestSupport.connectAuthFailureData(
                    id: id, detailCode: GatewayConnectAuthDetailCode.authTokenMissing.rawValue))
            })
        }
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            var listener: PortGuardian.Descriptor?
            manager.readinessListenerDescriptor = { _, _ in listener }
            manager.recoveryListenerPresence = { _ in listener == nil ? .absent : .present }
            manager._testBeginGatewayStartGeneration()
            manager.setTestingStatus(.starting)
            let generation = manager.gatewayStartGeneration
            let route = try await connection.captureRequiredRoute()
            try #require(manager.permitsAppHostedChildStart(generation: generation, port: port))
            let attach = Task { await manager.attachExistingGatewayIfAvailable(port: port, startGeneration: generation) }
            defer { release.open(); attach.cancel() }
            if !denied {
                try await awaitingChallenge.wait("cold socket awaited its first peer frame")
                await clock.waitForSleep(until: clock.now.advanced(by: .milliseconds(1500)))
                clock.advance(by: .seconds(2))
                release.open()
            }
            let handled = try await TestWait.value(of: attach, "cold attach-or-start decision")
            try #require(handled == denied)
            let initial = try #require(session.latestTask())
            try #require(initial.snapshotSendCount() == (denied ? 1 : 0))
            try #require(await connection.captureServerLease() == nil)
            try #require(manager.gatewayOwnership == nil && manager.existingGatewayDetails == nil)
            try #require(manager.permitsAppHostedChildStart(generation: generation, port: port) == !denied)
            guard denied else { return }
            try #require(await !manager.waitForGatewayReady(timeout: 0.5))
            for bareActivation in [false, true] {
                clock.advance(by: .seconds(60))
                if bareActivation { manager.setActive(true) } else { manager.setActive(true, source: .recovery) }
                try #require(manager.gatewayStartGeneration == generation)
                await manager.waitForStartupAttempt()
                try #require(manager.status == .stopped && manager.desiredActive)
                try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
            }

            listener = self.gatewayDescriptor(pid: 4545)
            returned.withLock { $0 = true }
            let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
            do {
                try await self.waitForControlSubscription(on: connection)
                // The status request opens the returning socket. Only its admitted hello starts reconciliation.
                await connection.clearConnectFailureBackoff()
                _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
                try await TestWait.observed("returning hello published the new listener PID") {
                    self.displaysAttachedPID(4545, manager: manager)
                }
                let lease = try #require(await connection.captureServerLease())
                #expect(lease.route == route && connection.serverLeaseMatchesCurrentState(lease))
                #expect(manager.gatewayOwnership?.installation == .external && manager.gatewayOwnership?.port == port)
                #expect(manager.gatewayStartGeneration == generation && !manager.hasAppHostedGateway)
                #expect(healthReads.withLock { $0 } == 1)
            } catch {
                await control.disconnect()
                throw error
            }
            await control.disconnect()
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [GatewayHosting.app, .service])
    func `initial port change settles startup for an explicit Retry`(_ hosting: GatewayHosting) async throws {
        let port = try self.availableGatewayPort()
        let newPort = port == 65535 ? port - 1 : port + 1
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let supervisor = GatewayChildSupervisor(launcher: { _ in
            Issue.record("Port drift must not launch a child")
            throw CocoaError(.userCancelled)
        })
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        try await self.withExternalGatewayFixture(
            port: port, connection: connection, manager: manager, hosting: hosting)
        {
            try #require(GatewayEnvironment.gatewayPort() == port)
            let entered = AsyncTestGate()
            let release = AsyncTestGate()
            var lookups: [Int] = []
            if hosting == .app {
                manager.stop(mutationCheck: { await release.wait() })
                manager._testSetLaunchAgentDisableWaitHook { entered.open() }
            }
            defer { manager._testSetLaunchAgentDisableWaitHook(nil) }
            manager.readinessListenerDescriptor = { requestedPort, host in
                if hosting == .service { #expect(host == nil) }
                lookups.append(requestedPort)
                entered.open()
                await release.wait()
                return nil
            }
            manager.recoveryListenerPresence = { _ in
                Issue.record("Port drift must settle before further listener inspection")
                return .unknown
            }
            let root = AppProfile.current.stateDirectoryURL().appendingPathComponent("runtime/test")
            manager.desiredActive = true
            manager.startIfNeeded(appRuntime: BundledRuntime(root: root))
            let start = Task {
                await manager.waitForStartupAttempt()
                entered.open() // Diagnose a short-circuited start rather than waiting for the suite deadline.
            }
            defer { release.open(); start.cancel() }
            try await entered.wait("startup awaiting disable or first listener lookup")
            try #require(manager.status == .starting && manager.gatewayOwnership == nil)
            try #require(lookups == (hosting == .app ? [] : [port]))
            let generation = manager.gatewayStartGeneration
            let config = Data(#"{"gateway":{"mode":"local","port":\#(newPort)}}"#.utf8)
            try config.write(to: OpenClawPaths.configURL, options: .atomic)
            try #require(GatewayEnvironment.gatewayPort() == newPort)
            release.open()
            try await TestWait.value(of: start, "startup settled after port change")

            let reason = try #require(manager.lastFailureReason)
            #expect(manager.status == .failed(reason) && reason.contains("Retry"))
            #expect(reason.contains(String(port)) && reason.contains(String(newPort)))
            #expect(manager.desiredActive && manager.gatewayStartGeneration == generation)
            #expect(manager.gatewayOwnership == nil && !manager.hasAppHostedGateway)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
            #expect(try Data(contentsOf: OpenClawPaths.configURL) == config)
            #expect(lookups == (hosting == .app ? [] : [port]))

            if hosting == .service {
                manager.readinessListenerDescriptor = { [weak manager] requestedPort, host in
                    #expect(host == nil)
                    lookups.append(requestedPort)
                    manager?.desiredActive = false // Withdraw after proving admission, before any service action.
                    return nil
                }
                manager.setActive(true, source: .request)
                await manager.waitForStartupAttempt()
                #expect(lookups == [port, newPort] && manager.gatewayStartGeneration == generation + 1)
                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
            }
        }
    }

    @Test(.testWaitLimit, arguments: [
        "unknown", "absent", "present", "port-change", "port-change-after-launch", "new-start", "stop",
    ].filter { !AppProfile.current.isActive || !$0.hasPrefix("port-change") })
    func `app-hosted port inspection fences auth and launch`(_ scenario: String) async throws {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let launchFailure = "Fixture child could not start; retry after repairing the runtime."
        let afterLaunch = scenario == "port-change-after-launch"
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        let exited = AsyncTestGate()
        let terminatedPorts = Mutex<[Int]>([])
        var launchedPorts: [Int] = []
        let supervisor = GatewayChildSupervisor(launcher: { configuration in
            launchedPorts.append(configuration.port)
            guard afterLaunch else {
                throw NSError(domain: "FixtureLaunch", code: 1, userInfo: [NSLocalizedDescriptionKey: launchFailure])
            }
            return .init(
                waitUntilStarted: {
                    entered.open()
                    await release.wait()
                    return 4217
                },
                wait: {
                    await exited.wait()
                    return .launch("fixture stopped")
                },
                terminate: {
                    terminatedPorts.withLock { $0.append(configuration.port) }
                    exited.open()
                })
        })
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            let config = OpenClawPaths.configURL
            let before = try Data(contentsOf: config)
            let root = AppProfile.current.stateDirectoryURL().appendingPathComponent("runtime/test")
            let runtime = BundledRuntime(root: root)
            if scenario == "present", AppProfile.current.isActive {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
            }
            var inspected = false
            manager.readinessListenerDescriptor = { _, _ in
                scenario == "present" ? self.gatewayDescriptor(pid: 4343) : nil
            }
            manager.recoveryListenerPresence = { requestedPort in
                #expect(requestedPort == port)
                inspected = true
                if !afterLaunch {
                    entered.open()
                    await release.wait()
                }
                switch scenario {
                case "unknown": return .unknown
                case "present": return .present
                default: return .absent
                }
            }
            let start = Task {
                defer { entered.open() } // Diagnose an early return rather than waiting for the suite deadline.
                manager._testBeginGatewayStartGeneration()
                manager.setTestingStatus(.starting)
                await manager.startAppHostedGateway(startGeneration: manager.gatewayStartGeneration, runtime: runtime)
            }
            defer { release.open(); start.cancel() }
            try await entered.wait("app-hosted startup reached listener inspection or PID delivery")
            try #require(inspected && manager.status == .starting)
            if afterLaunch {
                try #require(launchedPorts == [port] && supervisor.isActive && supervisor.processIdentifier == nil)
            }
            let generation = manager.gatewayStartGeneration
            let newPort = port == 65535 ? port - 1 : port + 1
            if afterLaunch || scenario == "port-change" {
                // withGatewayConfig restores this override when the fixture exits.
                setenv("OPENCLAW_GATEWAY_PORT", String(newPort), 1)
                try #require(GatewayEnvironment.gatewayPort() == newPort)
            }
            if scenario == "new-start" { manager._testBeginGatewayStartGeneration() }
            if scenario == "stop" { manager.setActive(false) }
            release.open()
            try await TestWait.value(of: start, "old admission settled")
            await manager.waitForPendingLaunchAgentDisable()
            #expect(launchedPorts == (afterLaunch || scenario == "absent" ? [port] : []))
            #expect(!manager.hasAppHostedGateway)
            if afterLaunch {
                #expect(terminatedPorts.withLock { $0 } == [port] && !supervisor.isActive)
                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().allSatisfy { $0.first == "status" })
                if supervisor.isActive { await supervisor.stop() } // Drain the fake even on a regression.
            } else if scenario != "absent" {
                #expect(try Data(contentsOf: config) == before)
            }
            switch scenario {
            case "unknown", "port-change", "port-change-after-launch":
                let reason = try #require(manager.lastFailureReason)
                #expect(manager.status == .failed(reason) && reason.contains("Retry") && reason.contains(String(port)))
                if scenario != "unknown" { #expect(reason.contains(String(newPort))) }
                #expect(manager.gatewayStartGeneration == generation)
            case "absent": #expect(manager.status == .failed(launchFailure))
            case "present": #expect(self.displaysAttachedPID(4343, manager: manager))
            case "new-start", "stop":
                #expect(manager.gatewayStartGeneration > generation && manager.lastFailureReason == nil)
                #expect(manager.status == (scenario == "stop" ? .stopped : .starting))
            default: Issue.record("Unexpected scenario: \(scenario)")
            }
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [false, true])
    func `Retry attaches to changed same-port settings after suspended initial discovery`(
        changeToken: Bool) async throws
    {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let otherURL = try #require(URL(string: "ws://127.0.0.2:\(port)"))
        let source = GatewayConnectionEndpointSource(url: url)
        let session = GatewayTestWebSocketSession { self.gatewayTask(healthSucceedsAfter: 0) }
        let connection = GatewayConnection(
            testEndpointProvider: { source.snapshot() }, sessionBox: WebSocketSessionBox(session: session))
        let manager = GatewayProcessManager(childSupervisor: GatewayChildSupervisor(launcher: { _ in
            Issue.record("Changing the route during discovery must not launch a child")
            throw CocoaError(.userCancelled)
        }))
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            let entered = AsyncTestGate()
            let release = AsyncTestGate()
            defer { release.open() }
            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == port && host == url.host)
                entered.open()
                await release.wait()
                return self.gatewayDescriptor(pid: 4343)
            }
            manager.setActive(true)
            try await entered.wait("initial listener lookup on the original route")
            try #require(manager.status == .starting && manager.gatewayOwnership == nil)
            let generation = manager.gatewayStartGeneration
            let next = GatewayConnection.EndpointSnapshot(
                config: (changeToken ? url : otherURL, changeToken ? "fixture-replacement" : nil, nil),
                routeAuthority: nil)
            source.setEndpoint(next)
            release.open()
            await manager.waitForStartupAttempt()
            let reason = try #require(manager.lastFailureReason)
            try #require(manager.status == .failed(reason) && reason.contains("Retry"))
            try #require(manager.desiredActive && manager.gatewayStartGeneration == generation)
            try #require(manager.existingGatewayDetails == nil && manager.gatewayOwnership == nil)

            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == port && host == next.config.url.host)
                return self.gatewayDescriptor(pid: 4545)
            }
            manager.setActive(true, source: .request)
            await manager.waitForStartupAttempt()
            let lease = try #require(await connection.captureServerLease())
            #expect(lease.route.matches(config: next.config))
            #expect(self.displaysAttachedPID(4545, manager: manager))
            #expect(manager.gatewayStartGeneration > generation && !manager.hasAppHostedGateway)
        }
    }

    @Test(.testWaitLimit, arguments: [false, true])
    func `app startup admits a child on a clear wildcard bind including during service handoff`(
        serviceHandoff: Bool) async throws
    {
        let port = try self.fixtureGatewayPort()
        let session = GatewayTestWebSocketSession {
            GatewayTestWebSocketTask(receiveHook: { _, _ in throw URLError(.cannotConnectToHost) })
        }
        let connection = GatewayConnection(testEndpointProvider: {
            try GatewayEndpointStore.localEndpoint(hostingBesideRemotePrimary: false)
        }, sessionBox: WebSocketSessionBox(session: session))
        var launchedPorts: [Int] = []
        let manager = GatewayProcessManager(childSupervisor: GatewayChildSupervisor(launcher: { configuration in
            launchedPorts.append(configuration.port)
            throw CocoaError(.userCancelled) // Stop at the launch boundary; never start a process.
        }))
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)
        try await self.withExternalGatewayFixture(
            port: port, connection: connection, manager: manager, hosting: serviceHandoff ? .service : .app)
        {
            let config = OpenClawPaths.configURL
            let root: [String: Any] = ["gateway": ["mode": "local", "port": port, "bind": "custom", "customBindHost": "0.0.0.0"]]
            try JSONSerialization.data(withJSONObject: root).write(to: config, options: .atomic)
            let route = try await connection.captureRequiredRoute()
            #expect(route.url.host == "127.0.0.1" && route.url.port == port)
            manager.readinessListenerDescriptor = { _, _ in nil }
            // #161709: normal bundled startup must launch its own child when the configured port is clear.
            manager.recoveryListenerPresence = { requestedPort in requestedPort == port ? .absent : .unknown }
            AppDefaults.standard.set(GatewayHosting.app.rawValue, forKey: GatewayHosting.defaultsKey)
            manager.desiredActive = true
            let rootURL = AppProfile.current.stateDirectoryURL().appendingPathComponent("runtime/test")
            let runtime = BundledRuntime(root: rootURL)
            // After service removal, startHostingChange admits startup and restores its guard in this actor turn.
            try #require(!manager.defersPassiveBundledRuntimeRepair)
            manager.startIfNeeded(appRuntime: runtime)
            manager.hostingChangeInProgress = serviceHandoff
            defer { manager.hostingChangeInProgress = false }
            await manager.waitForStartupAttempt()
            #expect(launchedPorts == [port] && !manager.hasAppHostedGateway)
            let gateway = try #require(OpenClawConfigFile.loadDict()["gateway"] as? [String: Any])
            #expect(gateway["customBindHost"] as? String == "0.0.0.0")
        }
    }

    @Test(.testWaitLimit)
    func `recovery probe distinguishes bound and listening sockets with a minimal PATH`() async throws {
        let socket = try self.boundGatewaySocket()
        defer { try? socket.handle.close() }
        let guardian = PortGuardian(recordStoreFactory: { throw CocoaError(.featureUnsupported) })
        let env = ["PATH": "/usr/bin:/bin"]

        let bound = await guardian.recoveryListenerPresence(on: socket.port, env: env)
        #expect(bound == .absent)
        try #require(Darwin.listen(socket.handle.fileDescriptor, 1) == 0)
        let listening = await guardian.recoveryListenerPresence(on: socket.port, env: env)
        #expect(listening == .present)
    }

    @Test(.testWaitLimit, arguments: ["unchanged", "port-change", "stop", "new-generation"].filter {
        !AppProfile.current.isActive || $0 != "port-change"
    })
    func `unknown final port inspection cannot reuse or replace an already owned child`(
        scenario: String) async throws
    {
        let port = try self.fixtureGatewayPort()
        let otherPort = port == 65535 ? port - 1 : port + 1
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let exited = AsyncTestGate()
        let terminations = Mutex(0)
        var launches: [Int] = []
        let supervisor = GatewayChildSupervisor(launcher: { configuration in
            launches.append(configuration.port)
            return .init(
                waitUntilStarted: { 4217 },
                wait: {
                    await exited.wait()
                    return .launch("fixture stopped")
                },
                terminate: {
                    terminations.withLock { $0 += 1 }
                    exited.open()
                })
        })
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            GatewayTestWebSocketTask()
        }
        try await self.withExternalGatewayFixture(
            port: port, connection: connection, manager: manager, fakeSupervisorToDrain: supervisor)
        {
            let pid = try await supervisor.start(configuration: self.childConfiguration(port: otherPort)) { _ in }
            try #require(pid == 4217 && manager.gatewayOwnership == nil)
            let before = try Data(contentsOf: OpenClawPaths.configURL)
            let entered = AsyncTestGate()
            let release = AsyncTestGate()
            let allowStop = AsyncTestGate()
            var inspections: [Int] = []
            manager.recoveryListenerPresence = { requestedPort in
                inspections.append(requestedPort)
                entered.open()
                await release.wait()
                return .unknown
            }
            manager._testBeginGatewayStartGeneration()
            manager.setTestingStatus(.starting)
            let generation = manager.gatewayStartGeneration
            let root = AppProfile.current.stateDirectoryURL().appendingPathComponent("runtime/test")
            let start = Task {
                defer { entered.open() }
                await manager.startAppHostedGateway(
                    startGeneration: generation, port: port, runtime: BundledRuntime(root: root))
            }
            defer { release.open(); allowStop.open(); start.cancel() }
            try await entered.wait("final listener lookup with an already owned PID")
            try #require(inspections == [port] && manager.status == .starting)
            switch scenario {
            case "stop": manager.stop(mutationCheck: { await allowStop.wait() })
            case "new-generation": manager._testBeginGatewayStartGeneration()
            case "port-change":
                setenv("OPENCLAW_GATEWAY_PORT", String(otherPort), 1)
                try #require(GatewayEnvironment.gatewayPort() == otherPort)
            default: break
            }
            release.open()
            try await TestWait.value(of: start, "unknown inspection settled without assuming port custody")
            #expect(launches == [otherPort] && terminations.withLock { $0 } == 0)
            #expect(supervisor.processIdentifier == pid && manager.gatewayOwnership == nil)
            #expect(try Data(contentsOf: OpenClawPaths.configURL) == before)
            if scenario == "stop" || scenario == "new-generation" {
                #expect(manager.gatewayStartGeneration > generation && manager.lastFailureReason == nil)
                #expect(manager.status == (scenario == "stop" ? .stopped : .starting))
            } else {
                let reason = try #require(manager.lastFailureReason)
                #expect(manager.status == .failed(reason) && reason.contains("Stop") && reason.contains("Retry"))
                #expect(reason.contains(String(scenario == "port-change" ? otherPort : port)))
                #expect(manager.desiredActive && manager.gatewayStartGeneration == generation)
            }
            allowStop.open()
            await manager.waitForPendingLaunchAgentDisable()
            if scenario == "stop" {
                #expect(terminations.withLock { $0 } == 1 && supervisor.processIdentifier == nil)
            }
        }
    }

    enum InitialHealthSocket: CaseIterable, Sendable {
        case disconnected, delayedRouteRejection, connected, connectedUnavailable, helloOnly, earlyLeasedReady,
             earlyLeasedUnavailable
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: InitialHealthSocket.allCases)
    func `initial external responder suppresses launch when its socket retires during discovery`(
        _ socket: InitialHealthSocket) async throws
    {
        try await self.checkInitialResponderRetirement(beforeCapture: socket, hasListener: false, superseded: false)
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [false, true], [false, true])
    func `retired initial external readiness handles attachment without starting a competitor`(
        hasListener: Bool, superseded: Bool) async throws
    {
        try await self.checkInitialResponderRetirement(hasListener: hasListener, superseded: superseded)
    }

    private func checkInitialResponderRetirement(
        beforeCapture socket: InitialHealthSocket? = nil, hasListener: Bool, superseded: Bool) async throws
    {
        let beforeCapture = socket != nil
        let delayedRouteRejection = socket == .delayedRouteRejection
        let helloOnly = socket == .helloOnly
        let earlyControl = helloOnly || socket == .earlyLeasedReady || socket == .earlyLeasedUnavailable
        let expectedInitialHealth = helloOnly ? 0 : (beforeCapture ? 1 : 2)
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let clock = ManualTestClock()
        var childStarts = 0
        let supervisor = GatewayChildSupervisor(clock: clock, launcher: { _ in
            childStarts += 1
            throw CocoaError(.userCancelled)
        })
        let manager = GatewayProcessManager(readinessClock: clock, childSupervisor: supervisor)
        let retireNow = AsyncTestGate()
        let resumeAttachment = AsyncTestGate()
        let holdNextEndpointRead = Mutex(false)
        let initialHealth = Mutex(0)
        let reconnecting = AsyncTestGate()
        let releaseHello = AsyncTestGate()
        let replacementProbe = AsyncTestGate()
        let releaseHealth = AsyncTestGate()
        let replacementHealth = Mutex(0)
        let useReplacement = Mutex(false)
        let session = GatewayTestWebSocketSession {
            if useReplacement.withLock({ $0 }) {
                reconnecting.open()
                return self.gatewayTask(
                    healthSucceedsAfter: 0, healthPayloads: [#"{"coreReady":true}"#], connectGate: releaseHello,
                    healthResponseGates: [releaseHealth], firstHealthRequest: replacementProbe,
                    onHealthRequest: { replacementHealth.withLock { $0 += 1 } })
            }
            return self.gatewayTask(
                healthSucceedsAfter: socket == .connectedUnavailable || socket == .earlyLeasedUnavailable ? 1 : 0,
                rejectedHealthRequest: delayedRouteRejection ? (1, "UNAVAILABLE") : nil,
                healthPayloads: [#"{"coreReady":true}"#],
                onHealthRequest: {
                    initialHealth.withLock { $0 += 1 }
                    if beforeCapture, !earlyControl { holdNextEndpointRead.withLock { $0 = true } }
                })
        }
        let connection = GatewayConnection(testEndpointProvider: {
            // With no other caller, the first endpoint read after dispatch postvalidates this RPC:
            // the route for cold discovery, or the physical lease for an already connected client.
            if holdNextEndpointRead.withLock({ armed in
                defer { armed = false }
                return armed
            }) {
                retireNow.open()
                await resumeAttachment.wait()
            }
            return .init(config: (url, nil, nil), routeAuthority: nil, revision: 1)
        }, currentEndpointRevision: { 1 }, sessionBox: WebSocketSessionBox(session: session))
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)

        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            var listener = hasListener ? self.gatewayDescriptor(pid: 4343) : nil
            var descriptorReads = 0
            manager.readinessListenerDescriptor = { requestedPort, _ in
                #expect(requestedPort == port)
                descriptorReads += 1
                if earlyControl, descriptorReads == 1 {
                    // Startup has inspected the empty port, but hasn't received the result or sent a probe.
                    retireNow.open()
                    await resumeAttachment.wait()
                    return nil
                }
                return listener
            }
            manager._testBeginGatewayStartGeneration()
            manager.setTestingStatus(.starting)
            let generation = manager.gatewayStartGeneration
            let route = try await connection.captureRequiredRoute()
            try #require(!connection.hasConnectedServer)
            if let socket, socket != .disconnected, !delayedRouteRejection, !helloOnly {
                _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
                let connected = try #require(await connection.captureServerLease())
                try #require(connected.route == route)
                try #require(manager.gatewayOwnership == nil)
                try #require(initialHealth.withLock { $0 } == 0)
            }

            let attach = Task {
                if beforeCapture {
                    // The first real lookup returns nil: exercise the attach-or-launch decision, not a synthetic terminal.
                    return await manager.attachExistingGatewayIfAvailable(port: port, startGeneration: generation)
                }
                let context = manager.gatewayReadinessContext(
                    purpose: .attach, port: port, generation: generation, readinessPID: listener?.pid)
                let terminal = await manager.observeGatewayReadiness(
                    context: context, deadlinePolicy: .fixed(timeout: 2), clock: clock)
                guard case let .externalReady(_, _, _, server) = terminal else {
                    Issue.record("Expected the initial exact-lease health reply before publication")
                    retireNow.open()
                    return false
                }
                #expect(connection.serverLeaseMatchesCurrentState(server.lease))
                retireNow.open()
                await resumeAttachment.wait()
                #expect(!connection.serverLeaseMatchesCurrentState(server.lease))
                return await manager.finishExistingGatewayAttachment(terminal, context: context, hasListener: hasListener)
            }
            defer {
                resumeAttachment.open()
                releaseHello.open()
                releaseHealth.open()
            }
            let firstSocketGeneration: UInt64
            do {
                try await retireNow.wait("initial attach reached its socket retirement boundary")
                if earlyControl {
                    try #require(initialHealth.withLock { $0 } == 0)
                    var probes = 0
                    manager.recoveryListenerPresence = { _ in
                        probes += 1
                        return .unknown
                    }
                    weak var initialSubscriber: ControlChannel?
                    do {
                        let control = ControlChannel(
                            gateway: connection, processManager: manager, endpointRevision: { 1 })
                        initialSubscriber = control
                        if helloOnly {
                            // Deliver a fresh hello while startup's empty-listener read is suspended.
                            try #require(manager.permitsAppHostedChildStart(generation: generation, port: port))
                            try await self.waitForControlSubscription(on: connection)
                            _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
                        }
                        try await TestWait.observed("initial Control received the local hello") {
                            control.state == .connected
                        }
                        let lease = try #require(await connection.captureServerLease())
                        try #require(lease.route == route && connection.serverLeaseMatchesCurrentState(lease))
                        if helloOnly {
                            // The native snapshot handler scheduled this after admitting the hello.
                            try #require(control.gatewayAccentReadTask != nil)
                            try #require(initialHealth.withLock { $0 } == 0 && listener == nil)
                            #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                        } else if socket == .earlyLeasedUnavailable {
                            do {
                                _ = try await control.health(ifCurrentServerLease: lease)
                                Issue.record("Expected structured health rejection")
                            } catch let ControlChannelError.badResponse(message) {
                                try #require(message.contains("health: [UNAVAILABLE]"))
                            }
                        } else {
                            let data = try await control.health(ifCurrentServerLease: lease)
                            try #require(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == true)
                        }
                        await manager.waitForStartupAttempt()
                        try #require(probes == (helloOnly ? 0 : 1) && manager.status == .starting)
                        try #require(manager.gatewayOwnership == nil && manager.existingGatewayDetails == nil)
                    }
                    // Do not disconnect the configured client. Only its physical socket is about to retire;
                    // releasing this subscriber excludes its automatic disconnect recovery from the return.
                    try await TestWait.state("initial Control subscriber released") { initialSubscriber == nil }
                }
                try #require(initialHealth.withLock { $0 } == expectedInitialHealth)
                if beforeCapture {
                    try #require(descriptorReads == 1)
                    try #require(listener == nil)
                }
                let first = try #require(session.latestTask())
                firstSocketGeneration = try #require(await connection.socketGenerationState.activeGeneration)
                useReplacement.withLock { $0 = true }
                first.emitReceiveFailure()
                try await reconnecting.wait("same client reconnecting with the replacement hello held")
                try #require(await connection.socketGenerationState.activeGeneration == nil)
                try #require(await connection.isCurrentRoute(route))
                if delayedRouteRejection {
                    // The old health rejection is still held in route postvalidation. Buffer verified
                    // ready on the replacement with an inconclusive listener, then let discovery wake it.
                    manager.recoveryListenerPresence = { _ in listener == nil ? .unknown : .present }
                    let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
                    do {
                        try await self.waitForControlSubscription(on: connection)
                        releaseHello.open()
                        try await TestWait.observed("native Control admitted the replacement hello") {
                            control.state == .connected && control.gatewayAccentReadTask != nil
                        }
                        let replacement = try #require(await connection.captureServerLease())
                        try #require(replacement.route == route && replacement.socketGeneration != firstSocketGeneration)
                        try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                        releaseHealth.open()
                        let data = try await control.health(ifCurrentServerLease: replacement)
                        try #require(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == true)
                        await manager.waitForStartupAttempt()
                        try #require(manager.status == .starting && manager.gatewayOwnership == nil)
                        listener = self.gatewayDescriptor(pid: 4545)
                        resumeAttachment.open()
                        try #require(try await TestWait.value(of: attach, "old route-only rejection delivered"))
                        await manager.waitForStartupAttempt()
                        #expect(self.displaysAttachedPID(4545, manager: manager))
                        #expect(manager.gatewayOwnership?.installation == .external)
                        #expect(connection.serverLeaseMatchesCurrentState(replacement))
                        #expect(replacementHealth.withLock { $0 } == 1 && childStarts == 0)
                    } catch {
                        resumeAttachment.open()
                        await control.disconnect()
                        throw error
                    }
                    await control.disconnect()
                    return
                }
                if superseded { manager._testBeginGatewayStartGeneration() }
                resumeAttachment.open()
                try #require(try await TestWait.value(of: attach, "retired external responder handled by initial attach"))
            } catch {
                attach.cancel()
                resumeAttachment.open()
                releaseHello.open()
                releaseHealth.open()
                _ = await attach.value
                throw error
            }
            #expect(manager.existingGatewayDetails == nil)
            #expect(manager.gatewayOwnership == nil)
            #expect(manager.gatewayStartTask == nil)
            #expect(!manager.hasAppHostedGateway)
            #expect(childStarts == 0)
            if superseded {
                #expect(manager.status == .starting)
                #expect(manager.lastFailureReason == nil)
                return
            }
            // An unverified responder may suppress launch, never display a healthy attachment.
            switch manager.status {
            case .failed, .stopped, .starting: break
            case .running, .attachedExisting:
                Issue.record("Retired initial socket published a healthy attachment")
                return
            }
            listener = nil
            var absentChecks = 0
            manager.recoveryListenerPresence = { requestedPort in
                #expect(requestedPort == port)
                if listener != nil { return .present }
                absentChecks += 1
                return .absent
            }
            for expectedChecks in 1...2 {
                if expectedChecks == 2 { clock.advance(by: .seconds(60)) }
                if expectedChecks == 1 {
                    manager.setActive(true, source: .recovery)
                } else {
                    manager.setActive(true)
                }
                // Do not join an incorrectly admitted, new fake-clock startup.
                try #require(manager.gatewayStartGeneration == generation)
                let recovery = try #require(manager.gatewayStartTask)
                try await TestWait.value(of: recovery, "passive recovery checked the empty listener")
                try #require(absentChecks == expectedChecks)
                #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                try #require(manager.status == .stopped)
                try #require(manager.gatewayStartGeneration == generation)
                try #require(childStarts == 0)
            }

            let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
            do {
                try await self.waitForControlSubscription(on: connection)
                listener = self.gatewayDescriptor(pid: 4545)
                releaseHello.open()
                try await replacementProbe.wait("subscribed hello dispatched health on the replacement socket")
                let replacement = try #require(await connection.captureServerLease())
                try #require(control.state == .connected)
                try #require(replacement.route == route)
                try #require(replacement.endpointRevision == 1)
                try #require(replacement.socketGeneration != firstSocketGeneration)
                try #require(manager.status == .stopped)
                try #require(manager.existingGatewayDetails == nil)
                releaseHealth.open()
                try await TestWait.observed("exact-lease health published the returning listener") {
                    self.displaysAttachedPID(4545, manager: manager)
                }
                #expect(connection.serverLeaseMatchesCurrentState(replacement))
                #expect(session.snapshotMakeCount() == 2)
                #expect(replacementHealth.withLock { $0 } == 1)
                #expect(initialHealth.withLock { $0 } == expectedInitialHealth)
                #expect(manager.gatewayOwnership?.installation == .external)
                #expect(manager.gatewayOwnership?.port == port)
                #expect(manager.desiredActive)
                #expect(manager.gatewayStartGeneration == generation)
                #expect(childStarts == 0)
            } catch {
                releaseHello.open()
                releaseHealth.open()
                await control.disconnect()
                throw error
            }
            await control.disconnect()
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [
        "outage", "replacement", "fast-return", "late-ready", "fast-late-ready", "overlapping-absence", "failed-audit",
        "retry-during-wait", "concurrent-ready", "ordered-probe",
        "ordered-probe-unavailable", "leased-ready-then-unavailable", "leased-ready-then-cancel", "stable-pid",
        "leased-ready-then-cancel-in-flight", "audit-first", "hello-absent", "hello-unknown",
    ])
    func `app recovery waits for an external Gateway to return without launching a child`(scenario: String) async throws {
        try await self.checkExternalRecovery(scenario: scenario)
    }

    @Test(.testWaitLimit)
    func `passive bundled update keeps external custody through an empty port and replacement hello`() async throws {
        let stagedApp = Bundle.main.bundleIdentifier == "ai.openclaw.mac.recovery-fixture"
        if stagedApp {
            // The app-host runner owns this named profile and its home. SwiftPM has no app payload to seed.
            try #require(BundledRuntime.isBundledApp && AppProfile.current.isActive)
            try #require(AppProfile.current.stateDirectoryURL().resolvingSymlinksInPath() ==
                OpenClawPaths.stateDirURL.resolvingSymlinksInPath())
            _ = try await BundledRuntime.seed()
        }
        try await self.checkExternalRecovery(scenario: "remembered-managed", stagedApp: stagedApp)
    }

    @Test(.enabled(if: Bundle.main.bundleIdentifier == "ai.openclaw.mac.recovery-fixture"))
    func `passive bundled update replaces its supervised managed child`() async throws {
        try #require(BundledRuntime.isBundledApp && AppProfile.current.isActive)
        try #require(AppProfile.current.stateDirectoryURL().resolvingSymlinksInPath() ==
            OpenClawPaths.stateDirURL.resolvingSymlinksInPath())
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let listening = Mutex<Int32?>(nil)
        var launches: [Int] = []
        let terminated = Mutex<[Int32]>([])
        let supervisor = GatewayChildSupervisor { configuration in
            launches.append(configuration.port)
            let pid = Int32(4200 + launches.count)
            let exited = AsyncTestGate()
            return .init(
                waitUntilStarted: {
                    listening.withLock { $0 = pid }
                    return pid
                },
                wait: {
                    await exited.wait()
                    return .launch("fixture stopped")
                },
                terminate: {
                    listening.withLock { $0 = nil }
                    terminated.withLock { $0.append(pid) }
                    exited.open()
                })
        }
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            guard listening.withLock({ $0 != nil }) else {
                return GatewayTestWebSocketTask(receiveHook: { _, _ in throw URLError(.cannotConnectToHost) })
            }
            return self.gatewayTask(healthSucceedsAfter: 0)
        }
        try await self.withExternalGatewayFixture(
            port: port, connection: connection, manager: manager, fakeSupervisorToDrain: supervisor)
        {
            manager.readinessListenerDescriptor = { _, _ in
                listening.withLock { $0 }.map { self.gatewayDescriptor(pid: $0) }
            }
            manager.recoveryListenerPresence = { _ in listening.withLock { $0 == nil ? .absent : .present } }
            let original = try await supervisor.start(
                configuration: self.childConfiguration(port: port), onEvent: { _ in })
            manager.gatewayOwnership = (port, .managed)
            manager.desiredActive = true
            manager.setTestingStatus(.running(details: "pid \(original)"))
            let generation = manager.gatewayStartGeneration
            try #require(original == 4201 && manager.usesSeededGateway && manager.bundledUpdateTask == nil)

            let activation = try await manager.prepareBundledRuntimeAfterUpdate(source: .recovery)

            #expect(activation == .ready && manager.desiredActive)
            #expect(terminated.withLock { $0 } == [original] && launches == [port, port])
            #expect(manager.gatewayStartGeneration > generation && supervisor.processIdentifier == 4202)
            #expect(manager.status == .running(details: "pid 4202") && manager.installation == .managed)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().allSatisfy { $0.first == "status" })
        }
    }

    private func checkExternalRecovery(scenario: String, stagedApp: Bool = false) async throws {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let clock = ManualTestClock()
        var childStarts = 0
        let supervisor = GatewayChildSupervisor(clock: clock, launcher: { _ in
            childStarts += 1
            throw CocoaError(.userCancelled)
        })
        let rememberedManaged = scenario == "remembered-managed"
        let installation: GatewayProcessManager.Installation = rememberedManaged ? .managed : .external
        let stablePID = scenario == "stable-pid"
        let returnedPID: Int32 = stablePID ? 4343 : (scenario == "replacement" ? 4444 : 4545)
        let fastLateReady = scenario == "fast-late-ready" || stablePID
        let lateReady = scenario == "late-ready" || fastLateReady
        let orderedUnavailable = scenario == "ordered-probe-unavailable"
        let checkHelloPresence = scenario == "hello-absent" || scenario == "hello-unknown"
        let fastReturn = scenario == "fast-return" || fastLateReady || orderedUnavailable || checkHelloPresence
        let overlappingAbsence = scenario == "overlapping-absence"
        let leasedUnavailable = scenario == "leased-ready-then-unavailable"
        let cancelInFlight = scenario == "leased-ready-then-cancel-in-flight"
        let cancelledCaller = scenario == "leased-ready-then-cancel" || cancelInFlight
        let concurrentReady = scenario == "concurrent-ready" || leasedUnavailable || cancelledCaller
        let orderedProbe = scenario == "ordered-probe" || orderedUnavailable
        let auditFirst = scenario == "audit-first"
        let ready = #"{"coreReady":true}"#
        let notReady = #"{"coreReady":false}"#
        // Request 1 is dispatched first but its reply arrives after request 2.
        let payloads = scenario == "ordered-probe" ? [notReady, ready, #"{"ok":false,"coreReady":true}"#, ready] :
            (lateReady ? [notReady, ready] : [ready])
        let replacementListening = Mutex(false)
        let replacementConnecting = AsyncTestGate()
        let releaseHello = AsyncTestGate()
        let probeDispatched = AsyncTestGate()
        let releaseProbe = AsyncTestGate()
        let rejectionSent = AsyncTestGate()
        let replacementHealthRequests = Mutex(0)
        let session = GatewayTestWebSocketSession {
            guard replacementListening.withLock({ $0 }) else { return self.gatewayTask(healthSucceedsAfter: 0) }
            replacementConnecting.open()
            return self.gatewayTask(
                healthSucceedsAfter: orderedUnavailable ? 1 : 0,
                rejectedHealthRequest: leasedUnavailable || cancelInFlight ? (2, "UNAVAILABLE") : nil,
                rejectionSent: cancelInFlight ? rejectionSent : nil,
                healthPayloads: payloads,
                connectGate: releaseHello,
                healthResponseGates: cancelInFlight ? [nil, releaseProbe] : (orderedProbe ? [releaseProbe] : []),
                firstHealthRequest: orderedProbe ? probeDispatched : nil,
                onHealthRequest: {
                    let count = replacementHealthRequests.withLock {
                        $0 += 1
                        return $0
                    }
                    if cancelInFlight, count == 2 { probeDispatched.open() }
                })
        }
        let connection = GatewayConnection(
            testEndpointProvider: {
                GatewayConnection.EndpointSnapshot(config: (url, nil, nil), routeAuthority: nil, revision: 1)
            },
            currentEndpointRevision: { 1 },
            sessionBox: WebSocketSessionBox(session: session))
        let manager = GatewayProcessManager(readinessClock: clock, childSupervisor: supervisor)
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)

        try await self.withAttachedExternalGateway(
            port: port, connection: connection, manager: manager, auditFirst: auditFirst, installation: installation)
        {
            defer {
                releaseHello.open()
                releaseProbe.open()
            }
            if auditFirst {
                let initial = try #require(await connection.captureServerLease())
                try #require(await manager.waitForGatewayReady(timeout: 0.5))
                try #require(await connection.captureServerLease() == initial)
                try #require(manager.status == .running(details: "pid 4343"))
            }
            if scenario == "replacement" {
                let original = try #require(await connection.captureServerLease())
                let details = manager.existingGatewayDetails
                await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: 4444), forPort: port)
                // The original socket still answers. LISTEN moving to 4444 does not verify that PID.
                #expect(await !manager.waitForGatewayReady(timeout: 0.5))
                #expect(await connection.captureServerLease() == original)
                #expect(self.displaysAttachedPID(4343, manager: manager) && manager.existingGatewayDetails == details)
                #expect(manager.gatewayOwnership?.installation == .external)
            }
            if scenario == "failed-audit" {
                let failure = GatewayProcessManager.GatewayReadinessFailure.responsiveProbe("health rejected")
                let audit = manager.gatewayReadinessContext(
                    purpose: .audit, port: port, generation: manager.gatewayStartGeneration)
                #expect(await !manager.publishGatewayReadinessTerminal(.failed(failure), context: audit))
                #expect(manager.status == .failed(failure.reason))
                #expect(manager.gatewayOwnership?.installation == .external)
            }
            let generation = manager.gatewayStartGeneration
            if rememberedManaged {
                let details = manager.existingGatewayDetails
                var checks = 0
                manager.recoveryListenerPresence = { _ in checks += 1; return .unknown }
                manager.setActive(true, source: .recovery)
                await manager.waitForStartupAttempt()
                try #require(checks == 1 && self.displaysAttachedPID(4343, manager: manager))
                try #require(manager.existingGatewayDetails == details && manager.gatewayStartGeneration == generation)
                try #require(manager.gatewayOwnership?.installation == .managed && childStarts == 0)
            }
            var emptyProbes = 0
            var replacementLookups = 0
            var holdReturningListener = checkHelloPresence
            let presenceCaptured = AsyncTestGate()
            let releasePresence = AsyncTestGate()
            defer { releasePresence.open() }
            manager.recoveryListenerPresence = { [weak manager] _ in
                guard replacementListening.withLock({ $0 }) else {
                    emptyProbes += 1
                    if overlappingAbsence {
                        // The old lookup already saw an empty port; delay delivery, not the lookup itself.
                        presenceCaptured.open()
                        await releasePresence.wait()
                    }
                    return .absent
                }
                if checkHelloPresence {
                    replacementLookups += 1
                    if holdReturningListener { return scenario == "hello-absent" ? .absent : .unknown }
                }
                if concurrentReady {
                    // Hold the hello before it issues health. The independent leased read can still complete.
                    replacementLookups += 1
                    presenceCaptured.open()
                    await releasePresence.wait()
                }
                if overlappingAbsence {
                    #expect(manager?.status == .stopped, "The hello must join publication of the old absence")
                }
                return PortGuardian.recoveryListenerPresence(from: .init(
                    stdout: "p\(returnedPID)\nf12\n", stderr: "", exitCode: 0, timedOut: false, success: true,
                    errorMessage: nil, preflightError: nil, terminationSignal: nil))
            }
            if !stablePID { await PortGuardian.shared.setTestingDescriptor(nil, forPort: port) }

            let outageSteps: [Int] = switch scenario {
            case "fast-return", "fast-late-ready", "stable-pid", "overlapping-absence", "ordered-probe-unavailable",
                 "hello-absent", "hello-unknown": []
            case "outage": [20, 20, 20]
            default: [60]
            }
            for seconds in outageSteps {
                let priorEmptyProbes = emptyProbes
                manager.setActive(true, source: .recovery)
                await manager.waitForStartupAttempt()
                #expect(emptyProbes == priorEmptyProbes + 1)
                try #require(manager.status == .stopped)
                #expect(manager.gatewayStartGeneration == generation)
                #expect(childStarts == 0)
                clock.advance(by: .seconds(seconds))
            }

            if rememberedManaged {
                try #require(emptyProbes == 1 && manager.existingGatewayDetails == nil)
                try #require(manager.installation == .managed && !manager.hasAppHostedGateway)
                try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                let activation: CLIInstaller.LocalGatewayActivation
                if stagedApp {
                    try #require(manager.usesSeededGateway && manager.bundledUpdateTask == nil)
                    activation = try await manager.prepareBundledRuntimeAfterUpdate(source: .recovery)
                } else {
                    // SwiftPM exercises the same replacement admission without running an installed app's seeder.
                    let custody = try await ManagedNodeGatewayMigration.captureServiceCustody(requireService: false)
                    let root = LaunchAgentPlist.homeDirectoryURL.appendingPathComponent("runtime")
                    let runtime = BundledRuntime(root: root)
                    let result = try await manager.repairPreparedBundledRuntime(
                        runtime: runtime, source: .recovery, expectedService: custody)
                    activation = result.activation
                    #expect(result.generation == generation && result.source == .recovery)
                }
                try #require(activation == .deferred && manager.status == .stopped && manager.desiredActive)
                try #require(manager.gatewayStartGeneration == generation && childStarts == 0)
                try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                try #require(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .allSatisfy { $0.first == "status" })
                if AppProfile.current.isActive {
                    GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                        self.loadedGatewayStatus(port: port, pid: returnedPID))
                }
            }

            var priorAbsence: Task<Void, Never>?
            if overlappingAbsence {
                manager.setActive(true, source: .recovery)
                priorAbsence = try #require(manager.gatewayStartTask)
                try await presenceCaptured.wait("old recovery lookup to capture the absent listener")
                try #require(emptyProbes == 1)
                clock.advance(by: .seconds(60))
            }

            // Retire only the socket before Control subscribes, so the disconnect cannot schedule generic recovery.
            let originalSocket = try #require(session.latestTask())
            let originalSocketCount = session.snapshotMakeCount()
            let oldLease = try #require(await connection.captureServerLease())
            replacementListening.withLock { $0 = true }
            originalSocket.emitReceiveFailure()
            try await replacementConnecting.wait("transport reconnect after retiring the original socket")
            try #require(await connection.socketGenerationState.activeGeneration == nil)
            try #require(!connection.hasConnectedServer)
            manager._testClearControlChannelRefreshForces()
            var snapshotHosts: [String?] = []
            if scenario == "replacement" {
                let describe = manager.readinessListenerDescriptor
                manager.readinessListenerDescriptor = { requestedPort, host in
                    #expect(requestedPort == port)
                    snapshotHosts.append(host)
                    guard host == url.host else { return self.gatewayDescriptor(pid: 4999) }
                    return await describe(requestedPort, host)
                }
            }
            let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
            do {
                try await self.waitForControlSubscription(on: connection)
                if !stablePID, !checkHelloPresence {
                    await PortGuardian.shared.setTestingDescriptor(
                        self.gatewayDescriptor(pid: returnedPID), forPort: port)
                }
                if fastReturn {
                    try #require(self.displaysAttachedPID(4343, manager: manager))
                    #expect(emptyProbes == 0)
                }
                let beforeHello = manager.status
                let beforeDetails = manager.existingGatewayDetails
                // The transport reconnects by itself. No generic recovery or request supplies this snapshot.
                releaseHello.open()
                try await TestWait.observed("subscribed ControlChannel received the replacement hello") {
                    control.state == .connected
                }
                let newLease = try #require(await connection.captureServerLease())
                #expect(oldLease.route == newLease.route)
                #expect(oldLease.endpointRevision == newLease.endpointRevision)
                #expect(oldLease.socketGeneration != newLease.socketGeneration)
                #expect(await !connection.isCurrentServerLease(oldLease))
                if checkHelloPresence {
                    await manager.waitForStartupAttempt()
                    try #require(beforeDetails != nil)
                    try #require(replacementLookups == 1)
                    try #require(replacementHealthRequests.withLock { $0 } == 0)
                    if scenario == "hello-absent" {
                        try #require(manager.status == .stopped)
                        try #require(manager.existingGatewayDetails == nil)
                    } else {
                        try #require(manager.status == beforeHello)
                        try #require(manager.existingGatewayDetails == beforeDetails)
                    }
                    try #require(manager.gatewayOwnership?.installation == .external)
                    try #require(manager.gatewayStartGeneration == generation)
                    try #require(manager.desiredActive && childStarts == 0)
                    holdReturningListener = false
                    await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: returnedPID), forPort: port)
                    // The receipt is idle, and has not yet probed. Only a generic presence check resumes it.
                    manager.setActive(true, source: .recovery)
                    await manager.waitForStartupAttempt()
                    try #require(replacementLookups == 2)
                    try #require(manager._testControlChannelRefreshForces().isEmpty)
                }
                if let priorAbsence {
                    let helloProbe = try #require(manager.gatewayStartTask)
                    try #require(helloProbe != priorAbsence)
                    #expect(self.displaysAttachedPID(4343, manager: manager))
                    #expect(replacementHealthRequests.withLock { $0 } == 0)
                    releasePresence.open()
                }
                if concurrentReady {
                    try await presenceCaptured.wait("replacement hello held inside its listener lookup")
                    let hello = try #require(manager.gatewayStartTask)
                    let retiredSocketSends = originalSocket.snapshotSendCount()
                    await #expect(throws: CancellationError.self) {
                        try await control.health(ifCurrentServerLease: oldLease)
                    }
                    #expect(originalSocket.snapshotSendCount() == retiredSocketSends)
                    try #require(manager.gatewayStartTask == hello)
                    try #require(replacementHealthRequests.withLock { $0 } == 0)

                    let data = try await control.health(ifCurrentServerLease: newLease)
                    #expect(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == true)
                    let receipt = try #require(manager.gatewayStartTask)
                    try #require(receipt == hello)
                    try #require(manager.status == .stopped)
                    try #require(replacementHealthRequests.withLock { $0 } == 1)
                    if leasedUnavailable {
                        do {
                            _ = try await control.health(ifCurrentServerLease: newLease)
                            Issue.record("Expected the second leased health read to throw")
                        } catch let ControlChannelError.badResponse(message) {
                            try #require(message.contains("health: [UNAVAILABLE]"))
                        }
                    } else if cancelledCaller {
                        let caller = Task { @MainActor in try await control.health(ifCurrentServerLease: newLease) }
                        defer {
                            caller.cancel()
                            releaseProbe.open()
                        }
                        // Without the wait, this main-actor turn cancels the caller before it can dispatch.
                        if cancelInFlight {
                            try await probeDispatched.wait("replacement socket received the second leased health RPC")
                        }
                        caller.cancel()
                        releaseProbe.open()
                        await #expect(throws: CancellationError.self) {
                            try await TestWait.value(of: caller, "cancelled leased health read returned")
                        }
                        if cancelInFlight { try await rejectionSent.wait("socket sent the cancelled RPC's rejection") }
                    }
                    let beforeRelease = leasedUnavailable || cancelInFlight ? 2 : 1
                    try #require(replacementHealthRequests.withLock { $0 } == beforeRelease)
                    try #require(manager.gatewayStartTask == hello)
                    try #require(connection.serverLeaseMatchesCurrentState(newLease))
                    releasePresence.open()
                    try await TestWait.value(of: hello, "hello consumed the latest leased health evidence")
                    try #require(replacementLookups == 1)
                    try #require(replacementHealthRequests.withLock { $0 } == beforeRelease)
                    if leasedUnavailable {
                        try #require(manager.status == .stopped)
                        try #require(manager.existingGatewayDetails == nil)
                        try #require(childStarts == 0)
                        try #require(manager._testControlChannelRefreshForces().isEmpty)
                        try #require(originalSocket.snapshotSendCount() == retiredSocketSends)
                        // Only a genuinely later health reply on this socket may publish the new PID.
                        let latest = try await control.health(ifCurrentServerLease: newLease)
                        try #require(try JSONDecoder().decode([String: Bool].self, from: latest)["coreReady"] == true)
                    } else {
                        try #require(self.displaysAttachedPID(returnedPID, manager: manager))
                    }
                    try #require(originalSocket.snapshotSendCount() == retiredSocketSends)
                }
                if orderedProbe {
                    try await probeDispatched.wait("hello's first health request to reach the replacement socket")
                    let hello = try #require(manager.gatewayStartTask)
                    let early = try await control.health(ifCurrentServerLease: newLease)
                    try #require(try JSONDecoder().decode([String: Bool].self, from: early)["coreReady"] == true)
                    try #require(manager.gatewayStartTask == hello)
                    try #require(manager.status == .stopped)
                    // Deliver request 1 last: a structured UNAVAILABLE error or a successful not-ready payload.
                    releaseProbe.open()
                    try await TestWait.value(of: hello, "hello reconciled the later negative response")
                    await manager.waitForStartupAttempt()
                    try #require(manager.status == .stopped)
                    try #require(manager.existingGatewayDetails == nil)
                    try #require(replacementHealthRequests.withLock { $0 } == 2)

                    if !orderedUnavailable {
                        let failed = try await control.health(ifCurrentServerLease: newLease)
                        try #require(try JSONDecoder().decode([String: Bool].self, from: failed)["ok"] == false)
                        await manager.waitForStartupAttempt()
                        try #require(manager.status == .stopped)
                    }
                    // Another native subscriber receives the same cached hello. It must not erase negative evidence.
                    let replay = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
                    try await TestWait.observed("second ControlChannel received the same hello") {
                        replay.state == .connected
                    }
                    await manager.waitForStartupAttempt()
                    try #require(manager.status == .stopped)
                    try #require(replacementHealthRequests.withLock { $0 } == (orderedUnavailable ? 2 : 3))
                    let latest = try await control.health(ifCurrentServerLease: newLease)
                    try #require(try JSONDecoder().decode([String: Bool].self, from: latest)["coreReady"] == true)
                }
                if lateReady {
                    if let probe = manager.gatewayStartTask {
                        try await TestWait.value(of: probe, "one-shot hello probe to finish")
                    }
                    await manager.waitForStartupAttempt()
                    try #require(replacementHealthRequests.withLock { $0 } == 1)
                    try #require(manager.status == .stopped)
                    #expect(manager.existingGatewayDetails == nil)
                    #expect(manager.gatewayOwnership?.installation == .external)
                    #expect(manager.desiredActive)
                    clock.advance(by: .seconds(7))
                    try #require(manager.status == .stopped)
                    #expect(manager.existingGatewayDetails == nil)
                    #expect(manager.gatewayOwnership?.port == port)
                    #expect(manager.gatewayOwnership?.installation == .external)
                    #expect(childStarts == 0)
                    if fastReturn { #expect(emptyProbes == 0) }
                    // HealthStore reads this same lease later; no activation, retry or second hello.
                    let data = try await control.health(ifCurrentServerLease: newLease)
                    #expect(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == true)
                }
                try await TestWait.observed("replacement Gateway attached with PID \(returnedPID)") {
                    self.displaysAttachedPID(returnedPID, manager: manager)
                }
                await manager.waitForStartupAttempt()
                let replacementSocket = try #require(session.latestTask())
                #expect(replacementSocket !== originalSocket)
                if scenario == "replacement" {
                    #expect(snapshotHosts.count >= 2 && snapshotHosts.allSatisfy { $0 == url.host })
                }
                #expect(connection.connectedEndpointRevision == 1)
                #expect(control.state == .connected)
                #expect(session.snapshotMakeCount() == originalSocketCount + 1)
                let expectedHealthRequests = switch scenario {
                case "ordered-probe": 4
                case "ordered-probe-unavailable", "leased-ready-then-unavailable": 3
                case "leased-ready-then-cancel-in-flight": 2
                default: lateReady ? 2 : 1
                }
                if concurrentReady { #expect(replacementLookups == (leasedUnavailable ? 2 : 1)) }
                #expect(replacementHealthRequests.withLock { $0 } == expectedHealthRequests)
                if overlappingAbsence { #expect(emptyProbes == 1) }
                #expect(manager.gatewayOwnership?.port == port)
                #expect(manager._testControlChannelRefreshForces().isEmpty)
                #expect(manager.gatewayOwnership?.installation == installation)
                #expect(manager.gatewayStartGeneration == generation)
                #expect(childStarts == 0)
            } catch {
                releaseHello.open()
                releasePresence.open()
                releaseProbe.open()
                await control.disconnect()
                throw error
            }
            await control.disconnect()
            if rememberedManaged || overlappingAbsence || concurrentReady || orderedProbe ||
                fastLateReady || auditFirst || checkHelloPresence
            {
                return
            }

            // Exercise explicit Stop/Retry during a second outage, after the snapshot-driven return.
            manager.recoveryListenerPresence = { _ in .absent }
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            manager.setActive(true, source: .recovery)
            await manager.waitForStartupAttempt()
            #expect(manager.status == .stopped)
            if scenario == "retry-during-wait" {
                // A deliberate Retry must clear the wait even if stop() has never been called.
                let waitingGeneration = manager.gatewayStartGeneration
                manager.setActive(true, source: .request)
                #expect(manager.gatewayStartGeneration > waitingGeneration)
                manager.setActive(false)
                await manager.waitForStartupAttempt()
                return
            }
            manager.setActive(false)
            await manager.waitForStartupAttempt()
            manager.setActive(true, source: .recovery)
            await manager.waitForStartupAttempt()
            #expect(!manager.desiredActive)
            #expect(manager.status == .stopped)
            #expect(childStarts == 0)

            // A new deliberate activation starts a fresh lifecycle, rather than another passive lookup.
            let stoppedGeneration = manager.gatewayStartGeneration
            manager.setActive(true)
            #expect(manager.gatewayStartGeneration > stoppedGeneration)
            manager.setActive(false)
            await manager.waitForStartupAttempt()
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive))
    func `subscribed Control recovers the replacement socket without launching a child`() async throws {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let original = self.gatewayTask(healthSucceedsAfter: 0)
        let lost = Mutex(false)
        let reconnecting = AsyncTestGate()
        let releaseHello = AsyncTestGate()
        let recoveryHealth = AsyncTestGate()
        let healthCount = Mutex(0)
        let session = GatewayTestWebSocketSession {
            guard lost.withLock({ $0 }) else { return original }
            reconnecting.open()
            return self.gatewayTask(
                healthSucceedsAfter: 0, connectGate: releaseHello, stalledHealthRequest: 1,
                firstHealthRequest: recoveryHealth, onHealthRequest: { healthCount.withLock { $0 += 1 } })
        }
        let connection = GatewayConnection(testEndpointProvider: {
            // Let socket cleanup finish before recovery's unbound refresh joins the gated reconnect.
            if lost.withLock({ $0 }) { await reconnecting.wait() }
            return .init(config: (url, nil, nil), routeAuthority: nil, revision: 1)
        }, currentEndpointRevision: { 1 }, sessionBox: WebSocketSessionBox(session: session))
        var childStarts = 0
        let manager = GatewayProcessManager(childSupervisor: GatewayChildSupervisor(launcher: { _ in
            childStarts += 1
            throw CocoaError(.userCancelled)
        }))
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)
        try await self.withAttachedExternalGateway(port: port, connection: connection, manager: manager) {
            let previous = try #require(await connection.captureServerLease())
            let generation = manager.gatewayStartGeneration
            let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
            do {
                try await TestWait.observed("Control received the original hello") {
                    control.state == .connected && control.gatewayAccentReadTask != nil
                }
                var returning = false
                manager.recoveryListenerPresence = { requestedPort in
                    #expect(requestedPort == port)
                    guard returning else { return .absent }
                    // The hello must verify its own socket while the ordinary recovery health is unanswered.
                    await recoveryHealth.wait()
                    return .present
                }
                lost.withLock { $0 = true }
                original.emitReceiveFailure()
                try await TestWait.observed("Control's disconnect recovery withdrew the old attachment") {
                    manager.status == .stopped && manager.existingGatewayDetails == nil
                }
                try #require(!connection.serverLeaseMatchesCurrentState(previous) && childStarts == 0)
                try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: 4545), forPort: port)
                returning = true
                releaseHello.open()
                try await TestWait.observed("replacement hello and leased health published PID 4545") {
                    control.state == .connected && self.displaysAttachedPID(4545, manager: manager)
                }
                let replacement = try #require(await connection.captureServerLease())
                #expect(replacement.route == previous.route && replacement.route.url.port == port)
                #expect(replacement.endpointRevision == previous.endpointRevision)
                #expect(replacement.socketGeneration != previous.socketGeneration)
                #expect(connection.serverLeaseMatchesCurrentState(replacement))
                #expect(healthCount.withLock { $0 } == 2 && session.snapshotMakeCount() == 2)
                #expect(manager.gatewayOwnership?.installation == .external && manager.gatewayOwnership?.port == port)
                #expect(manager.desiredActive && manager.gatewayStartGeneration == generation && childStarts == 0)
            } catch {
                await control.disconnect()
                reconnecting.open()
                releaseHello.open()
                recoveryHealth.open()
                throw error
            }
            // Cancel the outstanding unbound read before it could send a presence beacon via shared Control.
            await control.disconnect()
            #expect(childStarts == 0)
        }
    }

    @Test(.testWaitLimit)
    func `local companion recovery uses the selected connection instead of the attached primary`() async throws {
        // The real mode switch enables config sync for the process lifetime.
        await #expect(processExitsWith: .success) {
            try await GatewayProcessManagerTests().checkCompanionRecovery()
        }
    }

    private func checkCompanionRecovery() async throws {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let clock = ManualTestClock()
        var starts = 0
        let supervisor = GatewayChildSupervisor(launcher: { _ in
            starts += 1
            throw CocoaError(.userCancelled)
        })
        let primaryReads = Mutex(0)
        let (_, primary, manager) = self.makeGatewayReadinessFixture(
            url: url, clock: clock, childSupervisor: supervisor, endpointRevision: { 1 })
        {
            self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { primaryReads.withLock { $0 += 1 } })
        }
        let firstRead = AsyncTestGate()
        let release = AsyncTestGate()
        let localReads = Mutex(0)
        let localSession = GatewayTestWebSocketSession {
            self.gatewayTask(
                healthSucceedsAfter: 0, healthResponseGates: [release], firstHealthRequest: firstRead,
                onHealthRequest: { localReads.withLock { $0 += 1 } })
        }
        let companion = GatewayConnection(testEndpointProvider: {
            .init(config: (url, nil, nil), routeAuthority: nil, revision: 1)
        }, currentEndpointRevision: { 1 }, sessionBox: WebSocketSessionBox(session: localSession))
        try await self.withAttachedExternalGateway(port: port, connection: primary, manager: manager) {
            let oldLease = try #require(await primary.captureServerLease())
            let before = primaryReads.withLock { $0 }
            let generation = manager.gatewayStartGeneration
            let app = AppStateStore.shared
            manager.setTestingConnection(nil)
            let selectedPrimary = await manager.connection
            try #require(selectedPrimary === GatewayConnection.shared)
            app._testEnableGatewayConfigSync()
            let otherPort = port == 65535 ? port - 1 : port + 1
            let remoteURL = try #require(URL(string: "ws://127.0.0.1:\(otherPort)"))
            try app.setPrimaryGateway(.direct(url: remoteURL, token: nil, password: nil, tlsFingerprint: nil))
            try app.setHostsLocalGatewayWithRemotePrimary(true)
            await app._testAwaitGatewayConfigSync()
            try #require(app.connectionMode == .remote && manager.hostsLocalGatewayWithRemotePrimary)
            let selected = await manager.connection
            let fleetLocal = await MacGatewayConnectionFleet.shared.localConnection()
            try #require(selected === fleetLocal && selected !== GatewayConnection.shared)
            // The fleet has no transport override. Give the manager a private stand-in for the selected client.
            manager.setTestingConnection(companion)
            let pid: Int32 = 4545
            if AppProfile.current.isActive {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: pid))
            }
            manager.recoveryListenerPresence = { requestedPort in
                #expect(requestedPort == port)
                return .present
            }
            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == port && host == nil)
                return self.gatewayDescriptor(pid: pid)
            }
            do {
                manager.setActive(true, source: .recovery)
                let joined = Task { await manager.waitForGatewayReady(timeout: 1) }
                defer { joined.cancel(); release.open() }
                await clock.waitForSleep(until: clock.now.advanced(by: .milliseconds(100)))
                try await firstRead.wait("companion received the selected health RPC")
                try #require(manager.status == .stopped && manager.existingGatewayDetails == nil)
                try #require(primary.serverLeaseMatchesCurrentState(oldLease) && primaryReads.withLock { $0 } == before)
                try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                release.open()
                await manager.waitForStartupAttempt()
                clock.advance(by: .milliseconds(100))
                let ready = try await TestWait.value(of: joined, "caller joined verified companion startup")
                try #require(ready)
                try #require(self.displaysAttachedPID(pid, manager: manager) && localReads.withLock { $0 } == 1)
                try #require(await manager.waitForGatewayReady(timeout: 1))
                try #require(localReads.withLock { $0 } == 2 && localSession.snapshotMakeCount() == 1)
                try #require(primaryReads.withLock { $0 } == before && primary.serverLeaseMatchesCurrentState(oldLease))
                try #require(manager.gatewayOwnership?.installation == .external)
                try #require(manager.gatewayOwnership?.port == port && manager.gatewayStartGeneration == generation)
                try #require(starts == 0 && !manager.hasAppHostedGateway)
                try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
            } catch {
                release.open()
                await companion.shutdown()
                throw error
            }
            await companion.shutdown()
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive))
    func `passive recovery clears the displayed PID but retains external custody after a port change`() async throws {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        var childStarts = 0
        let supervisor = GatewayChildSupervisor(launcher: { _ in
            childStarts += 1
            throw CocoaError(.userCancelled)
        })
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        try await self.withAttachedExternalGateway(port: port, connection: connection, manager: manager) {
            try #require(manager.existingGatewayDetails != nil)
            let generation = manager.gatewayStartGeneration
            let socket = try #require(session.latestTask())
            let sends = socket.snapshotSendCount()
            var probedPorts: [Int] = []
            manager.readinessListenerDescriptor = { requestedPort, _ in probedPorts.append(requestedPort); return nil }
            manager.recoveryListenerPresence = { probedPorts.append($0); return .absent }
            let newPort = port == 65535 ? port - 1 : port + 1
            setenv("OPENCLAW_GATEWAY_PORT", String(newPort), 1)
            try #require(GatewayEnvironment.gatewayPort() == newPort)

            manager.setActive(true, source: .recovery)
            await manager.waitForStartupAttempt()

            #expect(manager.status == .stopped && manager.existingGatewayDetails == nil)
            #expect(manager.gatewayOwnership?.port == port && manager.gatewayOwnership?.installation == .external)
            #expect(manager.desiredActive && manager.gatewayStartGeneration == generation)
            #expect(!manager.permitsAppHostedChildStart(generation: generation, port: newPort))
            #expect(probedPorts.isEmpty && session.snapshotMakeCount() == 1 && socket.snapshotSendCount() == sends)
            #expect(childStarts == 0 && !manager.hasAppHostedGateway)
        }
    }

    @Test(.testWaitLimit, arguments: [
        ("direct-host-change", false), ("direct-host-change", true), ("direct-token-change", true),
        ("direct-port-change", true), ("direct-nonlocal-change", true),
        ("direct-same-settings", true), ("direct-same-settings-not-ready", true),
        ("restore", false), ("restore", true), ("restore-ambiguous", false),
        ("repair-host-change", false), ("repair-token-change", false),
    ].filter { !AppProfile.current.isActive || $0.0 == "direct-nonlocal-change" })
    func `passive reattachment after endpoint selection requires a repair to the same settings`(
        scenario: String, stillDisplayed: Bool) async throws
    {
        let recoveringConfig = !scenario.hasPrefix("direct-")
        let portChanged = scenario == "direct-port-change"
        let tokenChanged = scenario.hasSuffix("token-change")
        let sameSettingsClient = scenario.hasPrefix("direct-same-settings")
        let notReady = scenario == "direct-same-settings-not-ready"
        let restoredSettings = sameSettingsClient || scenario == "restore" || scenario == "restore-ambiguous"
        let port = try self.fixtureGatewayPort()
        let localURL = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let nextPort = portChanged ? (port == 65535 ? port - 1 : port + 1) : port
        let nonlocal = scenario == "direct-nonlocal-change"
        let otherHost = nonlocal ? "192.0.2.10" : (portChanged ? "127.0.0.1" : "127.0.0.2")
        let otherURL = try #require(URL(string: "ws://\(otherHost):\(nextPort)"))
        let source = GatewayConnectionEndpointSource(endpoint: .init(
            config: (localURL, nil, nil), routeAuthority: nil, revision: 1))
        let revision: @Sendable () -> UInt64 = { source.snapshot().revision! }
        let healthRequests = Mutex(0)
        let replacementProbe = AsyncTestGate()
        let releaseProbe = AsyncTestGate()
        let session = GatewayTestWebSocketSession {
            let holdProbe = sameSettingsClient && source.snapshot().revision == 2
            let payload = holdProbe && notReady ? #"{"coreReady":false}"# : #"{"coreReady":true}"#
            return self.gatewayTask(
                healthSucceedsAfter: 0, healthPayloads: [payload],
                healthResponseGates: holdProbe ? [releaseProbe] : [],
                firstHealthRequest: holdProbe ? replacementProbe : nil,
                onHealthRequest: { healthRequests.withLock { $0 += 1 } })
        }
        let connection = GatewayConnection(
            testEndpointProvider: {
                let endpoint = source.snapshot()
                if recoveringConfig, endpoint.revision == 2 {
                    return try GatewayEndpointStore.localEndpoint(hostingBesideRemotePrimary: false)
                }
                return endpoint
            }, currentEndpointRevision: revision,
            sessionBox: WebSocketSessionBox(session: session))
        var childStarts = 0
        let manager = GatewayProcessManager(childSupervisor: GatewayChildSupervisor(launcher: { _ in
            childStarts += 1
            throw CocoaError(.userCancelled)
        }))
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)

        try await self.withAttachedExternalGateway(port: port, connection: connection, manager: manager) {
            defer { releaseProbe.open() }
            let original = try #require(await connection.captureServerLease())
            try #require(original.route.url == localURL)
            try #require(original.endpointRevision == 1)
            var generation = manager.gatewayStartGeneration
            if stillDisplayed, !portChanged, !nonlocal {
                let reads = healthRequests.withLock { $0 }
                manager.setActive(true, source: .request)
                await manager.waitForStartupAttempt()
                manager.recoveryListenerPresence = { _ in .present }
                manager.setActive(true, source: .recovery)
                await manager.waitForStartupAttempt()
                try #require(self.displaysAttachedPID(4343, manager: manager))
                try #require(manager.gatewayStartGeneration == generation && healthRequests.withLock { $0 } == reads)
                try #require(connection.serverLeaseMatchesCurrentState(original))
            } else if !stillDisplayed {
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
                manager.recoveryListenerPresence = { _ in .absent }
                manager.setActive(true, source: .recovery)
                await manager.waitForStartupAttempt()
                try #require(manager.status == .stopped)
            }
            let originalSocket = try #require(session.latestTask())
            let configURL = OpenClawPaths.configURL
            let originalConfig = try Data(contentsOf: configURL)
            var selectedConfig = originalConfig
            if portChanged {
                selectedConfig = try JSONSerialization.data(withJSONObject: [
                    "gateway": ["mode": "local", "port": nextPort],
                ])
                try selectedConfig.write(to: configURL, options: .atomic)
                try #require(GatewayEnvironment.gatewayPort() == nextPort)
            }
            if recoveringConfig {
                let invalid = try JSONSerialization.data(withJSONObject: [
                    "gateway": ["mode": "local", "port": port, "bind": "custom", "customBindHost": "invalid host"],
                ])
                try invalid.write(to: configURL, options: .atomic)
                source.setEndpoint(.init(config: (localURL, nil, nil), routeAuthority: nil, revision: 2))
                try await connection.adoptSelectedEndpoint()
                try #require(!connection.hasConnectedServer)
                try #require(await connection.captureRoute() == nil)
                manager.setActive(true, source: .recovery)
                await manager.waitForStartupAttempt()
                let reason = try #require(manager.lastFailureReason)
                try #require(manager.status == .failed(reason) && reason.contains("gateway.customBindHost"))
                try #require(manager.desiredActive && manager.gatewayStartGeneration > generation)
                try #require(childStarts == 0 && !connection.serverLeaseMatchesCurrentState(original))
                generation = manager.gatewayStartGeneration
                try originalConfig.write(to: configURL, options: .atomic)
            }
            // A revision change alone can reuse the client. Retire it without changing destination settings.
            if sameSettingsClient { await connection.shutdown() }
            let nextURL = restoredSettings || tokenChanged ? localURL : otherURL
            let nextRevision: UInt64 = recoveringConfig ? 3 : 2
            let token = tokenChanged ? "fixture-replacement" : nil
            source.setEndpoint(.init(config: (nextURL, token, nil), routeAuthority: nil, revision: nextRevision))
            try await connection.adoptSelectedEndpoint()
            if nonlocal { manager.readinessInterfaceIPv4 = { [] } }
            if portChanged || nonlocal {
                // Selection alone has not withdrawn the PID; only the replacement hello should do so.
                try #require(self.displaysAttachedPID(4343, manager: manager))
            }
            if recoveringConfig {
                var emptyChecks = 0
                manager.recoveryListenerPresence = { _ in emptyChecks += 1; return .absent }
                manager.setActive(true, source: .recovery)
                await manager.waitForStartupAttempt()
                try #require(emptyChecks == 1 && manager.status == .stopped)
                try #require(manager.gatewayStartGeneration == generation && childStarts == 0)
                try #require(!manager.permitsAppHostedChildStart(generation: generation, port: port))
            }
            let currentPID: Int32 = stillDisplayed || recoveringConfig ? 4545 : 4343
            var descriptorHosts: [String?] = []
            manager._testClearControlChannelRefreshForces()
            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == nextPort)
                descriptorHosts.append(host)
                guard host == nextURL.host else { return self.gatewayDescriptor(pid: 4999) }
                if scenario == "restore-ambiguous", descriptorHosts.count > 1 { return nil }
                return self.gatewayDescriptor(pid: currentPID)
            }
            var listenerChecks = 0
            manager.recoveryListenerPresence = { _ in
                listenerChecks += 1
                return .present
            }
            let beforeHello = healthRequests.withLock { $0 }
            let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: revision)
            do {
                try await self.waitForControlSubscription(on: connection)
                // Connect on the new route without a health request or process-manager recovery.
                _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
                try await TestWait.observed("Control received the changed-route hello") { control.state == .connected }
                let current = try #require(await connection.captureServerLease())
                try #require(current.endpointRevision == nextRevision)
                try #require(current.route.url == nextURL)
                try #require((current.route.url.port != original.route.url.port) == portChanged)
                try #require(session.latestTask() !== originalSocket)
                try #require(!current.route.hasSameConfiguredIdentity(as: original.route))
                try #require(current.route.hasSameEndpointSettings(as: original.route) == restoredSettings)
                try #require(connection.serverLeaseMatchesCurrentState(current))
                if sameSettingsClient {
                    try await replacementProbe.wait("new client's own health request")
                    #expect(manager.status == .stopped && manager.existingGatewayDetails == nil)
                    #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                    releaseProbe.open()
                }
                // Control schedules this read at the end of its native snapshot handler.
                let snapshotRead = try #require(control.gatewayAccentReadTask)
                try await TestWait.value(of: snapshotRead, "changed-route snapshot read to finish")
                await manager.waitForStartupAttempt()
                if restoredSettings {
                    if scenario == "restore-ambiguous" || notReady {
                        #expect(manager.status == .stopped && manager.existingGatewayDetails == nil)
                        #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                        #expect(manager._testControlChannelRefreshForces().isEmpty)
                    } else {
                        #expect(self.displaysAttachedPID(currentPID, manager: manager))
                    }
                    if sameSettingsClient {
                        #expect(listenerChecks == 1 && descriptorHosts.count == (notReady ? 1 : 2))
                    } else {
                        #expect(descriptorHosts.count >= 2)
                    }
                    #expect(descriptorHosts.allSatisfy { $0 == localURL.host })
                    #expect(healthRequests.withLock { $0 } == beforeHello + 1)
                    #expect(manager.gatewayStartGeneration == generation)
                } else {
                    #expect(healthRequests.withLock { $0 } == beforeHello)
                    #expect(manager.status == .stopped && manager.existingGatewayDetails == nil)
                    #expect(!manager.permitsAppHostedChildStart(generation: generation, port: nextPort))

                    let data = try await control.health(ifCurrentServerLease: current)
                    try #require(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == true)
                    await manager.waitForStartupAttempt()
                    #expect(healthRequests.withLock { $0 } == beforeHello + 1)
                    #expect(listenerChecks == 0 && descriptorHosts.isEmpty)
                    #expect(!manager.permitsAppHostedChildStart(generation: generation, port: nextPort))
                    #expect(manager.status == .stopped && manager.existingGatewayDetails == nil)
                    #expect(!connection.serverLeaseMatchesCurrentState(original))
                    #expect(manager.desiredActive && manager.gatewayStartGeneration == generation)
                    if stillDisplayed, !recoveringConfig, !portChanged, !nonlocal {
                        // Only an explicit Retry can attach to the changed settings.
                        manager.setActive(true, source: .request)
                        try #require(manager.status == .starting && manager.existingGatewayDetails == nil)
                        await manager.waitForStartupAttempt()
                        #expect(self.displaysAttachedPID(currentPID, manager: manager))
                        #expect(manager.gatewayStartGeneration > generation)
                        #expect(healthRequests.withLock { $0 } > beforeHello + 1)
                        #expect(await connection.captureServerLease() == current)
                    }
                }
                #expect(try Data(contentsOf: configURL) == selectedConfig)
                #expect(manager.desiredActive)
                #expect(manager.gatewayOwnership?.port == port)
                #expect(manager.gatewayOwnership?.installation == .external)
                #expect(childStarts == 0)
            } catch {
                releaseProbe.open()
                await control.disconnect()
                throw error
            }
            await control.disconnect()
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [false, true])
    func `generic recovery publishes only the verified endpoint PID when a listener returns`(
        ambiguousAtPublication: Bool) async throws
    {
        let original = self.gatewayTask(healthSucceedsAfter: 0)
        try await self.withExternalSocketReplacement(original: original, replacement: {
            self.gatewayTask(healthSucceedsAfter: 0)
        }) { port, _, connection, manager in
            let generation = manager.gatewayStartGeneration
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            manager.recoveryListenerPresence = { _ in .absent }
            manager.setActive(true, source: .recovery)
            await manager.waitForStartupAttempt()
            try #require(manager.status == .stopped)
            try #require(manager.gatewayOwnership?.installation == .external)

            // Observe the wire only: no ControlChannel can reconcile the new hello or trigger recovery.
            let replacement = try await self.replaceExternalSocket(original, on: connection)
            // An audit may confirm the old lease, but cannot take over its replacement.
            try #require(await !manager.waitForGatewayReady(timeout: 0.5))
            try #require(manager.status == .stopped)
            try #require(manager.existingGatewayDetails == nil)
            let config = try Data(contentsOf: OpenClawPaths.configURL)
            manager._testClearControlChannelRefreshForces()
            var descriptorHosts: [String?] = []
            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == port)
                descriptorHosts.append(host)
                guard host == "127.0.0.1" else { return self.gatewayDescriptor(pid: 4999) }
                if ambiguousAtPublication, descriptorHosts.count > 1 { return nil }
                return self.gatewayDescriptor(pid: 4545)
            }
            manager.recoveryListenerPresence = { _ in .present }
            manager.setActive(true, source: .recovery)
            await manager.waitForStartupAttempt()
            #expect(descriptorHosts.count >= 2 && descriptorHosts.allSatisfy { $0 == "127.0.0.1" })
            if ambiguousAtPublication {
                #expect(manager.status == .stopped && manager.existingGatewayDetails == nil)
                #expect(manager._testControlChannelRefreshForces().isEmpty)
                #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
                #expect(try Data(contentsOf: OpenClawPaths.configURL) == config)
                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().allSatisfy { $0.first == "status" })
            } else {
                #expect(self.displaysAttachedPID(4545, manager: manager))
            }
            #expect(await connection.captureServerLease() == replacement)
            #expect(manager.gatewayOwnership?.port == port)
            #expect(manager.gatewayOwnership?.installation == .external)
            #expect(manager.gatewayStartGeneration == generation)
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [false, true])
    func `generic presence resumes early leased ready without another probe`(absent: Bool) async throws {
        let health = Mutex(0)
        try await self.withInitialExternalSocket(taskFactory: {
            self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { health.withLock { $0 += 1 } })
        }) { port, manager, control, lease in
            var probes = 0
            manager.recoveryListenerPresence = { requestedPort in
                #expect(requestedPort == port)
                probes += 1
                return probes == 1 ? (absent ? .absent : .unknown) : .present
            }
            let generation = manager.gatewayStartGeneration
            let revision = self.readinessRevision(manager, port: port)
            _ = try await control.health(ifCurrentServerLease: lease)
            await manager.waitForStartupAttempt()
            try #require(probes == 1 && health.withLock { $0 } == 1)
            try #require(manager.status == (absent ? .stopped : .starting))
            try #require(manager.existingGatewayDetails == nil && manager.gatewayOwnership == nil)
            // Even while idle, this receipt owns attachment. Startup cannot take the generic health path.
            try #require(await manager.attachExistingGatewayIfAvailable(port: port, startGeneration: generation))
            try #require(manager.gatewayStartTask == nil && health.withLock { $0 } == 1)
            manager.setActive(true, source: .recovery)
            await manager.waitForStartupAttempt()
            #expect(self.displaysAttachedPID(4343, manager: manager))
            #expect(manager.gatewayOwnership?.installation == .external)
            #expect(manager.gatewayStartGeneration == generation)
            #expect(self.readinessRevision(manager, port: port) == revision + 1)
            #expect(probes == 2 && health.withLock { $0 } == 1)
            #expect(manager._testControlChannelRefreshForces().isEmpty)
        }
    }

    @Test(.testWaitLimit)
    func `healthy custom destination on the same port cannot claim a local listener`() async throws {
        let health = Mutex(0)
        try await self.withInitialExternalSocket(activeAtHello: false, customBindHost: "192.168.4.11", taskFactory: {
            self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { health.withLock { $0 += 1 } })
        }) { port, manager, control, lease in
            try #require(lease.route.url.host == "192.168.4.11" && lease.route.url.port == port)
            var probes = 0
            manager.recoveryListenerPresence = { _ in
                probes += 1
                return .present
            }
            let generation = manager.gatewayStartGeneration
            let ready = try await control.health(ifCurrentServerLease: lease)
            try #require(try JSONDecoder().decode([String: Bool].self, from: ready)["ok"] == true)
            await manager.waitForStartupAttempt()
            try #require(manager.status == .stopped && !manager.desiredActive)
            manager.setActive(true)
            await manager.waitForStartupAttempt()
            let reason = "The configured Gateway destination is not a local address on this port."
            #expect(manager.status == .failed(reason) && manager.lastFailureReason == reason)
            #expect(manager.existingGatewayDetails == nil && manager.gatewayOwnership == nil)
            #expect(manager.gatewayStartGeneration > generation && !manager.hasAppHostedGateway)
            #expect(probes == 0 && health.withLock { $0 } == 1)
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [false, true])
    func `a warm external responder can recover from a leased health read alone`(unavailable: Bool) async throws {
        let ready = #"{"coreReady":true}"#
        let notReady = #"{"coreReady":false}"#
        let health = Mutex(0)
        try await self.withInitialExternalSocket(activeAtHello: false, taskFactory: {
            self.gatewayTask(
                healthSucceedsAfter: unavailable ? 1 : 0,
                healthPayloads: unavailable ? [notReady, ready, notReady, ready] : [notReady, ready],
                onHealthRequest: { health.withLock { $0 += 1 } })
        }) { port, manager, control, lease in
            // Start discovery after the inactive manager ignored the original hello.
            manager._testBeginGatewayStartGeneration()
            manager.setTestingStatus(.starting)
            var probes = 0
            manager.recoveryListenerPresence = { _ in
                probes += 1
                return .present
            }
            let generation = manager.gatewayStartGeneration
            try #require(await manager.attachExistingGatewayIfAvailable(port: port, startGeneration: generation))
            try #require(health.withLock { $0 } == 1 && probes == 0)
            try #require(manager.gatewayOwnership == nil && manager.gatewayStartTask == nil)
            let before = manager.status
            guard case .failed = before else {
                Issue.record("The initial external responder was not ready or rejected health")
                return
            }
            let validating = AsyncTestGate()
            let release = AsyncTestGate()
            defer { release.open() }
            let listener = self.gatewayDescriptor(pid: 4343)
            manager.readinessListenerDescriptor = { requestedPort, _ in
                #expect(requestedPort == port)
                validating.open()
                await release.wait()
                return listener
            }
            let data = try await control.health(ifCurrentServerLease: lease)
            try #require(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == true)
            let reconciliation = try #require(manager.gatewayStartTask)
            try await validating.wait("warm leased health awaiting listener validation")
            try #require(manager.status == before && manager.existingGatewayDetails == nil)
            try #require(health.withLock { $0 } == 2)
            if unavailable {
                let newer = try await control.health(ifCurrentServerLease: lease)
                try #require(try JSONDecoder().decode([String: Bool].self, from: newer)["coreReady"] == false)
            }
            release.open()
            await reconciliation.value
            if unavailable {
                try #require(manager.status == before && manager.existingGatewayDetails == nil)
                try #require(health.withLock { $0 } == 3)
                _ = try await control.health(ifCurrentServerLease: lease)
                await manager.waitForStartupAttempt()
            }
            try #require(self.displaysAttachedPID(4343, manager: manager))
            try #require(manager.gatewayOwnership?.installation == .external)
            try #require(manager.gatewayStartGeneration == generation)
            // Already verified and idle: this read must not schedule another listener check.
            _ = try await control.health(ifCurrentServerLease: lease)
            #expect(control.gateway.serverLeaseMatchesCurrentState(lease))
            #expect(manager.gatewayStartTask == nil)
            #expect(probes == (unavailable ? 2 : 1))
            #expect(health.withLock { $0 } == (unavailable ? 5 : 3))
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: ["core-not-ready", "ok-false", "rejected"])
    func `leased health withdraws and restores an idle attachment without a new hello`(negative: String) async throws {
        let ready = #"{"coreReady":true}"#
        let payload = negative == "ok-false" ? #"{"ok":false,"coreReady":true}"# : #"{"coreReady":false}"#
        let reads = Mutex(0)
        try await self.withInitialExternalSocket(taskFactory: {
            self.gatewayTask(
                healthSucceedsAfter: 0, rejectedHealthRequest: negative == "rejected" ? (3, "UNAVAILABLE") : nil,
                healthPayloads: [ready, "{}", payload, ready], onHealthRequest: { reads.withLock { $0 += 1 } })
        }) { port, manager, control, lease in
            manager.recoveryListenerPresence = { _ in .present }
            let generation = manager.gatewayStartGeneration
            _ = try await control.health(ifCurrentServerLease: lease)
            await manager.waitForStartupAttempt()
            try #require(self.displaysAttachedPID(4343, manager: manager))
            try #require(manager.existingGatewayDetails != nil && manager.gatewayStartTask == nil)
            // A successful but inconclusive payload is not a negative response.
            _ = try await control.health(ifCurrentServerLease: lease)
            try #require(self.displaysAttachedPID(4343, manager: manager))
            if negative == "rejected" {
                do {
                    _ = try await control.health(ifCurrentServerLease: lease)
                    Issue.record("Expected a typed health rejection")
                } catch let ControlChannelError.badResponse(message) {
                    try #require(message.contains("health: [UNAVAILABLE]"))
                }
            } else {
                _ = try await control.health(ifCurrentServerLease: lease)
            }
            try #require(manager.status == .stopped && manager.existingGatewayDetails == nil)
            try #require(manager.gatewayOwnership?.installation == .external && manager.gatewayOwnership?.port == port)
            try #require(manager.gatewayStartTask == nil && reads.withLock { $0 } == 3)
            _ = try await control.health(ifCurrentServerLease: lease)
            await manager.waitForStartupAttempt()
            #expect(self.displaysAttachedPID(4343, manager: manager))
            #expect(manager.desiredActive && manager.gatewayStartGeneration == generation)
            #expect(control.gateway.serverLeaseMatchesCurrentState(lease) && reads.withLock { $0 } == 4)
        }
    }

    @Test(.testWaitLimit, .enabled(if: AppProfile.current.isActive), arguments: [
        "negative", "rejected", "inconclusive", "unknown", "negative-during-lookup",
    ])
    func `a named profile rejects a foreign listener even when leased health is negative`(scenario: String) async throws {
        let rejected = scenario == "rejected"
        let inconclusive = scenario == "inconclusive"
        let unknown = scenario == "unknown" || scenario == "negative-during-lookup"
        let reads = Mutex(0)
        let negative = #"{"coreReady":false}"#
        try await self.withInitialExternalSocket(taskFactory: {
            self.gatewayTask(
                healthSucceedsAfter: rejected ? 1 : 0, healthPayloads: inconclusive ? ["{}", negative] : [negative],
                onHealthRequest: { reads.withLock { $0 += 1 } })
        }) { port, manager, control, lease in
            let firstLookup = AsyncTestGate()
            let release = AsyncTestGate()
            defer { release.open() }
            var checks = 0
            manager.recoveryListenerPresence = { requestedPort in
                #expect(requestedPort == port)
                checks += 1
                if unknown, checks == 1 {
                    firstLookup.open()
                    if scenario == "negative-during-lookup" { await release.wait() }
                    return .unknown
                }
                return .present
            }
            try #require(manager.status == .starting && manager.lastFailureReason == nil)
            if inconclusive || unknown {
                _ = try await control.health(ifCurrentServerLease: lease)
                if scenario == "negative-during-lookup" {
                    try await firstLookup.wait("first negative reply reached the unresolved listener lookup")
                } else {
                    await manager.waitForStartupAttempt()
                    try #require(manager.gatewayStartTask == nil)
                }
                try #require(checks == (unknown ? 1 : 0))
                try #require(manager.status == .starting && manager.lastFailureReason == nil)
            }
            do {
                let data = try await control.health(ifCurrentServerLease: lease)
                #expect(!rejected)
                #expect(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == false)
            } catch let ControlChannelError.badResponse(message) {
                #expect(rejected && message.contains("health: [UNAVAILABLE]"))
            } catch {
                Issue.record(error)
            }
            release.open()
            await manager.waitForStartupAttempt()
            let failure = manager.lastFailureReason ?? ""
            #expect(failure.contains("Gateway port \(port) is already owned by another process"))
            #expect(manager.status == .failed(failure) && manager.existingGatewayDetails == nil)
            #expect(manager.gatewayOwnership == nil && !manager.hasAppHostedGateway)
            #expect(reads.withLock { $0 } == (inconclusive || unknown ? 2 : 1))
            #expect(checks == (unknown ? 2 : 1) && manager.gatewayStartTask == nil)
            let store = GatewayEndpointStore.shared
            let endpoint = await store.currentState()
            #expect(endpoint == .unavailable(mode: .local, reason: failure, routeRevision: store.routeRevision))
            await store.setLocalUnavailableReason(nil)
        }
    }

    @Test(.testWaitLimit, .enabled(if: AppProfile.current.isActive), arguments: [false, true])
    func `startup checks the foreign listener on the warm socket's first negative health`(rejected: Bool) async throws {
        let reads = Mutex(0)
        try await self.withInitialExternalSocket(activeAtHello: false, taskFactory: {
            self.gatewayTask(
                healthSucceedsAfter: rejected ? 1 : 0, healthPayloads: [#"{"coreReady":false}"#],
                onHealthRequest: { reads.withLock { $0 += 1 } })
        }) { port, manager, control, lease in
            try #require(!manager.desiredActive && control.state == .connected && reads.withLock { $0 } == 0)
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
            var lookups = 0
            var presence = 0
            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == port && host == lease.route.url.host)
                lookups += 1
                if lookups == 1 {
                    #expect(reads.withLock { $0 } == 0)
                    return nil
                }
                #expect(reads.withLock { $0 } == 1)
                return self.gatewayDescriptor(pid: 4545)
            }
            manager.recoveryListenerPresence = { requestedPort in
                #expect(requestedPort == port)
                presence += 1
                return .present
            }
            manager.setActive(true)
            let generation = manager.gatewayStartGeneration
            await manager.waitForStartupAttempt()
            let reason = manager.lastFailureReason ?? ""
            #expect(reason.contains("Gateway port \(port) is already owned by another process"))
            #expect(manager.status == .failed(reason) && manager.existingGatewayDetails == nil)
            #expect(manager.gatewayOwnership == nil && !manager.hasAppHostedGateway)
            #expect(control.gateway.serverLeaseMatchesCurrentState(lease))
            #expect(lookups == 2 && presence == 1 && reads.withLock { $0 } == 1)
            // A subsequent real read is not permission to poll or to adopt the foreign PID.
            do {
                _ = try await control.health(ifCurrentServerLease: lease)
            } catch {
                Issue.record(error)
            }
            await manager.waitForStartupAttempt()
            #expect(manager.status == .failed(reason) && lookups == 2 && presence == 1 && reads.withLock { $0 } == 2)
            #expect(manager.gatewayStartTask == nil && manager.gatewayStartGeneration == generation)
            #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
            await GatewayEndpointStore.shared.setLocalUnavailableReason(nil)
        }
    }

    @Test(.testWaitLimit, .enabled(if: AppProfile.current.isActive), arguments: [false, true])
    func `first negative on a displayed profile lease checks the current listener once`(foreignPID: Bool) async throws {
        let reads = Mutex(0)
        try await self.withInitialExternalSocket(taskFactory: {
            self.gatewayTask(
                healthSucceedsAfter: 0, healthPayloads: [#"{"coreReady":true}"#, #"{"coreReady":false}"#],
                onHealthRequest: { reads.withLock { $0 += 1 } })
        }) { port, manager, control, lease in
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
            manager.recoveryListenerPresence = { _ in .present }
            _ = try await control.health(ifCurrentServerLease: lease)
            await manager.waitForStartupAttempt()
            try #require(self.displaysAttachedPID(4343, manager: manager) && reads.withLock { $0 } == 1)
            let generation = manager.gatewayStartGeneration
            let currentPID: Int32 = foreignPID ? 4545 : 4343
            var presenceChecks = 0
            var descriptorChecks = 0
            manager.recoveryListenerPresence = { _ in presenceChecks += 1; return .present }
            manager.readinessListenerDescriptor = { requestedPort, host in
                #expect(requestedPort == port && host == lease.route.url.host)
                descriptorChecks += 1
                return self.gatewayDescriptor(pid: currentPID)
            }
            _ = try await control.health(ifCurrentServerLease: lease)
            await manager.waitForStartupAttempt()
            let expectedStatus: GatewayProcessManager.Status
            if foreignPID {
                let reason = manager.lastFailureReason ?? ""
                #expect(reason.contains("Gateway port \(port) is already owned by another process"))
                expectedStatus = .failed(reason)
            } else {
                expectedStatus = .stopped
            }
            #expect(manager.status == expectedStatus && manager.existingGatewayDetails == nil)
            #expect(presenceChecks == 1 && descriptorChecks == 1 && reads.withLock { $0 } == 2)
            // The same socket still answers. Its next negative must not re-poll or adopt either PID.
            do {
                _ = try await control.health(ifCurrentServerLease: lease)
            } catch {
                Issue.record(error)
            }
            await manager.waitForStartupAttempt()
            #expect(manager.status == expectedStatus && manager.existingGatewayDetails == nil)
            #expect(presenceChecks == 1 && descriptorChecks == 1 && reads.withLock { $0 } == 3)
            #expect(await control.gateway.captureServerLease() == lease)
            #expect(manager.gatewayStartGeneration == generation && manager.gatewayStartTask == nil)
            #expect(!manager.permitsAppHostedChildStart(generation: generation, port: port))
            #expect(!manager.hasAppHostedGateway)
            if foreignPID { await GatewayEndpointStore.shared.setLocalUnavailableReason(nil) }
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive))
    func `ordinary activation retains the initial external wait until explicit Retry`() async throws {
        let health = Mutex(0)
        try await self.withInitialExternalSocket(taskFactory: {
            self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { health.withLock { $0 += 1 } })
        }) { port, manager, _, _ in
            let generation = manager.gatewayStartGeneration
            var probes = 0
            manager.recoveryListenerPresence = { _ in
                probes += 1
                return probes == 1 ? .unknown : .absent
            }
            try #require(await manager.attachExistingGatewayIfAvailable(port: port, startGeneration: generation))
            await manager.waitForStartupAttempt()
            try #require(probes == 1 && manager.status == .starting)
            for expected in 2...3 {
                // First while starting, then again after confirmed absence stopped the display.
                manager.setActive(true)
                try #require(manager.gatewayStartGeneration == generation)
                await manager.waitForStartupAttempt()
                try #require(probes == expected && manager.status == .stopped)
                try #require(manager.desiredActive && manager.existingGatewayDetails == nil)
                try #require(health.withLock { $0 } == 1)
            }
            manager.setActive(true, source: .request)
            #expect(manager.gatewayStartGeneration > generation)
            #expect(manager.status == .starting)
            manager.setActive(false)
            await manager.waitForStartupAttempt()
        }
    }

    private func withInitialExternalSocket(
        activeAtHello: Bool = true, customBindHost: String? = nil,
        taskFactory: @escaping GatewayTestWebSocketSession.TaskFactory,
        _ body: @MainActor (Int, GatewayProcessManager, ControlChannel, GatewayConnection.ServerLease) async throws -> Void)
        async throws
    {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://\(customBindHost ?? "127.0.0.1"):\(port)"))
        var childStarts = 0
        let supervisor = GatewayChildSupervisor(launcher: { _ in
            childStarts += 1
            throw CocoaError(.userCancelled)
        })
        let (session, connection, manager) = self.makeGatewayReadinessFixture(
            url: url, childSupervisor: supervisor, endpointRevision: { 1 }, taskFactory: taskFactory)
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            if let customBindHost {
                let path = try #require(ProcessInfo.processInfo.environment["OPENCLAW_CONFIG_PATH"])
                let config: [String: Any] = [
                    "gateway": ["mode": "local", "port": port, "bind": "custom", "customBindHost": customBindHost],
                ]
                try JSONSerialization.data(withJSONObject: config)
                    .write(to: URL(fileURLWithPath: path), options: .atomic)
            }
            manager.readinessInterfaceIPv4 = { ["192.168.4.10", "100.64.5.10"] }
            if activeAtHello {
                manager._testBeginGatewayStartGeneration()
                manager.setTestingStatus(.starting)
            }
            let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
            do {
                try await self.waitForControlSubscription(on: connection)
                _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
                try await TestWait.observed("initial hello delivered to ControlChannel") { control.state == .connected }
                let lease = try #require(await connection.captureServerLease())
                try await body(port, manager, control, lease)
                #expect(session.snapshotMakeCount() == 1 && childStarts == 0)
            } catch {
                manager.desiredActive = false
                await control.disconnect()
                throw error
            }
            await control.disconnect()
        }
    }

    @Test(.testWaitLimit, .enabled(if: !AppProfile.current.isActive), arguments: [false, true])
    func `a hello joining present listener recovery keeps the newer negative health`(unavailable: Bool) async throws {
        let health = Mutex(0)
        let original = self.gatewayTask(healthSucceedsAfter: 0)
        try await self.withExternalSocketReplacement(original: original, replacement: {
            self.gatewayTask(
                healthSucceedsAfter: 0, rejectedHealthRequest: unavailable ? (2, "UNAVAILABLE") : nil,
                healthPayloads: [#"{"coreReady":true}"#, #"{"coreReady":false}"#, #"{"coreReady":true}"#],
                onHealthRequest: { health.withLock { $0 += 1 } })
        }) { port, _, connection, manager in
            let generation = manager.gatewayStartGeneration
            manager.recoveryListenerPresence = { _ in .absent }
            manager.setActive(true, source: .recovery)
            await manager.waitForStartupAttempt()
            try #require(manager.status == .stopped)
            try #require(manager.gatewayOwnership?.installation == .external)
            let lease = try await self.replaceExternalSocket(original, on: connection)

            let validating = AsyncTestGate()
            let release = AsyncTestGate()
            defer { release.open() }
            var presentChecks = 0
            manager.recoveryListenerPresence = { _ in
                presentChecks += 1
                return .present
            }
            let listener = self.gatewayDescriptor(pid: 4545)
            manager.readinessListenerDescriptor = { requestedPort, _ in
                #expect(requestedPort == port)
                // The first descriptor admits the attach. The next follows its ready RPC on the new socket.
                if health.withLock({ $0 }) == 1 {
                    validating.open()
                    await release.wait()
                }
                return listener
            }
            manager._testClearControlChannelRefreshForces()
            let revision = self.readinessRevision(manager, port: port)
            manager.setActive(true, source: .recovery)
            let generic = try #require(manager.gatewayStartTask)
            try await validating.wait("present listener attach validating its ready health reply")
            try #require(presentChecks == 1)
            try #require(health.withLock { $0 } == 1)
            try #require(manager.status == .stopped)

            // A late native subscriber receives the transport's current hello, not a fabricated recovery callback.
            let control = ControlChannel(gateway: connection, processManager: manager, endpointRevision: { 1 })
            do {
                try await TestWait.observed("current replacement hello delivered to joining ControlChannel") {
                    control.state == .connected
                }
                let joining = try #require(manager.gatewayStartTask)
                try #require(joining != generic)
                if unavailable {
                    do {
                        _ = try await control.health(ifCurrentServerLease: lease)
                        Issue.record("Expected the replacement Gateway to reject its second health request")
                    } catch let ControlChannelError.badResponse(message) {
                        try #require(message.contains("health: [UNAVAILABLE]"))
                    }
                } else {
                    let data = try await control.health(ifCurrentServerLease: lease)
                    try #require(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == false)
                }
                try #require(manager.gatewayStartTask == joining)
                try #require(presentChecks == 1)
                try #require(health.withLock { $0 } == 2)
                release.open()
                try await TestWait.value(of: joining, "hello settled after joining the stale generic attach")
                try #require(presentChecks == 2)
                try #require(health.withLock { $0 } == 2)
                try #require(manager.status == .stopped)
                try #require(manager.existingGatewayDetails == nil)
                try #require(self.readinessRevision(manager, port: port) == revision)
                try #require(manager._testControlChannelRefreshForces().isEmpty)
                let data = try await control.health(ifCurrentServerLease: lease)
                try #require(try JSONDecoder().decode([String: Bool].self, from: data)["coreReady"] == true)
                await manager.waitForStartupAttempt()
                #expect(self.displaysAttachedPID(4545, manager: manager))
                #expect(self.readinessRevision(manager, port: port) == revision + 1)
                #expect(health.withLock { $0 } == 3)
                #expect(presentChecks == 3)
                #expect(manager._testControlChannelRefreshForces().isEmpty)
                #expect(manager.gatewayOwnership?.installation == .external)
                #expect(manager.gatewayStartGeneration == generation)
                #expect(connection.serverLeaseMatchesCurrentState(lease))
            } catch {
                generic.cancel()
                manager.gatewayStartTask?.cancel()
                release.open()
                await manager.waitForStartupAttempt()
                await control.disconnect()
                throw error
            }
            await control.disconnect()
        }
    }

    @Test(
        .testWaitLimit, .enabled(if: !AppProfile.current.isActive),
        arguments: ["timeout-retry", "ready-validation", "rejected-before-retirement"])
    func `an owned readiness audit cannot retarget or publish after its socket retires`(stage: String) async throws {
        let oldHealth = Mutex(0)
        let newHealth = Mutex(0)
        let auditDispatched = AsyncTestGate()
        let timesOut = stage == "timeout-retry"
        let rejected = stage == "rejected-before-retirement"
        let original = self.gatewayTask(
            healthSucceedsAfter: 0, rejectedHealthRequest: rejected ? (3, "INVALID_REQUEST") : nil,
            stalledHealthRequest: timesOut ? 3 : nil, onHealthRequest: {
                let count = oldHealth.withLock {
                    $0 += 1
                    return $0
                }
                if count == 3 { auditDispatched.open() }
            })
        try await self.withExternalSocketReplacement(original: original, replacement: {
            self.gatewayTask(healthSucceedsAfter: 0, onHealthRequest: { newHealth.withLock { $0 += 1 } })
        }) { port, clock, connection, manager in
            // Preflight and exact-lease confirmation established the owner on the original socket.
            try #require(oldHealth.withLock { $0 } == 2)
            let status = manager.status
            let details = manager.existingGatewayDetails
            let generation = manager.gatewayStartGeneration
            let revision = self.readinessRevision(manager, port: port)
            manager._testClearControlChannelRefreshForces()
            let validating = AsyncTestGate()
            let release = AsyncTestGate()
            var lookups = 0
            let originalListener = self.gatewayDescriptor(pid: 4343)
            manager.readinessListenerDescriptor = { requestedPort, _ in
                #expect(requestedPort == port)
                lookups += 1
                if stage == "ready-validation" && lookups == 1 {
                    validating.open()
                    await release.wait()
                }
                return originalListener
            }
            let audit = Task { await manager.waitForGatewayReady(timeout: 3) }
            do {
                try await auditDispatched.wait("owned audit dispatched health on the original socket")
                if timesOut {
                    // Let the first RPC time out while its lease is live; retire it before the scheduled retry.
                    await clock.waitForSleep(until: clock.now.advanced(by: .milliseconds(1500)))
                    try Task.checkCancellation()
                    clock.advance(by: .milliseconds(1500))
                    await clock.waitForSleep(until: clock.now.advanced(by: .milliseconds(300)))
                    try Task.checkCancellation()
                } else if rejected {
                    // A current rejection revokes readiness immediately, without constructing a failure terminal.
                    let ready = try await TestWait.value(of: audit, "owned audit consumed its socket's health rejection")
                    try #require(!ready && manager.status == .stopped && manager.existingGatewayDetails == nil)
                } else {
                    try await validating.wait("owned audit validating its original socket result")
                }
                let replacement = try await self.replaceExternalSocket(original, on: connection)
                try #require(newHealth.withLock { $0 } == 0)
                release.open()
                if timesOut { clock.advance(by: .milliseconds(300)) }
                let ready = try await TestWait.value(of: audit, "owned audit finished without accepting its replacement")
                #expect(!ready)
                #expect(connection.serverLeaseMatchesCurrentState(replacement))
                #expect(oldHealth.withLock { $0 } == 3)
                #expect(newHealth.withLock { $0 } == 0)
                #expect(lookups == (stage == "ready-validation" ? 1 : 0))
                #expect(manager.status == (rejected ? .stopped : status))
                #expect(manager.existingGatewayDetails == (rejected ? nil : details))
                #expect(manager.lastFailureReason == nil)
                #expect(self.readinessRevision(manager, port: port) == (rejected ? revision + 1 : revision))
                #expect(manager._testControlChannelRefreshForces().isEmpty)
                #expect(manager.gatewayOwnership?.installation == .external)
                #expect(manager.gatewayOwnership?.port == port)
                #expect(manager.gatewayStartGeneration == generation)
            } catch {
                audit.cancel()
                release.open()
                _ = await audit.value
                throw error
            }
        }
    }

    @Test func `inconclusive listener checks leave attached Gateway recovery unchanged`() async throws {
        let port = try self.fixtureGatewayPort()
        let url = try #require(URL(string: "ws://example.invalid"))
        let supervisor = GatewayChildSupervisor(launcher: { _ in throw CocoaError(.userCancelled) })
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, childSupervisor: supervisor) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        try await self.withLaunchAgentEnvironment(port: port) {
            let appState = AppStateStore.shared
            let previousMode = appState.connectionMode
            let previousPause = appState.isPaused
            let previousHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            defer {
                manager.desiredActive = false
                appState.isPaused = previousPause
                appState.connectionMode = previousMode
                AppDefaults.standard.set(previousHosting, forKey: GatewayHosting.defaultsKey)
            }
            AppDefaults.standard.set(GatewayHosting.app.rawValue, forKey: GatewayHosting.defaultsKey)
            manager.setTestingHostingIsBundled(true)
            try #require(manager.gatewayHosting == .app)
            appState.connectionMode = .local
            appState.isPaused = false
            let attached = GatewayProcessManager.Status.attachedExisting(details: "pid 4343")
            manager.setTestingStatus(attached)
            manager.desiredActive = true
            let generation = manager.gatewayStartGeneration
            func result(
                _ exit: Int?, stdout: String = "", stderr: String = "", timeout: Bool = false,
                signal: Int? = nil) -> ShellExecutor.ShellResult
            {
                .init(
                    stdout: stdout, stderr: stderr, exitCode: exit, timedOut: timeout,
                    success: exit == 0, errorMessage: nil, preflightError: nil, terminationSignal: signal)
            }
            #expect(PortGuardian.recoveryListenerPresence(from: result(1)) == .absent)
            #expect(PortGuardian.recoveryListenerPresence(from: result(0, stdout: "p4343\n")) == .present)
            #expect(PortGuardian.recoveryListenerPresence(from: result(0, stdout: "p4343\nf12\n")) == .present)
            for failed in [
                result(nil, timeout: true), result(nil), result(1, stderr: "permission denied"),
                result(1, signal: 1), result(2), result(0, stdout: "p?\n"), result(0),
                result(0, stdout: "f12\n"), result(0, stdout: "p4343\nf?\n"),
            ] {
                manager.recoveryListenerPresence = { _ in PortGuardian.recoveryListenerPresence(from: failed) }
                manager.setActive(true, source: .recovery)
                await manager.waitForStartupAttempt()
                #expect(manager.status == attached)
                #expect(manager.gatewayStartGeneration == generation)
            }
            manager.setActive(false)
            await manager.waitForStartupAttempt()
        }
        await connection.shutdown()
    }

    @Test(arguments: ["request", "recovery", "failed-recovery", "paused", "quit", "generation", "operator"])
    func `prepared runtime activation preserves intent until explicit Retry and valid custody`(
        scenario: String) async throws
    {
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let manager = GatewayProcessManager()
            let appState = AppStateStore.shared
            let priorPause = appState.isPaused
            let priorMode = appState.connectionMode
            appState.connectionMode = .local
            appState.isPaused = false
            defer {
                appState.isPaused = priorPause
                appState.connectionMode = priorMode
            }
            manager.desiredActive = true
            let generation = manager.gatewayStartGeneration
            let custody = try await ManagedNodeGatewayMigration.captureServiceCustody(requireService: false)
            let selection = (manager.gatewayHosting, port, manager.hostsLocalGatewayWithRemotePrimary)
            let failure = "child exhausted restart budget"
            manager.handleChildEvent(.failed(failure), port: port)
            switch scenario {
            case "failed-recovery":
                let claim = try manager.prepareHostingRecoveryActivation(generation: generation, restoring: .service)
                manager.finishHostingRecoveryActivation(
                    claim, generation: generation, healthy: false, failure: "previous service recovery failed")
            case "paused": appState.isPaused = true
            case "quit": manager.isTerminating = true
            case "generation": manager.gatewayStartGeneration &+= 1
            case "operator":
                let plist = GatewayLaunchAgentManager.plistURL(
                    homeDirectory: LaunchAgentPlist.homeDirectoryURL, profile: .current)
                try FileManager.default.createDirectory(
                    at: plist.deletingLastPathComponent(),
                    withIntermediateDirectories: true)
                try Data("operator replacement".utf8).write(to: plist)
            default: break
            }
            if ["quit", "generation", "operator"].contains(scenario) {
                await #expect(throws: (any Error).self) {
                    try await manager.activatePreparedBundledRuntime(
                        source: .request,
                        generation: generation,
                        selection: selection,
                        expectedService: custody)
                }
                #expect(!manager.desiredActive)
            } else {
                let activation = try await manager.activatePreparedBundledRuntime(
                    source: ["recovery", "failed-recovery"].contains(scenario) ? .recovery : .request,
                    generation: generation, selection: selection, expectedService: custody)
                let expected: CLIInstaller.LocalGatewayActivation? = switch scenario {
                case "recovery": .failed(reason: failure)
                case "failed-recovery": .failed(reason: "previous service recovery failed")
                case "paused": .deferred
                default: nil
                }
                #expect(activation == expected)
                #expect(manager.desiredActive == (scenario == "request"))
            }
            #expect(manager.gatewayStartTask == nil)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .allSatisfy { $0.first == "status" })
        }
    }

    @Test(arguments: ["ready", "paused", "resumed", "quit", "generation"])
    func `joined runtime preparation never publishes readiness from a retired lifecycle`(
        scenario: String) async throws
    {
        let entered = AsyncTestGate()
        let finish = AsyncTestGate()
        defer { finish.open() }
        try await self.withLaunchAgentEnvironment(port: AppProfile.current.defaultGatewayPort) {
            let manager = GatewayProcessManager()
            let appState = AppStateStore.shared
            let priorPause = appState.isPaused
            appState.isPaused = scenario == "resumed"
            defer { appState.isPaused = priorPause }
            manager.desiredActive = true
            let generation = manager.gatewayStartGeneration
            manager.bundledUpdateTask = Task {
                entered.open()
                await finish.wait()
                return .init(
                    activation: scenario == "resumed" ? .deferred : .ready, generation: generation, source: .request)
            }
            let request = Task { try await manager.prepareBundledRuntimeAfterUpdate() }
            await entered.wait()
            switch scenario {
            case "paused": appState.isPaused = true
            case "resumed":
                appState.isPaused = false
                manager.gatewayStartGeneration &+= 1
            case "quit": manager.isTerminating = true
            case "generation":
                manager.stop()
                await manager.waitForStartupAttempt()
            default: break
            }
            finish.open()
            if ["quit", "generation"].contains(scenario) {
                await #expect(throws: CancellationError.self) { try await request.value }
            } else {
                let activation = try await request.value
                #expect(activation == (["paused", "resumed"].contains(scenario) ? .deferred : .ready))
            }
            manager.bundledUpdateTask = nil
            #expect(!GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().contains { $0.first == "install" })
        }
    }

    @Test func `explicit runtime Retry advances beyond a joined passive giveup`() async throws {
        try await self.withLaunchAgentEnvironment(port: AppProfile.current.defaultGatewayPort) {
            let manager = GatewayProcessManager()
            let appState = AppStateStore.shared
            let priorPause = appState.isPaused
            appState.isPaused = false
            defer { appState.isPaused = priorPause }
            manager.desiredActive = true
            manager.handleChildEvent(.failed("passive child failure"), port: AppProfile.current.defaultGatewayPort)
            let generation = manager.gatewayStartGeneration
            manager.bundledUpdateTask = Task {
                .init(activation: .failed(reason: "passive child failure"), generation: generation, source: .recovery)
            }
            // There is no seeded selection here. Retry must reach the current owner check,
            // rather than returning the already-finished passive task's failure forever.
            await #expect(throws: GatewayHostingError.self) {
                try await manager.prepareBundledRuntimeAfterUpdate(source: .request)
            }
            #expect(manager.bundledUpdateTask == nil)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test(arguments: ["hosting", "startup"], [false, true])
    func `queued runtime Retry retains arrival generation across prior hosting and startup waits`(
        priorWork: String, stopped: Bool) async throws
    {
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        defer { release.open() }
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let manager = GatewayProcessManager()
            let appState = AppStateStore.shared
            let priorPause = appState.isPaused
            appState.isPaused = false
            defer { appState.isPaused = priorPause }
            try #require(!manager.usesSeededGateway)
            let generation = manager.gatewayStartGeneration
            if priorWork == "hosting" {
                manager.hostingChangeTask = Task {
                    entered.open()
                    await release.wait()
                }
            } else {
                manager.beginGatewayStartTask(generation: generation) {
                    entered.open()
                    await release.wait()
                }
            }
            let interruption = Task { @MainActor in
                await entered.wait()
                if stopped { manager.stop() }
                release.open()
                await manager.waitForPendingLaunchAgentDisable()
            }
            do {
                _ = try await manager.prepareBundledRuntimeAfterUpdate(source: .request)
                Issue.record("Fixture has no seeded runtime")
            } catch {
                // Without Stop, preparation must still reach its current installation owner.
                // Stop during either prior wait must cancel before adopting that newer lifecycle.
                if stopped {
                    #expect(error is CancellationError)
                } else {
                    #expect(error is GatewayHostingError)
                    #expect(error.localizedDescription ==
                        "This Gateway is no longer hosted by OpenClaw.app. Update it with its installation owner.")
                }
            }
            await interruption.value
            await manager.waitForStartupAttempt()
            manager.hostingChangeTask = nil
            #expect(!manager.desiredActive)
            #expect(manager.bundledUpdateTask == nil)
            #expect(manager.gatewayStartGeneration == generation + (stopped ? 1 : 0))
            #expect(!GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().contains { $0.first == "install" })
        }
    }

    @Test(arguments: [false, true])
    func `queued explicit runtime Retry cannot cross Stop through a retired or replaced passive task`(
        newerPassiveTask: Bool) async throws
    {
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let manager = GatewayProcessManager()
            let appState = AppStateStore.shared
            let priorPause = appState.isPaused
            appState.isPaused = false
            defer { appState.isPaused = priorPause }
            manager.desiredActive = true
            manager.handleChildEvent(.failed("passive child failure"), port: port)
            let generation = manager.gatewayStartGeneration
            manager.bundledUpdateTaskID = UUID()
            manager.bundledUpdateTask = Task { @MainActor in
                // This task can run only after the direct owner call below awaits its result.
                manager.stop()
                await manager.waitForStartupAttempt()
                if newerPassiveTask {
                    manager.bundledUpdateTaskID = UUID()
                    manager.bundledUpdateTask = Task {
                        .init(activation: .deferred, generation: manager.gatewayStartGeneration, source: .recovery)
                    }
                } else {
                    manager.bundledUpdateTask = nil
                    manager.bundledUpdateTaskID = nil
                }
                return .init(
                    activation: .failed(reason: "passive child failure"),
                    generation: generation,
                    source: .recovery)
            }
            do {
                _ = try await manager.prepareBundledRuntimeAfterUpdate(source: .request)
                Issue.record("A queued Retry crossed newer Stop intent")
            } catch {
                #expect(error is CancellationError)
            }
            #expect(!manager.desiredActive)
            #expect(manager.gatewayStartTask == nil)
            #expect(!GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().contains { $0.first == "install" })
            manager.bundledUpdateTask = nil
            manager.bundledUpdateTaskID = nil
        }
    }

    @Test func `runtime preparation refuses lost seeded ownership instead of reporting ready`() async throws {
        try await self.withLaunchAgentEnvironment(port: AppProfile.current.defaultGatewayPort) {
            let manager = GatewayProcessManager()
            try #require(!manager.usesSeededGateway)
            await #expect(throws: GatewayHostingError.self) {
                try await manager.prepareBundledRuntimeAfterUpdate()
            }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test func `terminal child failure stays stopped until an explicit request`() async throws {
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let appState = AppStateStore.shared
            let previousPause = appState.isPaused
            let previousHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            let manager = self.manager
            appState.isPaused = false
            manager.desiredActive = true
            defer {
                manager._testResetGatewayStartTask()
                appState.isPaused = previousPause
                AppDefaults.standard.set(previousHosting, forKey: GatewayHosting.defaultsKey)
            }
            let failure = "Gateway exited five times before becoming stable."

            manager.hostingChangeInProgress = true
            manager.handleChildEvent(.failed(failure), port: port)
            #expect(!manager.desiredActive)
            manager.setActive(true, source: .recovery)
            #expect(!manager.desiredActive)
            #expect(manager.status == .failed(failure))

            manager.hostingChangeInProgress = false
            manager.setActive(true, source: .request)
            #expect(manager.desiredActive)
            #expect(manager.status == .starting)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    private func fixtureGatewayPort() throws -> Int {
        try AppProfile.current.isActive ? GatewayEnvironment.gatewayPort() : self.availableGatewayPort()
    }

    private func availableGatewayPort() throws -> Int {
        let socket = try self.boundGatewaySocket()
        try socket.handle.close()
        return socket.port
    }

    private func boundGatewaySocket() throws -> (handle: FileHandle, port: Int) {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)

        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = 0
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketAddress in
                Darwin.bind(fd, socketAddress, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }

        var assigned = sockaddr_in()
        var assignedLength = socklen_t(MemoryLayout<sockaddr_in>.size)
        let resolved = withUnsafeMutablePointer(to: &assigned) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketAddress in
                getsockname(fd, socketAddress, &assignedLength)
            }
        }
        guard resolved == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        return (handle, Int(UInt16(bigEndian: assigned.sin_port)))
    }

    private func withGatewayConfig<T>(
        mode: String,
        port: Int? = nil,
        homeDirectory: URL? = nil,
        _ body: () async throws -> T) async throws -> T
    {
        let isolatedHome = try homeDirectory ?? makeTempDirForTests()
        defer {
            if homeDirectory == nil { try? FileManager.default.removeItem(at: isolatedHome) }
        }
        let configPath = TestIsolation.tempConfigPath()
        let portFragment = port.map { ",\"port\":\($0)" } ?? ""
        let config = #"{"gateway":{"mode":"\#(mode)""# + portFragment + "}}"
        try Data(config.utf8)
            .write(to: URL(fileURLWithPath: configPath))
        defer { try? FileManager.default.removeItem(atPath: configPath) }
        let environment: [String: String?] = [
            "OPENCLAW_CONFIG_PATH": configPath,
            "OPENCLAW_GATEWAY_PORT": nil,
        ]
        return try await TestIsolation.withIsolatedState(
            launchAgentHomeDirectory: isolatedHome,
            env: environment)
        {
            // Service ownership reads must stay inside this fixture's home, even without an explicit plist.
            try #require(LaunchAgentPlist.homeDirectoryURL.standardizedFileURL == isolatedHome
                .standardizedFileURL)
            return try await body()
        }
    }

    func withLaunchAgentEnvironment<T>(
        mode: String = "local",
        port: Int? = nil,
        homeDirectory: URL? = nil,
        statusPayload: String? =
            #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#,
        statusPayloads: [String]? = nil,
        commandDelayNanoseconds: UInt64 = 0,
        commandHook: (@Sendable ([String]) async -> Void)? = nil,
        _ body: () async throws -> T) async throws -> T
    {
        let marker = temporaryDirectoryForTests()
            .appendingPathComponent("openclaw-launchagent-marker-\(UUID().uuidString)")
        return try await self.withGatewayConfig(mode: mode, port: port, homeDirectory: homeDirectory) {
            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(marker)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true) { arguments in
                if commandDelayNanoseconds > 0 {
                    try? await Task.sleep(nanoseconds: commandDelayNanoseconds)
                }
                await commandHook?(arguments)
            }
            if let statusPayloads {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayloads(statusPayloads)
            } else {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(statusPayload)
            }
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            defer {
                GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(nil)
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
                self.manager.desiredActive = false
                self.manager._testClearLaunchAgentReadinessFailure()
                self.manager._testClearLaunchAgentInstallEvidence()
            }
            return try await body()
        }
    }

    private func writeManagedLaunchAgent(port: Int = 29871) throws {
        let runtime = AppProfile.current.stateDirectoryURL().appendingPathComponent("runtime/build-one")
        let plist = GatewayLaunchAgentManager.plistURL(
            homeDirectory: LaunchAgentPlist.homeDirectoryURL, profile: .current)
        try FileManager.default.createDirectory(
            at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
        let arguments = [
            runtime.appendingPathComponent("bin/bun").path,
            runtime.appendingPathComponent("lib/node_modules/openclaw/openclaw.mjs").path,
            "gateway", "--port", String(port),
        ]
        try PropertyListSerialization.data(
            fromPropertyList: ["ProgramArguments": arguments], format: .xml, options: 0).write(to: plist)
    }

    private func makeGatewayReadinessFixture(
        url: URL,
        clock: any Clock<Duration> = ContinuousClock(),
        childSupervisor: GatewayChildSupervisor = GatewayChildSupervisor(),
        endpointRevision: (@Sendable () -> UInt64)? = nil,
        taskFactory: @escaping GatewayTestWebSocketSession.TaskFactory)
        -> (session: GatewayTestWebSocketSession, connection: GatewayConnection, manager: GatewayProcessManager)
    {
        let session = GatewayTestWebSocketSession(taskFactory: taskFactory)
        let connection = GatewayConnection(testEndpointProvider: {
            .init(config: (url, nil, nil), routeAuthority: nil, revision: endpointRevision?())
        }, currentEndpointRevision: endpointRevision, sessionBox: WebSocketSessionBox(session: session))
        // Keep fixture dependencies private for the manager's whole lifetime;
        // late probe cleanup must not fall back to shared app services.
        let manager = GatewayProcessManager(readinessClock: clock, childSupervisor: childSupervisor)
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)
        return (session, connection, manager)
    }

    private func readinessRevision(_ manager: GatewayProcessManager, port: Int) -> UInt64 {
        manager.gatewayReadinessContext(purpose: .audit, port: port, generation: manager.gatewayStartGeneration)
            .readinessRevision
    }

    private func withExternalSocketReplacement(
        original: GatewayTestWebSocketTask, replacement: @escaping GatewayTestWebSocketSession.TaskFactory,
        _ body: @MainActor (Int, ManualTestClock, GatewayConnection, GatewayProcessManager) async throws -> Void)
        async throws
    {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)"))
        let clock = ManualTestClock()
        var childStarts = 0
        let supervisor = GatewayChildSupervisor(clock: clock, launcher: { _ in
            childStarts += 1
            throw CocoaError(.userCancelled)
        })
        let first = Mutex<GatewayTestWebSocketTask?>(original)
        let (session, connection, manager) = self.makeGatewayReadinessFixture(
            url: url, clock: clock, childSupervisor: supervisor, endpointRevision: { 1 })
        {
            first.withLock { socket in
                defer { socket = nil }
                return socket
            } ?? replacement()
        }
        try await self.withAttachedExternalGateway(port: port, connection: connection, manager: manager) {
            try #require(session.latestTask() === original)
            try await body(port, clock, connection, manager)
            #expect(session.snapshotMakeCount() == 2)
            #expect(session.latestTask() !== original)
            #expect(childStarts == 0)
        }
    }

    private func replaceExternalSocket(_ original: GatewayTestWebSocketTask, on connection: GatewayConnection)
        async throws -> GatewayConnection.ServerLease
    {
        let previous = try #require(await connection.captureServerLease())
        let deliveries = await connection.subscribe()
        original.emitReceiveFailure()
        let hello = await deliveries.first { @Sendable delivery in
            guard case .snapshot = delivery.push else { return false }
            return delivery.serverLease != previous
        }
        let replacement = try #require(hello?.serverLease)
        try #require(replacement.route == previous.route)
        try #require(replacement.endpointRevision == previous.endpointRevision)
        try #require(replacement.socketGeneration != previous.socketGeneration)
        try #require(await !connection.isCurrentServerLease(previous))
        try #require(await connection.isCurrentServerLease(replacement))
        return replacement
    }

    private func waitForControlSubscription(on connection: GatewayConnection) async throws {
        // The debug subscriber barrier uses a non-cancellable continuation. On suite timeout only,
        // register a temporary subscriber to drain it; never issue a handshake after cancellation.
        await withTaskCancellationHandler {
            await connection._test_waitForSubscriber()
        } onCancel: {
            Task { _ = await connection.subscribe() }
        }
        try Task.checkCancellation()
    }

    private func displaysAttachedPID(_ pid: Int32, manager: GatewayProcessManager) -> Bool {
        guard case let .attachedExisting(details) = manager.status else { return false }
        return details?.contains("pid \(pid) ") == true
    }

    private func withAttachedExternalGateway(
        port: Int, connection: GatewayConnection, manager: GatewayProcessManager, auditFirst: Bool = false,
        installation: GatewayProcessManager.Installation = .external,
        _ body: @MainActor () async throws -> Void) async throws
    {
        try await self.withExternalGatewayFixture(port: port, connection: connection, manager: manager) {
            if AppProfile.current.isActive {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
            }
            if auditFirst {
                manager.desiredActive = true
                try #require(manager.gatewayOwnership == nil)
                try #require(!manager.hasAppHostedGateway)
                try #require(await manager.waitForGatewayReady(timeout: 0.5))
                try #require(manager.status == .running(details: "pid 4343"))
            } else {
                if installation == .managed {
                    // A stopped app child leaves its installation record, not a supervised listener.
                    manager.gatewayOwnership = (port, .managed)
                    try #require(manager.status == .stopped && !manager.hasAppHostedGateway)
                    manager.setActive(true)
                    await manager.waitForStartupAttempt()
                } else {
                    try #require(await manager._testAttachExistingGatewayIfAvailable(port: port))
                }
                try #require(self.displaysAttachedPID(4343, manager: manager))
            }
            try #require(manager.gatewayOwnership?.port == port)
            try #require(manager.installation == installation)
            try await body()
        }
    }

    private func withExternalGatewayFixture(
        port: Int, connection: GatewayConnection, manager: GatewayProcessManager, hosting: GatewayHosting = .app,
        fakeSupervisorToDrain: GatewayChildSupervisor? = nil,
        _ body: @MainActor () async throws -> Void) async throws
    {
        try await self.withLaunchAgentEnvironment(port: port) {
            let appState = AppStateStore.shared
            let previousMode = appState.connectionMode
            let previousPause = appState.isPaused
            let previousHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            let previousResume = AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey)
            let previousProfileAccent = appState.profileAccent
            let previousSeamColor = appState.seamColorHex
            let previousMainKey = WorkActivityStore.shared.mainSessionKey
            defer {
                appState.connectionMode = previousMode
                appState.isPaused = previousPause
                AppDefaults.standard.set(previousHosting, forKey: GatewayHosting.defaultsKey)
                AppDefaults.standard.set(previousResume, forKey: GatewayLaunchAgentManager.resumeCommandKey)
                appState.profileAccent = previousProfileAccent
                appState.seamColorHex = previousSeamColor
                WorkActivityStore.shared.setMainSessionKey(previousMainKey)
            }
            appState.connectionMode = .local
            appState.isPaused = false
            if hosting == .app {
                AppDefaults.standard.removeObject(forKey: GatewayLaunchAgentManager.resumeCommandKey)
            }
            AppDefaults.standard.set(hosting.rawValue, forKey: GatewayHosting.defaultsKey)
            manager.setTestingHostingIsBundled(true)
            try #require(manager.gatewayHosting == hosting)
            if hosting == .app {
                await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: 4343), forPort: port)
            }
            @MainActor func cleanup() async {
                manager.desiredActive = false
                await manager.waitForStartupAttempt()
                await fakeSupervisorToDrain?.stop()
                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            }
            do {
                try await body()
            } catch {
                await cleanup()
                throw error
            }
            await cleanup()
        }
    }

    private func gatewayDescriptor(
        pid: Int32,
        command: String = "openclaw-gateway",
        executablePath: String = "/tmp/openclaw-gateway") -> PortGuardian.Descriptor
    {
        PortGuardian.Descriptor(pid: pid, command: command, executablePath: executablePath)
    }

    private func attachFailureReason(
        errorProvider: @escaping @Sendable () async throws -> GatewayConnection.Config) async throws -> String
    {
        let port = try self.availableGatewayPort()
        let connection = GatewayConnection(configProvider: errorProvider)
        let manager = GatewayProcessManager()
        manager.setTestingConnection(connection)
        manager.setTestingSkipControlChannelRefresh(true)
        let listener = self.gatewayDescriptor(pid: 4242)
        await PortGuardian.shared.setTestingDescriptor(listener, forPort: port)

        let attached = await manager._testAttachExistingGatewayIfAvailable(port: port)
        manager.desiredActive = false
        await connection.shutdown()
        await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)

        #expect(attached)
        guard case let .failed(reason) = manager.status else {
            Issue.record("expected attach failure")
            return ""
        }
        return reason
    }

    private nonisolated func gatewayTask(
        healthSucceedsAfter unavailableResponses: Int?,
        rejectedHealthRequest: (index: Int, code: String)? = nil,
        rejectionSent: AsyncTestGate? = nil,
        healthPayloads: [String] = [],
        connectGate: AsyncTestGate? = nil,
        stalledHealthRequest: Int? = nil,
        healthResponseGates: [AsyncTestGate?] = [],
        firstHealthRequest: AsyncTestGate? = nil,
        onHealthRequest: (@Sendable () -> Void)? = nil) -> GatewayTestWebSocketTask
    {
        let healthRequests = Mutex(0)
        return GatewayTestWebSocketTask(
            sendHook: { task, message, sendIndex in
                if sendIndex == 0, let connectGate {
                    await connectGate.wait()
                    try Task.checkCancellation()
                }
                guard sendIndex > 0 else { return }
                guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                guard GatewayWebSocketTestSupport.requestMethod(from: message) == "health" else {
                    task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                    return
                }
                let healthIndex = healthRequests.withLock {
                    $0 += 1
                    return $0
                }
                onHealthRequest?()
                if healthIndex == 1 { firstHealthRequest?.open() }
                if healthResponseGates.indices.contains(healthIndex - 1) {
                    await healthResponseGates[healthIndex - 1]?.wait()
                }
                if healthIndex == stalledHealthRequest { return }
                let rejection = healthIndex == rejectedHealthRequest?.index ? rejectedHealthRequest?.code : nil
                if rejection != nil || (unavailableResponses.map { healthIndex <= $0 } ?? true) {
                    let response = Data(
                        """
                        {"type":"res","id":"\(id)","ok":false,
                         "error":{"code":"\(rejection ?? "UNAVAILABLE")","message":"gateway awaiting authorization"}}
                        """.utf8)
                    task.emitReceiveSuccess(.data(response))
                    rejectionSent?.open()
                    return
                }
                let payload = healthPayloads.isEmpty ? #"{"ok":true}"# :
                    healthPayloads[min(healthIndex, healthPayloads.count) - 1]
                task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id, payload: payload)))
            })
    }

    private func loadedGatewayStatus(
        port: Int,
        pid: Int32 = 4242,
        configAudit: String = #"{"ok":true,"issues":[]}"#) -> String
    {
        """
        {"ok":true,"service":{
          "loaded":true,
          "runtimeIntent":{"status":"known","stored":false,"revision":"absent"},
          "runtime":{"status":"running","pid":\(pid)},
          "command":{"programArguments":["openclaw","gateway","--port","\(port)"]},
          "configAudit":\(configAudit)
        }}
        """
    }

    private func waitForCondition(
        attempts: Int = 100,
        _ condition: () -> Bool) async
    {
        for _ in 0..<attempts {
            if condition() { break }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
    }

    @Test(arguments: [false, true], ["exact", "unset", "beta", "dev"])
    func `published paused Node install retains service hosting without daemon work`(
        packageOnly: Bool, policy: String) async throws
    {
        try await self.withLaunchAgentEnvironment {
            let defaults = AppDefaults.standard
            let keys = [
                onboardingSeenKey,
                pauseDefaultsKey,
                cliInstallPolicyKey,
                GatewayHosting.defaultsKey,
                GatewayLaunchAgentManager.resumeCommandKey,
            ]
            let saved = keys.map { ($0, defaults.object(forKey: $0)) }
            defer {
                for (key, value) in saved {
                    if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
                }
            }
            defaults.set(true, forKey: onboardingSeenKey)
            defaults.set(true, forKey: pauseDefaultsKey)
            for key in [cliInstallPolicyKey, GatewayHosting.defaultsKey, GatewayLaunchAgentManager.resumeCommandKey] {
                defaults.removeObject(forKey: key)
            }
            if policy != "unset" { defaults.set(policy, forKey: cliInstallPolicyKey) }
            let managed = ["exact", "unset"].contains(policy)
            let (state, node, entry, wrapper) = try self.makeLegacyNodeInstall(packageOnly: packageOnly)
            let manager = GatewayProcessManager()
            if !BundledRuntime.isBundledApp {
                try manager.initializeGatewayHosting()
                #expect(defaults.object(forKey: GatewayHosting.defaultsKey) == nil)
                defaults.set(false, forKey: pauseDefaultsKey)
                #expect(try manager.serviceCLIForResume() == nil)
                return
            }
            let appState = AppStateStore.shared
            let previousMode = appState.connectionMode
            appState.connectionMode = .local
            defer { appState.connectionMode = previousMode }
            manager.stop()
            await manager.waitForStartupAttempt()
            #expect(defaults.string(forKey: GatewayHosting.defaultsKey) == (managed ? "service" : nil))
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
            #expect(manager.installation == (managed ? .managed : .external))
            #expect(defaults.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) == nil)
            #expect(manager.retainedServiceCLI == nil)
            #expect(!FileManager.default.fileExists(atPath: state.appendingPathComponent("runtime").path))
            #expect(try manager.serviceCLIForResume() == nil)
            try #require(appState.connectionMode == .local)
            #expect(try manager.shouldDeferLegacyServiceWhilePaused() == managed)
            #expect(!manager.keepGatewayRunningAvailable)
            defaults.set(false, forKey: pauseDefaultsKey)
            let resumed = GatewayProcessManager()
            if managed {
                let cli = try #require(try resumed.serviceCLIForResume())
                let expectedPrefix = [node, entry].map { $0.resolvingSymlinksInPath().path }
                #expect(cli.prefix == expectedPrefix)
                #expect(!cli.hadRuntimePin)
                #expect(await resumed.enableLaunchAgentIfNeeded(port: 29871).installed)
                let install = try #require(GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
                    .first { $0.contains("install") })
                #expect(Array(install.prefix(2)) == expectedPrefix)
                #expect(!install.contains("bun"))
                defaults.removeObject(forKey: GatewayLaunchAgentManager.resumeCommandKey)
                defaults.removeObject(forKey: GatewayHosting.defaultsKey)
                let plist = GatewayLaunchAgentManager.plistURL(
                    homeDirectory: LaunchAgentPlist.homeDirectoryURL, profile: .current)
                try FileManager.default.createDirectory(
                    at: plist.deletingLastPathComponent(),
                    withIntermediateDirectories: true)
                try PropertyListSerialization.data(fromPropertyList: [
                    "ProgramArguments": [node.path, entry.path, "gateway", "--port", "29871"],
                ], format: .xml, options: 0).write(to: plist)
                let registered = GatewayProcessManager()
                try registered.initializeGatewayHosting()
                #expect(defaults.string(forKey: GatewayHosting.defaultsKey) == "service")
                try FileManager.default.removeItem(at: plist)
            } else {
                #expect(try resumed.serviceCLIForResume() == nil)
            }
            defaults.removeObject(forKey: GatewayLaunchAgentManager.resumeCommandKey)
            defaults.removeObject(forKey: GatewayHosting.defaultsKey)
            try Data("#!/bin/sh\nexec /operator/openclaw \"$@\"\n".utf8).write(to: wrapper)
            let external = GatewayProcessManager()
            try external.initializeGatewayHosting()
            #expect(external.installation == .external)
            #expect(defaults.object(forKey: GatewayHosting.defaultsKey) == nil)
            #expect(try external.serviceCLIForResume() == nil)
        }
    }

    private func makeLegacyNodeInstall(packageOnly: Bool = false) throws -> (URL, URL, URL, URL) {
        let state = AppProfile.current.stateDirectoryURL(homeDirectory: LaunchAgentPlist.homeDirectoryURL)
        setenv("OPENCLAW_STATE_DIR", state.path, 1)
        let node = state.appendingPathComponent("tools/node/bin/node")
        let package = state.appendingPathComponent("tools/node/lib/node_modules/openclaw")
        let entry = package.appendingPathComponent("dist/entry.js")
        let wrapper = state.appendingPathComponent("bin/openclaw")
        for directory in [
            node.deletingLastPathComponent(),
            entry.deletingLastPathComponent(),
            wrapper.deletingLastPathComponent(),
        ] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        try Data("#!/bin/sh\nexit 91\n".utf8).write(to: node)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: node.path)
        try Data("// legacy package fixture\n".utf8).write(to: entry)
        try Data(#"{"name":"openclaw","version":"2026.9.7"}"#.utf8)
            .write(to: package.appendingPathComponent("package.json"))
        if !packageOnly {
            try Data(("#!/usr/bin/env bash\nset -euo pipefail\nexec \"" + node.path + "\" \"" + entry
                    .path + "\" \"$@\"\n").utf8)
                .write(to: wrapper)
        }
        return (state, node, entry, wrapper)
    }

    @Test(arguments: ["operator-wrapper", "runtime-alias"])
    func `legacy resume rejects changed file authority during status inspection`(_ change: String) async throws {
        guard BundledRuntime.isBundledApp else { return }
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let defaults = AppDefaults.standard
            let keys = [
                onboardingSeenKey,
                pauseDefaultsKey,
                cliInstallPolicyKey,
                GatewayHosting.defaultsKey,
                GatewayLaunchAgentManager.resumeCommandKey,
            ]
            let saved = keys.map { ($0, defaults.object(forKey: $0)) }
            defer {
                for (key, value) in saved {
                    if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
                }
            }
            defaults.set(true, forKey: onboardingSeenKey)
            defaults.set(false, forKey: pauseDefaultsKey)
            defaults.set("exact", forKey: cliInstallPolicyKey)
            defaults.removeObject(forKey: GatewayHosting.defaultsKey)
            defaults.removeObject(forKey: GatewayLaunchAgentManager.resumeCommandKey)
            let (state, _, _, wrapper) = try self.makeLegacyNodeInstall(packageOnly: change == "runtime-alias")
            let alias = state.appendingPathComponent("tools/node")
            if change == "runtime-alias" {
                let original = state.appendingPathComponent("tools/node-v26.1.0")
                try FileManager.default.moveItem(at: alias, to: original)
                try FileManager.default.copyItem(at: original, to: state.appendingPathComponent("tools/node-v26.2.0"))
                try FileManager.default.createSymbolicLink(atPath: alias.path, withDestinationPath: "node-v26.1.0")
            }
            let inferred = try #require(try GatewayProcessManager().serviceCLIForResume())
            // Inferred authority must remain distinguishable after an app relaunch.
            let persisted = try GatewayLaunchAgentManager.resumeData(for: inferred)
            let manager = GatewayProcessManager()
            manager.retainedServiceCLI = try GatewayLaunchAgentManager.resumeCLI(from: persisted, stateDirectory: state)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true, beforeReturning: { arguments in
                if arguments.first == "status" {
                    do {
                        if change == "runtime-alias" {
                            try FileManager.default.removeItem(at: alias)
                            try FileManager.default.createSymbolicLink(
                                atPath: alias.path,
                                withDestinationPath: "node-v26.2.0")
                        } else {
                            try Data("#!/bin/sh\nexec /operator/openclaw \"$@\"\n".utf8).write(to: wrapper)
                        }
                    } catch { Issue.record(error) }
                }
            })
            let error = await manager.enableLaunchAgentIfNeeded(port: port).error
            #expect(error?.contains("legacy Gateway installation changed") == true)
            #expect(!GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().contains { $0.first == "install" })
            if change == "runtime-alias" {
                #expect(try FileManager.default.destinationOfSymbolicLink(atPath: alias.path) == "node-v26.2.0")
            } else {
                #expect(try String(contentsOf: wrapper, encoding: .utf8).contains("/operator/openclaw"))
            }
        }
    }

    @Test(arguments: [
        "outside-entrypoint", "unsupported-command", "malformed-plist", "absent",
        "unknown-runtime-intent", "changed-runtime-intent",
    ])
    func `pause preserves unretainable services and distinguishes absence`(_ definition: String) async throws {
        try await self.withLaunchAgentEnvironment(port: AppProfile.current.defaultGatewayPort) {
            let manager = self.manager
            let state = AppProfile.current.stateDirectoryURL()
            let priorHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            AppDefaults.standard.set(GatewayHosting.service.rawValue, forKey: GatewayHosting.defaultsKey)
            defer {
                manager.retainedServiceCLI = nil
                AppDefaults.standard.set(priorHosting, forKey: GatewayHosting.defaultsKey)
            }
            let plist = GatewayLaunchAgentManager.plistURL(
                homeDirectory: LaunchAgentPlist.homeDirectoryURL, profile: .current)
            try FileManager.default.createDirectory(
                at: plist.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            let prefix = definition == "unsupported-command"
                ? [state.appendingPathComponent("bin/openclaw").path]
                : [
                    state.appendingPathComponent("tools/node-version/bin/node").path,
                    definition.hasSuffix("runtime-intent")
                        ? state.appendingPathComponent("tools/node-version/lib/node_modules/openclaw/openclaw.mjs").path
                        : LaunchAgentPlist.homeDirectoryURL.appendingPathComponent("outside-package/openclaw.mjs").path,
                ]
            if definition == "unknown-runtime-intent" {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                    #"{"service":{"runtimeIntent":{"status":"unknown","stored":true,"revision":"malformed"}}}"#)
            } else if definition == "changed-runtime-intent" {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayloads([
                    #"{"service":{"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#,
                    Self.pinnedStatus(executable: prefix[0]),
                ])
            }
            let original = try definition == "malformed-plist" ? Data("invalid plist".utf8) :
                PropertyListSerialization.data(fromPropertyList: [
                    "ProgramArguments": prefix + ["gateway", "--port", String(AppProfile.current.defaultGatewayPort)],
                ], format: .xml, options: 0)
            if definition != "absent" { try original.write(to: plist) }
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true, beforeReturning: { arguments in
                if arguments.first == "uninstall" { try? FileManager.default.removeItem(at: plist) }
            })

            if definition == "outside-entrypoint" {
                #expect(manager.installation == .external)
            }
            manager.stop()
            await manager.waitForStartupAttempt()

            if definition == "absent" {
                #expect(manager.status == .stopped)
                #expect(!GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .contains { $0.first == "uninstall" })
                #expect(AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) == nil)
                return
            }
            #expect((try? Data(contentsOf: plist)) == original)
            #expect(!GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().contains { $0.first == "uninstall" })
            #expect(AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) == nil)
            if definition == "outside-entrypoint" {
                #expect(manager.status == .stopped)
                return
            }
            guard case .failed = manager.status else { Issue.record("Pause must explain why the service was preserved")
                return
            }
        }
    }

    @Test(
        arguments: [false, true],
        ["managed-node", "pinned-managed-node", "operator-node", "operator-bun", "seeded-bun", "pending-bun"])
    func `pausing an app managed service preserves its runtime through resume and relaunch`(
        relaunch: Bool,
        runtimeLocation: String) async throws
    {
        try await self.withLaunchAgentEnvironment {
            let manager = self.manager
            defer { manager.retainedServiceCLI = nil }
            let state = AppProfile.current.stateDirectoryURL()
            // This fixture models the app's fixed profile state; the enclosing isolation restores the env.
            setenv("OPENCLAW_STATE_DIR", state.path, 1)
            let executable = switch runtimeLocation {
            case "managed-node", "pinned-managed-node": state.appendingPathComponent("tools/node/bin/node").path
            case "operator-node": "/operator/node"
            case "operator-bun": "/operator/bun"
            default: state.appendingPathComponent("runtime/build-one/bin/bun").path
            }
            let package = runtimeLocation.hasSuffix("bun")
                ? "runtime/build-one/lib/node_modules/openclaw/openclaw.mjs"
                : "lib/node_modules/openclaw/openclaw.mjs"
            let prefix = [executable, state.appendingPathComponent(package).path]
            let pending = runtimeLocation == "pending-bun"
            let hadRuntimePin = runtimeLocation == "pinned-managed-node"
            if pending {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                    #"{"service":{"runtimeIntent":{"status":"migrationPending","nextStep":"run openclaw doctor"}}}"#)
            }
            if hadRuntimePin {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(Self.pinnedStatus(executable: executable))
            }
            let sqlite = state.appendingPathComponent("tools/sqlite/libsqlite3.dylib").path
            let artifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
                directory: state.appendingPathComponent("service-env"), profile: .current)
            try FileManager.default.createDirectory(
                at: artifacts.environment.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            try Data("#!/bin/sh\nexec \"$@\"\n".utf8).write(to: artifacts.wrapper)
            try Data(("export CHANNEL_FIXTURE='synthetic'\nexport OPENCLAW_SQLITE_LIBRARY='" + sqlite + "'\n").utf8)
                .write(to: artifacts.environment)
            let plist = GatewayLaunchAgentManager.plistURL(
                homeDirectory: LaunchAgentPlist.homeDirectoryURL,
                profile: .current)
            try FileManager.default.createDirectory(
                at: plist.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            try PropertyListSerialization.data(fromPropertyList: [
                "ProgramArguments": ["/bin/sh", artifacts.wrapper.path, artifacts.environment.path] + prefix + [
                    "gateway",
                    "--port",
                    "29871",
                ],
            ], format: .xml, options: 0).write(to: plist)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true, beforeReturning: { arguments in
                if arguments.first == "uninstall" {
                    try? FileManager.default.removeItem(at: plist)
                    GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                        #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#)
                }
            })
            manager.stop()
            await manager.waitForStartupAttempt()
            if pending {
                #expect(manager.status == .stopped)
                #expect(FileManager.default.fileExists(atPath: plist.path))
                #expect(manager.retainedServiceCLI?.prefix == prefix)
                #expect(manager.retainedServiceCLI?.hadRuntimePin == true)
                let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                #expect(calls.contains { $0.first == "stop" })
                #expect(!calls.contains { $0.first == "uninstall" || $0.first == "install" })
                return
            }
            #expect(!FileManager.default.fileExists(atPath: plist.path))
            #expect(try await !GatewayLaunchAgentManager.hasRuntimePin(stateDirectory: state, profile: .current))
            let receipt = try #require(AppDefaults.standard.data(forKey: GatewayLaunchAgentManager.resumeCommandKey))
            #expect(!String(decoding: receipt, as: UTF8.self).contains("synthetic"))
            let resumed = relaunch ? GatewayProcessManager() : manager
            #expect(await resumed.enableLaunchAgentIfNeeded(port: 29871).installed)
            #expect(resumed.gatewayHosting == .service)
            #expect(resumed.retainedServiceCLI?.environment["CHANNEL_FIXTURE"] == "synthetic")
            #expect(resumed.retainedServiceCLI?.sqliteLibrary == sqlite)
            #expect(resumed.retainedServiceCLI?.hadRuntimePin == hadRuntimePin)
            let calls = GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
            let install = try #require(calls.first { $0.contains("install") })
            #expect(Array(install.prefix(2)) == prefix)
            let runtime = try #require(install.firstIndex(of: "--runtime"))
            #expect(install[runtime + 1] == URL(fileURLWithPath: executable).lastPathComponent)
            if runtimeLocation == "managed-node" {
                #expect(!install.contains("--runtime-path"))
            } else {
                let runtimePath = try #require(install.firstIndex(of: "--runtime-path"))
                #expect(install[runtimePath + 1] == executable)
            }
            #expect(GatewayLaunchAgentManager.isManagedNode(executable, stateDirectory: state)
                == ["managed-node", "pinned-managed-node"].contains(runtimeLocation))
        }
    }

    @Test(arguments: [false, true])
    func `paused bundled update refreshes resume paths and preserves operator runtimes`(
        operatorRuntime: Bool) async throws
    {
        try await self.withLaunchAgentEnvironment {
            let state = AppProfile.current.stateDirectoryURL()
            setenv("OPENCLAW_STATE_DIR", state.path, 1)
            defer { AppDefaults.standard.removeObject(forKey: GatewayLaunchAgentManager.resumeCommandKey) }
            let old = BundledRuntime(root: state.appendingPathComponent("runtime/previous-build"))
            let replacement = BundledRuntime(root: state.appendingPathComponent("runtime/new-build"))
            let original = GatewayLaunchAgentManager.InstalledServiceCLI(
                prefix: [operatorRuntime ? "/operator/bun" : old.bun.path, old.cliCommand[1]],
                sqliteLibrary: old.sqliteLibrary.path,
                environment: ["FIXTURE_SERVICE": "retained", "OPENCLAW_SQLITE_LIBRARY": old.sqliteLibrary.path],
                usesGeneratedEnvironment: true,
                hadRuntimePin: true)
            let artifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
                directory: state.appendingPathComponent("service-env"), profile: .current)
            try FileManager.default.createDirectory(
                at: artifacts.environment.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            try Data("#!/bin/sh\n".utf8).write(to: artifacts.wrapper)
            try Data(("export FIXTURE_SERVICE='retained'\nexport OPENCLAW_SQLITE_LIBRARY='" + old.sqliteLibrary
                    .path + "'\n").utf8)
                .write(to: artifacts.environment)
            try AppDefaults.standard.set(
                GatewayLaunchAgentManager.resumeData(for: original),
                forKey: GatewayLaunchAgentManager.resumeCommandKey)
            let manager = GatewayProcessManager()
            #expect(manager.retainedServiceCLI == nil)
            let update = try #require(try manager.preparePausedServiceUpdate())
            #expect(GatewayHosting.usesSeededGateway(
                hasService: false, installedCLI: nil, hasCurrentSeed: true, stateDirectory: state,
                hasRetainedService: true, retainedCLI: manager.retainedServiceCLI))
            if operatorRuntime {
                do {
                    try await manager.completePausedServiceUpdate(update, runtime: replacement, checkCurrent: {})
                    Issue.record("Expected the operator runtime warning")
                } catch {
                    #expect(error
                        .localizedDescription == "Gateway service uses an operator-pinned runtime; update it yourself")
                }
                #expect(AppDefaults.standard.data(forKey: GatewayLaunchAgentManager.resumeCommandKey) == update.record)
            } else {
                try await manager.completePausedServiceUpdate(update, runtime: replacement, checkCurrent: {})
                #expect(manager.retainedServiceCLI?.environment["FIXTURE_SERVICE"] == "retained")
                #expect(manager.retainedServiceCLI?.usesGeneratedEnvironment == true)
                #expect(manager.retainedServiceCLI?.hadRuntimePin == true)
            }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "--runtime-intent-only", "--json"],
            ])
            try makeExecutableForTests(at: replacement.bun)
            defer { try? FileManager.default.removeItem(at: state.appendingPathComponent("runtime")) }
            let resumed = GatewayProcessManager()
            #expect(await resumed.enableLaunchAgentIfNeeded(port: 29871).installed)
            let command = try #require(GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
                .first { $0.contains("install") })
            // The resumed service keeps the stable Bun path its macOS grants belong to.
            let expected = operatorRuntime ? original : GatewayLaunchAgentManager.InstalledServiceCLI(
                prefix: [replacement.serviceBun.path, replacement.cliCommand[1]],
                sqliteLibrary: replacement.sqliteLibrary.path)
            #expect(Array(command.prefix(2)) == expected.prefix)
            let runtimePath = try #require(command.firstIndex(of: "--runtime-path"))
            #expect(command[runtimePath + 1] == expected.prefix[0])
            #expect(FileManager.default.contentsEqual(
                atPath: replacement.serviceBun.path, andPath: replacement.bun.path) == !operatorRuntime)
            #expect(resumed.retainedServiceCLI?.sqliteLibrary == expected.sqliteLibrary)
            #expect(resumed.retainedServiceCLI?.environment["OPENCLAW_SQLITE_LIBRARY"] == expected.sqliteLibrary)
        }
    }

    private nonisolated static func pinnedStatus(executable: String) -> String {
        #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":true,"revision":"operator-pin","definition":"fixture","pin":{"runtime":"node","path":"\#(executable)"}}}}"#
    }

    @Test func `invalid retained service command prevents a missing service Bun install`() async throws {
        try await self.withLaunchAgentEnvironment {
            defer { AppDefaults.standard.removeObject(forKey: GatewayLaunchAgentManager.resumeCommandKey) }
            let data = try JSONSerialization.data(withJSONObject: ["prefix": [
                "/operator/node",
                "/operator/openclaw.mjs",
            ]])
            AppDefaults.standard.set(data, forKey: GatewayLaunchAgentManager.resumeCommandKey)
            let error = await self.manager.enableLaunchAgentIfNeeded(port: 29871).error
            #expect(error?.contains("retained Gateway command is invalid") == true)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test func `coalesces concurrent launch agent enable requests`() async throws {
        let port = 19081
        try await self.withLaunchAgentEnvironment(
            statusPayload: #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#)
        {
            let manager = self.manager
            async let first: String? = manager.enableLaunchAgentIfNeeded(port: port).error
            async let second: String? = manager.enableLaunchAgentIfNeeded(port: port).error
            _ = await (first, second)

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "status" }.count == 1)
            #expect(calls.filter { $0.first == "install" }.count == 1)
        }
    }

    @Test func `pause clears migration failure and resumes through the retained Node install`() async throws {
        try await self.withLaunchAgentEnvironment {
            let manager = self.manager
            let prefix = ["/fixture/tools/node/bin/node", "/fixture/lib/node_modules/openclaw/openclaw.mjs"]
            manager.retainedServiceCLI = .init(prefix: prefix, sqliteLibrary: nil)
            defer { manager.retainedServiceCLI = nil }
            manager.nodeMigrationFailure = "The core version update is offline."
            manager.desiredActive = true
            manager.stop()
            manager.desiredActive = true
            #expect(manager.nodeMigrationFailure == nil)
            #expect(await manager.enableLaunchAgentIfNeeded(port: 29871).installed)
            let installs = GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
                .filter { $0.contains("install") }
            #expect(installs.count == 1)
            #expect(installs.first?.prefix(prefix.count) == prefix[...])
        }
    }

    @Test func `pause drains an owned child when a managed service appeared after startup`() async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        try await self.withLaunchAgentEnvironment(homeDirectory: root) {
            let manager = self.manager
            defer { manager.retainedServiceCLI = nil }
            try "trap 'exit 0' TERM\nIFS= read -r value\n".write(
                to: root.appendingPathComponent("openclaw.mjs"), atomically: true, encoding: .utf8)
            let pid = try await manager.childSupervisor.start(configuration: .init(
                bun: URL(fileURLWithPath: "/bin/sh"),
                packageRoot: root,
                environment: [:],
                logPath: root.appendingPathComponent("gateway.log").path,
                port: 29871,
                allowUnconfigured: false), onEvent: { _ in })
            do {
                let runtime = AppProfile.current.stateDirectoryURL().appendingPathComponent("runtime/build-one")
                let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: root, profile: .current)
                try FileManager.default.createDirectory(
                    at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
                let arguments = [
                    runtime.appendingPathComponent("bin/bun").path,
                    runtime.appendingPathComponent("lib/node_modules/openclaw/openclaw.mjs").path,
                    "gateway", "--port", "29871",
                ]
                try PropertyListSerialization.data(
                    fromPropertyList: ["ProgramArguments": arguments], format: .xml, options: 0).write(to: plist)
                try #require(manager.gatewayHosting == .service)
                try #require(manager.childSupervisor.isActive)

                manager.stop()
                await manager.waitForStartupAttempt()

                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().contains(["uninstall"]))
                #expect(!manager.childSupervisor.isActive)
                #expect(kill(pid, 0) == -1 && errno == ESRCH)
            } catch {
                await manager.childSupervisor.stop()
                throw error
            }
            await manager.childSupervisor.stop()
        }
    }

    @Test(arguments: [false, true])
    func `app hosting refuses settings that cannot survive relaunch before changing the service`(
        generatedEnvironment: Bool) async throws
    {
        guard BundledRuntime.isBundledApp else { return }
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let appState = AppStateStore.shared
            let previousMode = appState.connectionMode
            appState.connectionMode = .local
            defer { appState.connectionMode = previousMode }
            let state = AppProfile.current.stateDirectoryURL()
            setenv("OPENCLAW_STATE_DIR", state.path, 1)
            let serviceEnvironment = state.appendingPathComponent("service-env")
            try #require(!FileManager.default.fileExists(atPath: serviceEnvironment.path))
            defer { try? FileManager.default.removeItem(at: serviceEnvironment) }
            let runtime = BundledRuntime(root: state.appendingPathComponent("runtime/installed"))
            let plist = GatewayLaunchAgentManager.plistURL(
                homeDirectory: LaunchAgentPlist.homeDirectoryURL, profile: .current)
            try FileManager.default.createDirectory(
                at: plist.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            var arguments = runtime.cliCommand + ["gateway", "--port", String(port)]
            if generatedEnvironment {
                let artifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
                    directory: state.appendingPathComponent("service-env"), profile: .current)
                try FileManager.default.createDirectory(
                    at: artifacts.wrapper.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Data("#!/bin/sh\n".utf8).write(to: artifacts.wrapper)
                try Data("export DURABLE_FIXTURE='durable'\n".utf8).write(to: artifacts.environment)
                arguments = ["/bin/sh", artifacts.wrapper.path, artifacts.environment.path] + arguments
            }
            let definition = try PropertyListSerialization.data(fromPropertyList: [
                "ProgramArguments": arguments,
                "EnvironmentVariables": ["INLINE_FIXTURE": "must-survive-relaunch"],
            ], format: .xml, options: 0)
            try definition.write(to: plist)
            let manager = GatewayProcessManager()
            try #require(manager.keepGatewayRunningAvailable)
            do {
                try await manager.setKeepGatewayRunning(false)
                Issue.record("loss-prone hosting change was accepted")
            } catch {
                #expect(error.localizedDescription.contains("Gateway settings exist only in its service definition"))
                #expect(error.localizedDescription.contains("openclaw gateway install --force"))
            }
            #expect(manager.gatewayHosting == .service)
            #expect(try Data(contentsOf: plist) == definition)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
            #expect(!FileManager.default.fileExists(atPath: state.appendingPathComponent("runtime").path))
        }
    }

    @Test func `hosting request retired during prior work dispatches no daemon command`() async throws {
        let requested = AsyncTestGate()
        let finishUpdate = AsyncTestGate()
        defer { finishUpdate.open() }
        try await self.withLaunchAgentEnvironment {
            let manager = GatewayProcessManager()
            manager.bundledUpdateTask = Task {
                await finishUpdate.wait()
                return .init(activation: .ready, generation: manager.gatewayStartGeneration, source: .request)
            }
            var authorized = true
            let request = Task {
                try await manager.setKeepGatewayRunning(true) {
                    requested.open()
                    return authorized
                }
            }
            await requested.wait()
            authorized = false
            finishUpdate.open()
            await #expect(throws: CancellationError.self) { try await request.value }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
            #expect(manager.hostingChangeTask == nil)
            manager.bundledUpdateTask = nil
        }
    }

    @Test func `hosting changes retain resume intent across failed service removal`() async throws {
        let pinReads = Mutex(0)
        try await self.withLaunchAgentEnvironment(commandHook: { args in
            guard args.contains("--runtime-intent-only") else { return }
            let count = pinReads.withLock { value in
                value += 1
                return value
            }
            if count == 2 {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                    #"{"ok":false,"message":"fixture uninstall failed"}"#)
            }
        }) {
            let previousHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            AppDefaults.standard.set(GatewayHosting.service.rawValue, forKey: GatewayHosting.defaultsKey)
            defer { AppDefaults.standard.set(previousHosting, forKey: GatewayHosting.defaultsKey) }
            let manager = self.manager
            try self.writeManagedLaunchAgent()
            defer { manager.retainedServiceCLI = nil }
            manager.hostingChangeInProgress = true
            defer { manager.hostingChangeInProgress = false }
            manager.desiredActive = false
            manager.setActive(true)
            #expect(manager.desiredActive)
            #expect(manager.status != .starting)

            manager.stop(preservingActivationIntent: true)
            await manager.waitForStartupAttempt()
            #expect(manager.desiredActive)
            #expect(manager.lastFailureReason == "fixture uninstall failed")

            GatewayLaunchAgentManager
                .setTestingDaemonStatusPayload(
                    #"{"ok":true,"service":{"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#)
            manager.stop(preservingActivationIntent: true)
            await manager.waitForStartupAttempt()
            #expect(manager.desiredActive)
            #expect(manager.lastFailureReason == nil)
            manager.setActive(false)
            await manager.waitForStartupAttempt()
            #expect(!manager.desiredActive)
        }
    }

    @Test func `hosting stop rechecks custody after asynchronous CLI resolution`() async throws {
        let resolving = AsyncTestGate()
        let finishResolution = AsyncTestGate()
        defer { finishResolution.open() }
        try await self.withLaunchAgentEnvironment {
            try self.writeManagedLaunchAgent()
            defer { self.manager.retainedServiceCLI = nil }
            let defaults = AppDefaults.standard
            let previousHosting = defaults.object(forKey: GatewayHosting.defaultsKey)
            defaults.set(GatewayHosting.service.rawValue, forKey: GatewayHosting.defaultsKey)
            defer {
                if let previousHosting {
                    defaults.set(previousHosting, forKey: GatewayHosting.defaultsKey)
                } else {
                    defaults.removeObject(forKey: GatewayHosting.defaultsKey)
                }
            }
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true, resolveCLI: { _, _ in
                resolving.open()
                await finishResolution.wait()
                return .executable(["openclaw"])
            })
            let manager = self.manager
            manager.desiredActive = true
            var current = true
            manager.stop(preservingActivationIntent: true, mutationCheck: {
                guard current else { throw GatewayHostingError(message: "operator changed the service") }
            })
            await resolving.wait()
            current = false
            finishResolution.open()
            await manager.waitForPendingLaunchAgentDisable()
            #expect(manager.lastFailureReason == "operator changed the service")
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "--runtime-intent-only", "--json"],
                ["status", "--runtime-intent-only", "--json"],
            ])
        }
    }

    @Test func `hosting stop rechecks custody after waiting for admitted service work`() async throws {
        let enteredDrain = AsyncTestGate()
        let finishDrain = AsyncTestGate()
        defer { finishDrain.open() }
        try await self.withLaunchAgentEnvironment {
            let manager = self.manager
            manager.desiredActive = true
            var current = true
            manager.launchAgentEnableTask = Task {
                enteredDrain.open()
                await finishDrain.wait()
                return [:]
            }
            manager.stop(preservingActivationIntent: true, mutationCheck: {
                guard current else { throw GatewayHostingError(message: "operator changed the service") }
            })
            await enteredDrain.wait()
            current = false
            finishDrain.open()
            await manager.waitForPendingLaunchAgentDisable()
            manager.launchAgentEnableTask = nil
            #expect(manager.lastFailureReason == "operator changed the service")
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    private func makeServiceBunFixture(home: URL) throws -> BundledRuntime {
        let runtime = BundledRuntime(root: home.appendingPathComponent("runtime/candidate"))
        try FileManager.default.createDirectory(
            at: runtime.bun.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(
            at: runtime.serviceBun.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("candidate executable".utf8).write(to: runtime.bun)
        try Data("installed executable".utf8).write(to: runtime.serviceBun)
        return runtime
    }

    @Test(arguments: ["selection", "disabled", "custody", "cancelled", "executable"])
    func `service installation keeps the live Bun when authority changes during preparation`(
        withdrawal: String) async throws
    {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let runtime = try self.makeServiceBunFixture(home: home)
        let marker = home.appendingPathComponent("disabled")
        let current = Mutex(true)
        try await self.withLaunchAgentEnvironment(homeDirectory: home, commandHook: { args in
            guard args.first == "status" else { return }
            #expect((try? String(contentsOf: runtime.serviceBun, encoding: .utf8)) == "installed executable")
            switch withdrawal {
            case "selection":
                current.withLock { $0 = false }
            case "disabled":
                try? Data().write(to: marker)
            case "custody":
                let plist = GatewayLaunchAgentManager.plistURL(
                    homeDirectory: LaunchAgentPlist.homeDirectoryURL, profile: .current)
                try? Data("operator replacement".utf8).write(to: plist)
            case "executable":
                try? Data("newer executable".utf8).write(to: runtime.serviceBun, options: .atomic)
            default:
                withUnsafeCurrentTask { $0?.cancel() }
            }
        }) {
            try self.writeManagedLaunchAgent()
            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(marker)
            let install = Task {
                await GatewayLaunchAgentManager.runDaemonCommand(
                    ["install"], runtime: runtime, serviceRuntime: runtime, checkCurrent: {
                        guard current.withLock({ $0 }) else {
                            throw GatewayHostingError(message: "update selection changed")
                        }
                    })
            }
            #expect(await install.value != nil)
            let installedExecutable = try String(contentsOf: runtime.serviceBun, encoding: .utf8)
            #expect(installedExecutable ==
                (withdrawal == "executable" ? "newer executable" : "installed executable"))
            let serviceDirectoryContents = try FileManager.default.contentsOfDirectory(
                atPath: runtime.serviceBun.deletingLastPathComponent().path)
            #expect(serviceDirectoryContents == ["bun"])
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "--runtime-intent-only", "--json"],
            ])
        }
    }

    @Test(arguments: [false, true])
    func `failed service installation only rolls back its own executable`(replaced: Bool) async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let runtime = try self.makeServiceBunFixture(home: home)
        try await self.withLaunchAgentEnvironment(homeDirectory: home, commandHook: { args in
            if args.first == "status" {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(#"{"ok":false,"message":"install failed"}"#)
            } else if args.first == "install" {
                #expect((try? String(contentsOf: runtime.serviceBun, encoding: .utf8)) == "candidate executable")
                if replaced {
                    // Model a newer installation atomically replacing the stable executable.
                    try? Data("newer executable".utf8).write(to: runtime.serviceBun, options: .atomic)
                }
            }
        }) {
            let error = await GatewayLaunchAgentManager.runDaemonCommand(
                ["install"], runtime: runtime, serviceRuntime: runtime)
            #expect(error == "install failed")
            let installedExecutable = try String(contentsOf: runtime.serviceBun, encoding: .utf8)
            #expect(installedExecutable ==
                (replaced ? "newer executable" : "installed executable"))
            let serviceDirectoryContents = try FileManager.default.contentsOfDirectory(
                atPath: runtime.serviceBun.deletingLastPathComponent().path)
            #expect(serviceDirectoryContents == ["bun"])
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().map(\.first) ==
                ["status", "install"])
        }
    }

    @Test func `stale service replacement keeps the custody captured at detection`() async throws {
        try await self.withLaunchAgentEnvironment {
            try self.writeManagedLaunchAgent()
            let previous = try #require(GatewayLaunchAgentManager.installedServiceCLI())
            let runtime = BundledRuntime(root: URL(fileURLWithPath: "/fixture/runtime/current-build"))
            let replacement = try #require(StaleGatewayServiceReplacement.replacing(previous, with: runtime))
            // The operator reassigns the service while this build seeds its runtime.
            let plist = try #require(previous.serviceAuthority?.plist)
            try Data("operator-owned replacement".utf8).write(to: plist)
            let error = await #expect(throws: StaleGatewayServiceReplacement.Failure.self) {
                try await replacement.run()
            }
            #expect(error?.message == "The Gateway service changed before dispatch; retry.")
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test func `a launcher service names its selected release through the slot`() {
        let state = AppProfile.current.stateDirectoryURL()
        let launcher = state.appendingPathComponent("git-install/openclaw-launcher.mjs").path
        #expect(GatewayLaunchAgentManager.launcherSelectedPrefix(["/fixture/bun", "--no-install", launcher]) ==
            ["/fixture/bun", "--no-install", state.appendingPathComponent("git-install/openclaw/openclaw.mjs").path])
        let direct = ["/fixture/bun", "/fixture/runtime/build/lib/node_modules/openclaw/dist/index.js"]
        #expect(GatewayLaunchAgentManager.launcherSelectedPrefix(direct) == direct)
    }

    @Test(arguments: ["healthy", "operator-replacement", "install-failure"])
    func `terminal child failure permits captured service rollback without reviving failed recovery`(
        outcome: String) async throws
    {
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port, statusPayload: """
        {"ok":true,"service":{"runtimeIntent":{"status":"known","stored":false,"revision":"before-restore"}}}
        """, commandHook: { args in
            if args.first == "status", outcome == "install-failure" {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(#"{"ok":false,"message":"install failed"}"#)
            }
        }) {
            let manager = self.manager
            let appState = AppStateStore.shared
            let previousPause = appState.isPaused
            appState.isPaused = false
            defer { appState.isPaused = previousPause }
            manager.desiredActive = true
            let generation = manager.gatewayStartGeneration
            let authority = try GatewayLaunchAgentManager.gatewayServiceAuthority()
            manager.handleChildEvent(.failed("replacement child exhausted its restart budget"), port: port)
            #expect(!manager.desiredActive)
            let rearmed = try manager.prepareHostingRecoveryActivation(generation: generation, restoring: .service)
            #expect(manager.desiredActive)
            if outcome == "operator-replacement" {
                try FileManager.default.createDirectory(
                    at: authority.plist.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Data("operator-owned replacement".utf8).write(to: authority.plist)
            }
            let bun = "/fixture/runtime/previous-build/bin/bun"
            let entrypoint = "/fixture/runtime/previous-build/lib/node_modules/openclaw/dist/index.js"
            let cli = GatewayLaunchAgentManager.InstalledServiceCLI(
                prefix: [bun, entrypoint], sqliteLibrary: "/fixture/runtime/previous-build/lib/libsqlite3.dylib",
                environment: ["CHANNEL_FIXTURE": "synthetic"])
            let installer = BundledRuntime(root: URL(fileURLWithPath: "/fixture/runtime/current-build"))
            var checked = false
            let result = await manager.enableLaunchAgentIfNeeded(
                port: port,
                serviceForRestoration: .init(retained: cli, installer: installer),
                expectedServiceAuthority: authority,
                mutationCheck: { checked = true })
            let recoveryFailure = result.installed ? nil : "Child failed. Previous Gateway recovery: " +
                (result.error ?? "service unavailable")
            manager.finishHostingRecoveryActivation(
                rearmed, generation: generation, healthy: result.installed, failure: recoveryFailure)
            if let recoveryFailure {
                #expect(manager.status == .failed(recoveryFailure))
                #expect(manager.lastFailureReason == recoveryFailure)
            }
            #expect(result.installed == (outcome == "healthy"))
            #expect(manager.desiredActive == (outcome == "healthy"))
            #expect(checked)
            let commands = GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
            if outcome == "operator-replacement" {
                #expect(commands.count == 1)
                #expect(commands.allSatisfy { $0.contains("status") })
                #expect(try Data(contentsOf: authority.plist) == Data("operator-owned replacement".utf8))
                return
            }
            let install = try #require(commands.first { $0.contains("install") })
            #expect(commands.allSatisfy { Array($0.prefix(2)) == installer.cliCommand })
            let runtimeIndex = try #require(install.firstIndex(of: "--runtime"))
            let pathIndex = try #require(install.firstIndex(of: "--runtime-path"))
            #expect(install[runtimeIndex + 1] == "bun")
            #expect(install[pathIndex + 1] == bun)
            #expect(Array(install.suffix(5)) == [
                "--restore-service-cli",
                #"{"entrypoint":"/fixture/runtime/previous-build/lib/node_modules/openclaw/dist/index.js","executable":"/fixture/runtime/previous-build/bin/bun","sqliteLibrary":"/fixture/runtime/previous-build/lib/libsqlite3.dylib"}"#,
                "--expected-runtime-pin", #"{"definition":null,"revision":"before-restore"}"#, "--json",
            ])
        }
    }

    @Test(arguments: ["pause", "quit", "generation", "previous-child"])
    func `terminal child recovery cannot override a newer lifecycle or rearm a failed child rollback`(
        interruption: String) async throws
    {
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let manager = GatewayProcessManager()
            let appState = AppStateStore.shared
            let previousPause = appState.isPaused
            appState.isPaused = false
            defer { appState.isPaused = previousPause }
            manager.desiredActive = true
            let generation = manager.gatewayStartGeneration
            manager.handleChildEvent(.failed("terminal fixture failure"), port: port)
            switch interruption {
            case "pause": appState.isPaused = true
            case "quit": manager.isTerminating = true
            case "generation": manager.gatewayStartGeneration &+= 1
            default: break
            }
            #expect(throws: CancellationError.self) {
                try manager.prepareHostingRecoveryActivation(
                    generation: generation, restoring: interruption == "previous-child" ? .app : .service)
            }
            #expect(!manager.desiredActive)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test(arguments: ["request", "generation", "failed-child-rollback"])
    func `failed hosting recovery cleanup preserves later activation and child failure ownership`(
        newerOwner: String) async throws
    {
        let port = AppProfile.current.defaultGatewayPort
        try await self.withLaunchAgentEnvironment(port: port) {
            let manager = GatewayProcessManager()
            let appState = AppStateStore.shared
            let previousPause = appState.isPaused
            appState.isPaused = false
            defer { appState.isPaused = previousPause }
            manager.desiredActive = true
            let generation = manager.gatewayStartGeneration
            manager.handleChildEvent(.failed("replacement failed"), port: port)
            let rearmed = try manager.prepareHostingRecoveryActivation(generation: generation, restoring: .service)
            manager.hostingChangeInProgress = true
            if newerOwner == "request" {
                manager.setActive(true, source: .request)
            } else {
                manager.gatewayStartGeneration &+= 1
                if newerOwner == "failed-child-rollback" {
                    manager.handleChildEvent(.failed("rollback child failed"), port: port)
                }
            }
            let laterStatus = manager.status
            manager.finishHostingRecoveryActivation(
                rearmed, generation: generation, healthy: false, failure: "Superseded recovery failure")
            #expect(manager.status == laterStatus)
            #expect(manager.desiredActive == (newerOwner != "failed-child-rollback"))
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test func `operator repin before prior-build restoration dispatch is preserved, not overwritten`() async throws {
        try await self.withLaunchAgentEnvironment {
            let state = AppProfile.current.stateDirectoryURL()
            let refusal = GatewayLaunchAgentManager.runtimePinSelectionChanged
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload("""
            {"ok":true,"service":{"loaded":false,
            "runtimeIntent":{"status":"known","stored":false,"revision":"before-restore","definition":"failed-service"}}}
            """)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true) { args in
                if args.first == "status" {
                    GatewayLaunchAgentManager.setTestingDaemonStatusPayload("""
                    {"ok":false,"error":"\(refusal)"}
                    """)
                } else if args.first == "install" {
                    #expect(args.contains("--expected-runtime-pin"))
                    GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                        Self.pinnedStatus(executable: "/operator/bin/node"))
                }
            }
            let previous = BundledRuntime(root: URL(fileURLWithPath: "/fixture/runtime/previous-build"))
            let cli = GatewayLaunchAgentManager.InstalledServiceCLI(
                prefix: [previous.bun.path, previous.packageRoot.appendingPathComponent("dist/index.js").path],
                sqliteLibrary: previous.sqliteLibrary.path,
                environment: ["CHANNEL_FIXTURE": "synthetic"])
            let installer = BundledRuntime(root: URL(fileURLWithPath: "/fixture/runtime/current-build"))
            let manager = self.manager
            manager.desiredActive = true
            let authority = try GatewayLaunchAgentManager.gatewayServiceAuthority()
            var healthChecks = 0
            do {
                try await GatewayProcessManager.changeHosting(operations: .init(
                    prepare: {},
                    isAuthorized: { true },
                    replace: { admit in
                        try admit()
                        throw GatewayHostingError(message: "replacement child failed")
                    },
                    recover: {
                        let result = await manager.enableLaunchAgentIfNeeded(
                            port: 29871,
                            serviceForRestoration: .init(retained: cli, installer: installer),
                            expectedServiceAuthority: authority)
                        if let failure = result.error { throw GatewayHostingError(message: failure) }
                    },
                    verifyHealth: { healthChecks += 1 }))
                Issue.record("Expected the prior-build restoration custody refusal")
            } catch {
                #expect(error.localizedDescription.contains("Previous Gateway recovery: " + refusal))
            }
            #expect(healthChecks == 0)
            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(try await GatewayLaunchAgentManager
                .runtimePinRecord(stateDirectory: state, profile: .current) != nil)
            #expect(calls == [
                ["status", "--runtime-intent-only", "--json"],
                [
                    "install",
                    "--force",
                    "--port",
                    "29871",
                    "--runtime",
                    "bun",
                    "--runtime-path",
                    previous.bun.path,
                    "--restore-service-cli",
                    #"{"entrypoint":"/fixture/runtime/previous-build/lib/node_modules/openclaw/dist/index.js","executable":"/fixture/runtime/previous-build/bin/bun","sqliteLibrary":"/fixture/runtime/previous-build/lib/libsqlite3.dylib"}"#,
                    "--expected-runtime-pin",
                    #"{"definition":"failed-service","revision":"before-restore"}"#,
                ],
            ])
            #expect(GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
                .filter { $0.contains("install") }
                .allSatisfy { Array($0.prefix(2)) == installer.cliCommand })
        }
    }

    @Test func `hosting rollback rechecks custody inside the serialized install drain`() async throws {
        try await self.withLaunchAgentEnvironment {
            let manager = self.manager
            manager.desiredActive = true
            let cli = GatewayLaunchAgentManager.InstalledServiceCLI(
                prefix: ["/fixture/runtime/previous/bin/bun", "/fixture/openclaw.mjs"], sqliteLibrary: nil)
            let result = await manager.enableLaunchAgentIfNeeded(
                port: 29871,
                serviceForRestoration: .init(
                    retained: cli, installer: BundledRuntime(root: URL(fileURLWithPath: "/fixture/runtime/current"))),
                mutationCheck: { throw GatewayHostingError(message: "operator changed the runtime pin") })
            #expect(result.error == "operator changed the runtime pin")
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test func `quit joins a pending service pause before completing`() async throws {
        let uninstallStarted = AsyncTestGate()
        let finishUninstall = AsyncTestGate()
        let shutdownObserved = AsyncTestGate()
        defer { finishUninstall.open() }
        try await self.withLaunchAgentEnvironment(commandHook: { arguments in
            if arguments.first == "uninstall" {
                uninstallStarted.open()
                await finishUninstall.wait()
            }
        }) {
            let manager = self.manager
            try self.writeManagedLaunchAgent()
            defer { manager.retainedServiceCLI = nil }
            manager.desiredActive = true
            manager.stop()
            await uninstallStarted.wait()
            #expect(manager.gatewayOperationShutdownTimeout >= GatewayLaunchAgentManager.startupMigrationTolerance)
            var joinedPause = false
            var finished = false
            manager._testSetLaunchAgentDisableWaitHook {
                joinedPause = true
                shutdownObserved.open()
            }
            defer { manager._testSetLaunchAgentDisableWaitHook(nil) }
            let shutdown = Task {
                await manager.shutdownAppHostedGateway()
                finished = true
                shutdownObserved.open()
            }
            await shutdownObserved.wait()
            #expect(joinedPause)
            #expect(!finished)
            finishUninstall.open()
            await shutdown.value
            #expect(finished)
        }
    }

    @Test func `queues a changed launch agent request behind an in-flight request`() async throws {
        let firstPort = 19091
        let secondPort = 19092
        try await self.withLaunchAgentEnvironment(
            statusPayload: #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#,
            commandDelayNanoseconds: 100_000_000)
        {
            let manager = self.manager
            let first = Task { @MainActor in
                await manager.enableLaunchAgentIfNeeded(port: firstPort).error
            }
            await self.waitForCondition {
                !GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty
            }
            #expect(!GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)

            let second = Task { @MainActor in
                await manager.enableLaunchAgentIfNeeded(port: secondPort).error
            }
            #expect(await first.value == nil)
            #expect(await second.value == nil)

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            let installPorts = calls.compactMap { arguments -> String? in
                guard arguments.first == "install",
                      let portIndex = arguments.firstIndex(of: "--port"),
                      arguments.indices.contains(portIndex + 1)
                else {
                    return nil
                }
                return arguments[portIndex + 1]
            }
            #expect(installPorts == [String(firstPort), String(secondPort)])

            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            let newestPort = 19093
            let stalePort = 19094
            let current = Task { @MainActor in
                await manager.enableLaunchAgentIfNeeded(port: newestPort).error
            }
            await self.waitForCondition {
                !GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty
            }
            let stale = Task { @MainActor in
                await manager.enableLaunchAgentIfNeeded(port: stalePort).installed
            }
            await self.waitForCondition {
                manager._testPendingLaunchAgentPort() == stalePort
            }
            #expect(manager._testPendingLaunchAgentPort() == stalePort)
            let newest = Task { @MainActor in
                await manager.enableLaunchAgentIfNeeded(port: newestPort).error
            }
            #expect(await current.value == nil)
            #expect(await stale.value == false)
            #expect(await newest.value == nil)

            let finalInstallPorts = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .compactMap { arguments -> String? in
                    guard arguments.first == "install",
                          let portIndex = arguments.firstIndex(of: "--port"),
                          arguments.indices.contains(portIndex + 1)
                    else {
                        return nil
                    }
                    return arguments[portIndex + 1]
                }
            #expect(finalInstallPorts == [String(newestPort)])
        }
    }

    @Test func `coalesced drain returns each request installation result`() async throws {
        let firstPort = 19107
        let secondPort = 19108
        let installStarted = AsyncTestGate()
        let finishInstall = AsyncTestGate()
        let secondQueued = AsyncTestGate()
        defer { finishInstall.open() }
        try await self.withLaunchAgentEnvironment(
            statusPayloads: [
                #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#,
                self.loadedGatewayStatus(port: secondPort),
            ],
            commandHook: { arguments in
                if arguments.first == "install" {
                    installStarted.open()
                    await finishInstall.wait()
                }
            }, {
                let manager = self.manager
                let first = Task { @MainActor in
                    await manager.enableLaunchAgentIfNeeded(port: firstPort).installed
                }
                await installStarted.wait()
                withObservationTracking {
                    _ = manager._testPendingLaunchAgentPort()
                } onChange: {
                    secondQueued.open()
                }

                let second = Task { @MainActor in
                    await manager.enableLaunchAgentIfNeeded(port: secondPort).installed
                }
                await secondQueued.wait()
                #expect(manager._testPendingLaunchAgentPort() == secondPort)
                finishInstall.open()

                #expect(await first.value)
                #expect(await second.value == false)
                let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                #expect(calls.filter { $0.first == "install" }.count == 1)
            })
    }

    @Test func `stop discards queued enables and disables after the active request`() async throws {
        let firstPort = 19095
        let secondPort = 19096
        try await self.withLaunchAgentEnvironment(
            statusPayload: #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#,
            commandDelayNanoseconds: 100_000_000)
        {
            let manager = self.manager
            try self.writeManagedLaunchAgent(port: firstPort)
            defer { manager.retainedServiceCLI = nil }
            manager.desiredActive = true
            let first = Task { @MainActor in
                await manager.enableLaunchAgentIfNeeded(port: firstPort).error
            }
            await self.waitForCondition {
                !GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty
            }
            let second = Task { @MainActor in
                await manager.enableLaunchAgentIfNeeded(port: secondPort).error
            }
            await self.waitForCondition {
                manager._testPendingLaunchAgentPort() == secondPort
            }
            #expect(manager._testPendingLaunchAgentPort() == secondPort)

            manager.stop()
            _ = await (first.value, second.value)
            await manager.waitForStartupAttempt()

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            let installPorts = calls.compactMap { arguments -> String? in
                guard arguments.first == "install",
                      let portIndex = arguments.firstIndex(of: "--port"),
                      arguments.indices.contains(portIndex + 1)
                else {
                    return nil
                }
                return arguments[portIndex + 1]
            }
            #expect(installPorts == [String(firstPort)])
            #expect(calls.filter { $0.first == "uninstall" }.count == 1)
            #expect(manager._testPendingLaunchAgentPort() == nil)
            #expect(manager.status == .stopped)
        }
    }

    @Test func `restart waits for an in-progress disable`() async throws {
        let port = 19098
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: .current)
        try await self.withLaunchAgentEnvironment(
            homeDirectory: home,
            statusPayload: #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#,
            commandDelayNanoseconds: 100_000_000,
            commandHook: { arguments in
                if arguments.first == "uninstall" { try? FileManager.default.removeItem(at: plist) }
            }, {
                let manager = self.manager
                try self.writeManagedLaunchAgent(port: port)
                defer { manager.retainedServiceCLI = nil }
                manager.desiredActive = true
                manager.stop()
                await self.waitForCondition {
                    GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                        .contains(where: { $0.first == "uninstall" })
                }
                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .contains(where: { $0.first == "uninstall" }))

                manager._testBeginGatewayStartGeneration()
                _ = await manager.enableLaunchAgentIfNeeded(port: port).error

                let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                #expect(Array(calls.prefix(2)) == [
                    ["status", "--runtime-intent-only", "--json"],
                    ["status", "--runtime-intent-only", "--json"],
                ])
                #expect(calls.dropFirst(2).map(\.first) == ["uninstall", "status", "install"])
            })
    }

    @Test func `restart waits for disable before attaching`() async throws {
        let port = 19099
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: .current)
        let url = try #require(URL(string: "ws://example.invalid"))
        let finishDisable = AsyncTestGate()
        let events = AsyncStream<String>.makeStream()
        defer {
            finishDisable.open()
            events.continuation.finish()
        }
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            events.continuation.yield("attach")
            return self.gatewayTask(healthSucceedsAfter: 0)
        }
        let descriptor = self.gatewayDescriptor(pid: 4242)

        try await self.withLaunchAgentEnvironment(homeDirectory: home, commandHook: { arguments in
            guard arguments == ["uninstall"] else { return }
            events.continuation.yield("disable-started")
            await finishDisable.wait()
            try? FileManager.default.removeItem(at: plist)
            events.continuation.yield("disable-finished")
        }) {
            try self.writeManagedLaunchAgent(port: port)
            manager.desiredActive = true
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
            defer {
                manager.desiredActive = false
                manager.retainedServiceCLI = nil
                manager._testSetLaunchAgentDisableWaitHook(nil)
            }
            manager._testSetLaunchAgentDisableWaitHook {
                events.continuation.yield("disable-wait")
            }

            var iterator = events.stream.makeAsyncIterator()
            manager.stop()
            #expect(await iterator.next() == "disable-started")
            manager._testBeginGatewayStartGeneration()

            let attachment = Task { @MainActor in
                await manager._testAttachExistingGatewayAfterPendingDisable(port: port)
            }
            // Either the owner registers its wait or a broken restart admits a socket first.
            #expect(await iterator.next() == "disable-wait")
            #expect(session.snapshotMakeCount() == 0)
            finishDisable.open()
            let attached = await attachment.value
            manager._testSetLaunchAgentDisableWaitHook(nil)
            events.continuation.finish()
            var order: [String] = []
            while let event = await iterator.next() {
                order.append(event)
            }

            #expect(attached)
            #expect(order == ["disable-finished", "attach"])
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .filter { $0.first == "uninstall" }.count == 1)
            guard case .attachedExisting = manager.status else {
                Issue.record("expected attachedExisting status")
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
                await connection.shutdown()
                return
            }
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            await connection.shutdown()
        }
    }

    @Test func `remote mode still removes the local launch agent`() async throws {
        try await self.withLaunchAgentEnvironment(mode: "remote") {
            let manager = self.manager
            try self.writeManagedLaunchAgent()
            defer { manager.retainedServiceCLI = nil }
            manager.desiredActive = true
            manager.stop()
            await manager.waitForStartupAttempt()

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "uninstall" }.count == 1)
            #expect(manager.status == .stopped)
        }
    }

    @Test(arguments: ["inactive", "repair-owned", "repair-during-inspection"])
    func `persistence ensure defers to inactive or repair-owned activation`(_ scenario: String) async throws {
        let manager = self.manager
        let port = try self.availableGatewayPort()
        try await self.withLaunchAgentEnvironment(
            port: port,
            commandHook: { arguments in
                if scenario == "repair-during-inspection", arguments.first == "status" {
                    await MainActor.run { manager.hostingChangeInProgress = true }
                }
            }) {
                manager.desiredActive = scenario != "inactive"
                manager.hostingChangeInProgress = scenario == "repair-owned"
                defer { manager.hostingChangeInProgress = false }

                let installed = await manager.ensureLaunchAgentEnabledIfNeeded()

                let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                if scenario == "inactive" {
                    #expect(calls.isEmpty)
                } else {
                    #expect(!calls.contains { $0.first == "install" })
                }
                #expect(!installed)
            }
    }

    @Test(arguments: [
        (
            """
            {"service":{"loaded":null,"loadState":{"status":"unknown"},
            "runtime":{"status":"unknown"}}}
            """,
            false),
        (
            """
            {"service":{"loaded":true,"loadState":{"status":"loaded"},
            "runtime":{"status":"unknown","inspectionFailure":{
              "code":"service-runtime-inspection-failed","detail":"launchctl print failed"}}}}
            """,
            false),
        (#"{"ok":false,"error":"Gateway service inspection failed."}"#, false),
        (
            """
            {"service":{"loaded":false,"loadState":{"status":"not-loaded"},
            "runtime":{"status":"unknown","missingUnit":true}}}
            """,
            true),
    ])
    func `persistence ensure distinguishes unknown inspection from a missing service`(
        statusPayload: String,
        shouldInstall: Bool) async throws
    {
        let port = try self.availableGatewayPort()
        // Queue status alone so an erroneous install still receives the fixture's success response.
        try await self.withLaunchAgentEnvironment(port: port, statusPayloads: [statusPayload]) {
            try #require(GatewayEnvironment.gatewayPort() == port)
            let manager = self.manager
            manager.desiredActive = true

            let installed = await manager.ensureLaunchAgentEnabledIfNeeded()

            var expectedCalls = [["status", "--json", "--no-probe"]]
            if shouldInstall {
                expectedCalls.append(["install", "--force", "--port", String(port)])
            }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == expectedCalls)
            #expect(installed == shouldInstall)
        }
    }

    @Test(arguments: ["unresolved", "healthy", "responsive-error"])
    func `startup readiness preserves the most specific failure`(_ outcome: String) async throws {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://example.invalid"))
        let inspectedService = Mutex(false)
        let inspection = AsyncTestGate()
        let inspectionError = "launchctl inspection failed"
        let guidance = "openclaw gateway status --deep"
        let healthError = "fixture health rejected"
        let statusPayload = """
        {"ok":false,"error":"\(inspectionError)","hints":["\(guidance)"]}
        """

        try await self.withLaunchAgentEnvironment(
            port: port,
            statusPayload: statusPayload,
            commandHook: { arguments in
                if arguments.first == "status" {
                    inspectedService.withLock { $0 = true }
                    inspection.open()
                }
            }) {
                try #require(GatewayEnvironment.gatewayPort() == port)
                let session = GatewayTestWebSocketSession {
                    GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                        guard sendIndex > 0,
                              let id = GatewayWebSocketTestSupport.requestID(from: message)
                        else { return }
                        if outcome == "responsive-error",
                           GatewayWebSocketTestSupport.requestMethod(from: message) == "health"
                        {
                            task.emitReceiveSuccess(.data(Data("""
                            {"type":"res","id":"\(id)","ok":false,
                            "error":{"code":"INVALID_REQUEST","message":"\(healthError)"}}
                            """.utf8)))
                        } else {
                            task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                        }
                    })
                }
                let connection = GatewayConnection(
                    configProvider: {
                        // Keep the initial attach unavailable until startup inspects the service.
                        guard inspectedService.withLock({ $0 }), outcome != "unresolved" else {
                            throw URLError(.cannotConnectToHost)
                        }
                        return (url: url, token: nil, password: nil)
                    },
                    sessionBox: WebSocketSessionBox(session: session))
                let clock = ManualTestClock()
                let manager = GatewayProcessManager(readinessClock: clock)
                manager.setTestingConnection(connection)
                manager.setTestingSkipControlChannelRefresh(true)
                manager.desiredActive = true
                defer { manager.desiredActive = false }

                manager.startIfNeeded()
                // Initial attachment must expire before service inspection starts the separate startup budget.
                // Either the probe timeout or retry sleep can register first.
                await clock.waitForSleep()
                clock.advance(by: .seconds(2))
                await inspection.wait()
                if outcome == "unresolved" {
                    await clock.waitForSleep()
                    clock.advance(by: .seconds(GatewayLaunchAgentManager.reusedLaunchdColdStartTolerance))
                }
                await manager.waitForStartupAttempt()
                await connection.shutdown()

                let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                #expect(!calls.isEmpty)
                #expect(calls.allSatisfy { $0 == ["status", "--json", "--no-probe"] })
                if outcome == "healthy" {
                    guard case .running = manager.status else {
                        Issue.record("expected healthy startup after the deferred service inspection")
                        return
                    }
                    #expect(manager.lastFailureReason == nil)
                } else {
                    guard case let .failed(reason) = manager.status else {
                        Issue.record("expected terminal startup failure")
                        return
                    }
                    let expected = outcome == "unresolved" ? inspectionError : healthError
                    #expect(reason.contains(expected))
                    #expect(manager.lastFailureReason == reason)
                    #expect(reason.contains(guidance) == (outcome == "unresolved"))
                }
            }
    }

    @Test func `newer inactive lifecycle retains the pending disable`() async throws {
        try await self.withLaunchAgentEnvironment(commandDelayNanoseconds: 100_000_000) {
            let manager = self.manager
            try self.writeManagedLaunchAgent()
            defer { manager.retainedServiceCLI = nil }
            manager.desiredActive = true
            manager.stop()
            manager.stop()
            await self.waitForCondition(attempts: 200) {
                GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .contains(where: { $0.first == "uninstall" })
            }
            await manager.waitForStartupAttempt()

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "uninstall" }.count == 1)
            #expect(manager.status == .stopped)
        }
    }

    @Test func `keeps a reusable launch agent running`() async throws {
        let port = 19082
        try await self.withLaunchAgentEnvironment {
            let reusableAudits = [
                #"{"ok":true,"issues":[]}"#,
                #"{"ok":false,"issues":[{"code":"gateway-path-nonminimal","level":"recommended"}]}"#,
            ]
            for configAudit in reusableAudits {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                    self.loadedGatewayStatus(port: port, configAudit: configAudit))
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

                _ = await self.manager.enableLaunchAgentIfNeeded(port: port).error

                let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                #expect(calls.filter { $0.first == "status" }.count == 1)
                #expect(calls.allSatisfy { $0.first != "install" })
            }
        }
    }

    @Test func `repairs only a stable launch agent PID after readiness fails`() async throws {
        let port = 19085
        try await self.withLaunchAgentEnvironment(statusPayload: self.loadedGatewayStatus(port: port)) {
            let manager = self.manager
            _ = await manager.enableLaunchAgentIfNeeded(port: port).error
            var calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "install" }.isEmpty)

            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            await manager._testRecordLaunchAgentReadinessFailure(port: port, startingPID: 4242)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

            _ = await manager.enableLaunchAgentIfNeeded(port: port).error

            calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "status" }.count == 1)
            #expect(calls.filter { $0.first == "install" }.count == 1)
            #expect(!manager._testHasLaunchAgentFreshInstallEvidence())
        }
    }

    @Test func `gives a replacement launch agent PID a full readiness cycle`() async throws {
        let port = 19086
        try await self.withLaunchAgentEnvironment(
            statusPayload: self.loadedGatewayStatus(port: port, pid: 4243))
        {
            let manager = self.manager
            await manager._testRecordLaunchAgentReadinessFailure(port: port, startingPID: 4242)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

            _ = await manager.enableLaunchAgentIfNeeded(port: port).error

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "status" }.count == 1)
            #expect(calls.filter { $0.first == "install" }.isEmpty)
        }
    }

    @Test func `stop wins while a readiness failure audit is pending`() async throws {
        let port = 19089
        try await self.withLaunchAgentEnvironment(
            statusPayload: self.loadedGatewayStatus(port: port),
            commandDelayNanoseconds: 100_000_000)
        {
            let manager = self.manager
            manager.desiredActive = true
            let finish = Task { @MainActor in
                await manager._testFinishLaunchAgentReadinessFailure(
                    port: port,
                    startingPID: 4242)
            }
            await self.waitForCondition {
                GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .contains(where: { $0.first == "status" })
            }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .contains(where: { $0.first == "status" }))

            manager.stop()
            await finish.value
            try? await Task.sleep(nanoseconds: 150_000_000)

            #expect(manager.status == .stopped)
            #expect(!manager._testHasLaunchAgentReadinessFailure())
        }
    }

    @Test func `stale readiness audit cannot clear a restarted generation`() async throws {
        let port = 19090
        try await self.withLaunchAgentEnvironment(
            statusPayload: self.loadedGatewayStatus(port: port),
            commandDelayNanoseconds: 200_000_000)
        {
            let manager = self.manager
            manager.desiredActive = true
            let staleFinish = Task { @MainActor in
                await manager._testFinishLaunchAgentReadinessFailure(
                    port: port,
                    startingPID: 4242)
            }
            await self.waitForCondition {
                GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .contains(where: { $0.first == "status" })
            }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .contains(where: { $0.first == "status" }))

            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            manager.stop()
            manager._testBeginGatewayStartGeneration()
            await manager._testFinishLaunchAgentReadinessFailure(
                port: port,
                startingPID: 4242)
            #expect(manager._testHasLaunchAgentReadinessFailure())

            await staleFinish.value

            #expect(manager.status == .failed("Gateway did not start in time"))
            #expect(manager._testHasLaunchAgentReadinessFailure())
        }
    }

    @Test func `repairs a stable launch agent PID with a wedged listener`() async throws {
        let port = 19087
        try await self.withLaunchAgentEnvironment(statusPayload: self.loadedGatewayStatus(port: port)) {
            let manager = self.manager
            let listener = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(listener, forPort: port)
            await manager._testRecordLaunchAgentReadinessFailure(port: port, startingPID: 4242)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

            _ = await manager.enableLaunchAgentIfNeeded(port: port).error

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "status" }.count == 1)
            #expect(calls.filter { $0.first == "install" }.count == 1)
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `protects a foreign listener after launch agent readiness fails`() async throws {
        let port = 19088
        try await self.withLaunchAgentEnvironment(statusPayload: self.loadedGatewayStatus(port: port)) {
            let manager = self.manager
            await manager._testRecordLaunchAgentReadinessFailure(port: port, startingPID: 4242)
            let listener = self.gatewayDescriptor(
                pid: 4243,
                command: "foreign-listener",
                executablePath: "/tmp/foreign-listener")
            await PortGuardian.shared.setTestingDescriptor(listener, forPort: port)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

            _ = await manager.enableLaunchAgentIfNeeded(port: port).error

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "status" }.count == 1)
            #expect(calls.filter { $0.first == "install" }.isEmpty)
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `protects an unmanaged listener during persistence ensure`() async throws {
        let port = 19100
        try await self.withLaunchAgentEnvironment(
            statusPayload: #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#)
        {
            let listener = self.gatewayDescriptor(
                pid: 4243,
                command: "manual-gateway",
                executablePath: "/tmp/manual-gateway")
            await PortGuardian.shared.setTestingDescriptor(listener, forPort: port)

            _ = await self.manager.enableLaunchAgentIfNeeded(port: port).error

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "status" }.count == 1)
            #expect(calls.filter { $0.first == "install" }.isEmpty)
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `does not force install when launchd starts during ownership inspection`() async throws {
        let port = 19102
        let statuses = [
            #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#,
            self.loadedGatewayStatus(port: port),
        ]
        try await self.withLaunchAgentEnvironment(statusPayloads: statuses) {
            let listener = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(listener, forPort: port)

            _ = await self.manager.enableLaunchAgentIfNeeded(port: port).error

            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            #expect(calls.filter { $0.first == "status" }.count == 1)
            #expect(calls.filter { $0.first == "install" }.isEmpty)
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `repairs loaded launch agents that are not reusable`() async throws {
        let port = 19083
        try await self.withLaunchAgentEnvironment {
            let staleStatuses = [
                """
                {"ok":true,"service":{
                  "loaded":true,
                  "runtimeIntent":{"status":"known","stored":false,"revision":"absent"},
                  "runtime":{"status":"stopped"},
                  "command":{"programArguments":["openclaw","gateway","--port","\(port)"]},
                  "configAudit":{"ok":true,"issues":[]}
                }}
                """,
                """
                {"ok":true,"service":{
                  "loaded":true,
                  "runtimeIntent":{"status":"known","stored":false,"revision":"absent"},
                  "runtime":{"status":"running","pid":4242},
                  "command":{"programArguments":["openclaw","gateway","--port","19084"]},
                  "configAudit":{"ok":true,"issues":[]}
                }}
                """,
                """
                {"ok":true,"service":{
                  "loaded":true,
                  "runtimeIntent":{"status":"known","stored":false,"revision":"absent"},
                  "runtime":{"status":"running","pid":4242},
                  "command":{"programArguments":["openclaw","gateway","--port","\(port)"]},
                  "configAudit":{"ok":false,"issues":[{"code":"gateway-entrypoint-mismatch"}]}
                }}
                """,
            ]

            for status in staleStatuses {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(status)
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

                _ = await self.manager.enableLaunchAgentIfNeeded(port: port).error

                let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                #expect(calls.filter { $0.first == "status" }.count == 1)
                #expect(calls.filter { $0.first == "install" }.count == 1)
            }
        }
    }

    @Test func `readiness fixtures preserve other gateway owners`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        try await self.withLaunchAgentEnvironment {
            let port = GatewayEnvironment.gatewayPort()
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port))
            let shared = GatewayProcessManager.shared
            shared._testResetGatewayStartTask()
            shared.setTestingStatus(.stopped)
            defer {
                shared._testResetGatewayStartTask()
                shared.setTestingStatus(.stopped)
                shared.setTestingConnection(nil)
                shared.setTestingSkipControlChannelRefresh(false)
            }

            let first = self.makeGatewayReadinessFixture(url: url) {
                self.gatewayTask(healthSucceedsAfter: 0)
            }
            first.manager.desiredActive = true
            first.manager.setTestingStatus(.starting)
            #expect(shared.status == .stopped)

            // Another test can construct its fixture before the first readiness probe runs.
            let second = self.makeGatewayReadinessFixture(url: url) {
                self.gatewayTask(healthSucceedsAfter: 0)
            }
            second.manager.setTestingStatus(.stopped)
            await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: 4242), forPort: port)

            #expect(await first.manager.waitForGatewayReady(timeout: 0.5))
            #expect(first.session.snapshotMakeCount() == 1)
            #expect(second.session.snapshotMakeCount() == 0)
            #expect(first.manager.status == .running(details: "pid 4242"))
            #expect(second.manager.status == .stopped)
            #expect(shared.status == .stopped)
            let expectedDaemonCalls = AppProfile.current.isActive ? [["status", "--json", "--no-probe"]] : []
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == expectedDaemonCalls)

            await first.connection.shutdown()
            await second.connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `routine readiness preserves an attached gateway and control channel`() async throws {
        try await self.withLaunchAgentEnvironment {
            let url = try #require(URL(string: "ws://127.0.0.1:9"))
            let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
                self.gatewayTask(healthSucceedsAfter: 0)
            }
            manager.desiredActive = true
            manager.lastFailureReason = "health failed"
            manager.setTestingStatus(.attachedExisting(details: "pid 4343"))
            manager._testClearControlChannelRefreshForces()
            manager._testClearLaunchAgentInstallEvidence()
            manager._testSetLastObservedGatewayPID(4343)
            let readinessPort = GatewayEnvironment.gatewayPort()
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                self.loadedGatewayStatus(port: readinessPort, pid: 4343))
            manager._testSetLaunchAgentReadinessFailure(port: readinessPort, pid: 4242)
            let descriptor = self.gatewayDescriptor(pid: 4343)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: readinessPort)
            defer {
                manager.desiredActive = false
                manager.lastFailureReason = nil
                manager._testClearControlChannelRefreshForces()
                manager._testClearLaunchAgentInstallEvidence()
                manager._testSetLastObservedGatewayPID(nil)
                manager._testClearLaunchAgentReadinessFailure()
            }

            let ready = await manager.waitForGatewayReady(timeout: 0.5)
            #expect(ready)
            #expect(manager.lastFailureReason == nil)
            #expect(!manager._testHasLaunchAgentReadinessFailure())
            #expect(manager.status == .attachedExisting(details: "pid 4343"))
            #expect(manager._testControlChannelRefreshForces().last == false)
            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: readinessPort)
        }
    }

    @Test func `startup install forces the recovered control channel refresh`() async throws {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }

        try await self.withLaunchAgentEnvironment(
            port: port,
            statusPayload: #"{"ok":true,"service":{"loaded":false,"runtimeIntent":{"status":"known","stored":false,"revision":"absent"}}}"#)
        {
            #expect(GatewayEnvironment.gatewayPort() == port)
            manager.desiredActive = true
            manager.setTestingStatus(.attachedExisting(details: "old pid"))
            manager._testClearControlChannelRefreshForces()
            manager._testClearLaunchAgentReadinessFailure()
            defer {
                manager.desiredActive = false
                manager._testClearControlChannelRefreshForces()
                manager._testClearLaunchAgentReadinessFailure()
            }

            #expect(await manager.enableLaunchAgentIfNeeded(port: port).installed)
            let descriptor = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)

            #expect(await manager.waitForGatewayReady(timeout: 0.5))
            #expect(manager._testControlChannelRefreshForces().last == true)
            #expect(manager.status == .running(details: "pid 4242"))

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test(arguments: ["ready", "failed", "cancelled"])
    func `readiness wait survives supervised startup retries`(outcome: String) async throws {
        try await self.withLaunchAgentEnvironment {
            let retryClock = ManualTestClock()
            let waiterClock = ManualTestClock()
            let exits = (0..<3).map { _ in AsyncTestGate() }
            let started = (0..<3).map { _ in AsyncTestGate() }
            let restarting = (0..<2).map { _ in AsyncTestGate() }
            var launchCount = 0
            let supervisor = GatewayChildSupervisor(clock: retryClock) { _ in
                let index = launchCount
                launchCount += 1
                return .init(
                    waitUntilStarted: {
                        started[index].open()
                        return Int32(4200 + index)
                    },
                    wait: {
                        await exits[index].wait()
                        return .launch("fixture startup failed")
                    },
                    terminate: { exits[index].open() })
            }
            let url = try #require(URL(string: "ws://example.invalid"))
            let (session, connection, manager) = self.makeGatewayReadinessFixture(
                url: url, clock: waiterClock, childSupervisor: supervisor)
            {
                GatewayTestWebSocketTask()
            }
            var readiness: Task<Bool, Never>?
            let cleanup = {
                readiness?.cancel()
                manager.desiredActive = false
                await supervisor.stop()
                await manager.waitForStartupAttempt()
                _ = await readiness?.value
                await connection.shutdown()
            }
            do {
                manager.desiredActive = true
                manager.setTestingStatus(.starting)
                let generation = manager.gatewayStartGeneration
                var restartCount = 0
                let configuration = self.childConfiguration(port: GatewayEnvironment.gatewayPort())
                _ = try await supervisor.start(configuration: configuration) { event in
                    if case .restarting = event {
                        manager.handleChildEvent(event, port: GatewayEnvironment.gatewayPort())
                        restarting[restartCount].open()
                        restartCount += 1
                    }
                }
                manager.beginGatewayStartTask(generation: generation) { await exits[0].wait() }
                let waiting = AsyncTestGate()
                var settled = false
                let run = Task {
                    waiting.open()
                    let ready = await manager.waitForGatewayReady(timeout: 0.01)
                    settled = true
                    return ready
                }
                readiness = run
                await waiting.wait()
                await waiterClock.waitForSleep(until: waiterClock.now.advanced(by: .milliseconds(100)))
                for attempt in 0..<2 {
                    exits[attempt].open()
                    await restarting[attempt].wait()
                    await manager.waitForStartupAttempt()
                    let registration = waiterClock.sleepRegistrations
                    waiterClock.advance(by: .milliseconds(100))
                    await waiterClock.waitForSleep(
                        until: waiterClock.now.advanced(by: .milliseconds(100)), after: registration)
                    #expect(!settled)
                    retryClock.advance(by: .seconds(1 << attempt))
                    await started[attempt + 1].wait()
                }
                switch outcome {
                case "ready": manager.setTestingStatus(.running(details: "fixture healthy"))
                case "failed": manager.handleChildEvent(.failed("fixture terminal failure"), port: 0)
                default: run.cancel()
                }
                waiterClock.advance(by: .milliseconds(100))
                let ready = await run.value
                #expect(ready == (outcome == "ready"))
                #expect(session.snapshotMakeCount() == 0)
            } catch {
                await cleanup()
                throw error
            }
            await cleanup()
        }
    }

    @Test func `readiness refreshes when the endpoint pid changes during the probe`() async throws {
        try await self.withLaunchAgentEnvironment {
            let port = GatewayEnvironment.gatewayPort()
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4343))
            let url = try #require(URL(string: "ws://example.invalid"))
            let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
                GatewayTestWebSocketTask(
                    sendHook: { task, message, sendIndex in
                        guard sendIndex > 0 else { return }
                        guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                        let replacement = PortGuardian.Descriptor(
                            pid: 4343,
                            command: "openclaw-gateway",
                            executablePath: "/tmp/openclaw-gateway")
                        await PortGuardian.shared.setTestingDescriptor(replacement, forPort: port)
                        task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                    })
            }
            manager.desiredActive = true
            manager.setTestingStatus(.attachedExisting(details: "pid 4242"))
            manager._testClearControlChannelRefreshForces()
            manager._testClearLaunchAgentReadinessFailure()
            manager._testClearLaunchAgentInstallEvidence()
            manager._testSetLastObservedGatewayPID(4242)
            defer {
                manager.desiredActive = false
                manager._testClearControlChannelRefreshForces()
                manager._testClearLaunchAgentReadinessFailure()
                manager._testClearLaunchAgentInstallEvidence()
                manager._testSetLastObservedGatewayPID(nil)
            }

            let stateDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("openclaw-gateway-pid-refresh-\(UUID().uuidString)", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: stateDir) }
            let ready = await DeviceIdentityStore.withStateDirectory(stateDir) {
                await manager.waitForGatewayReady(timeout: 0.5)
            }
            #expect(ready)
            #expect(manager._testControlChannelRefreshForces().last == true)
            #expect(manager.status == .running(details: "pid 4343"))

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `readiness retains the endpoint pid from before a launchd candidate`() async throws {
        try await self.withLaunchAgentEnvironment {
            let port = GatewayEnvironment.gatewayPort()
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port, pid: 4242))
            let url = try #require(URL(string: "ws://127.0.0.1:9"))
            let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
                self.gatewayTask(healthSucceedsAfter: 0)
            }
            let descriptor = self.gatewayDescriptor(pid: 4242)

            manager.desiredActive = true
            manager.setTestingStatus(.running(details: "pid 4141"))
            manager._testClearControlChannelRefreshForces()
            manager._testClearLaunchAgentReadinessFailure()
            manager._testClearLaunchAgentInstallEvidence()
            manager._testSetLastObservedGatewayPID(4141)
            manager._testSetLaunchAgentReadinessCandidate(port: port, pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
            defer {
                manager.desiredActive = false
                manager._testClearControlChannelRefreshForces()
                manager._testClearLaunchAgentReadinessFailure()
                manager._testClearLaunchAgentInstallEvidence()
                manager._testSetLastObservedGatewayPID(nil)
            }

            #expect(await manager.waitForGatewayReady(timeout: 0.5))
            #expect(manager._testControlChannelRefreshForces().last == true)
            #expect(manager.status == .running(details: "pid 4242"))

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test(arguments: [true, false])
    func `first run waits for persisted identity maintenance within its readiness budget`(
        maintenanceFinishes: Bool) async throws
    {
        let stateDir = temporaryDirectoryForTests()
            .appendingPathComponent("openclaw-identity-maintenance-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: stateDir) }
        let databaseURL = stateDir.appendingPathComponent("state/openclaw.sqlite")
        let credentialsURL = OpenClawClientCredentialStore.databaseURL(rootURL: stateDir)
        let ownerURL = try OpenClawNativeStateAdmission.processOwnerURL(databaseURL: databaseURL, uid: getuid())
        try FileManager.default.createDirectory(
            at: ownerURL.deletingLastPathComponent(),
            withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: [
            "pid": getpid(), "createdAt": "2026-10-16T00:00:00.000Z",
            "configPath": stateDir.appendingPathComponent("openclaw.json").path,
            "role": "sqlite-maintenance", "stateOwnerKind": "schema",
        ]).write(to: ownerURL)

        try await self.withLaunchAgentEnvironment {
            let port = GatewayEnvironment.gatewayPort()
            let url = try #require(URL(string: "ws://example.invalid"))
            let session = GatewayTestWebSocketSession { self.gatewayTask(healthSucceedsAfter: 1) }
            let probes = Mutex(0)
            let clock = ManualTestClock()
            let deadline = clock.now.advanced(by: .seconds(1))
            // The budget admits probes at 0, 300, 600, and 900 milliseconds.
            let probeGates = (0..<4).map { _ in AsyncTestGate() }
            let connection = GatewayConnection(
                endpointProvider: {
                    let probe = probes.withLock { $0 += 1
                        return $0
                    }
                    await probeGates[probe - 1].wait()
                    if probe == 2 {
                        // The first real handshake could not read or create an identity.
                        #expect(session.latestTask()?.snapshotSendCount() == 0)
                        #expect(!FileManager.default.fileExists(atPath: databaseURL.path))
                        #expect(!FileManager.default.fileExists(atPath: credentialsURL.path))
                        if maintenanceFinishes { try FileManager.default.removeItem(at: ownerURL) }
                    }
                    return .init(config: (url: url, token: nil, password: nil), routeAuthority: nil)
                },
                supportsSharedEndpointRecovery: false,
                activationBindingKeyProvider: { nil },
                sessionBox: WebSocketSessionBox(session: session))
            let manager = GatewayProcessManager(readinessClock: clock)
            manager.setTestingConnection(connection)
            manager.setTestingSkipControlChannelRefresh(true)
            manager.desiredActive = true
            manager.setTestingStatus(.starting)
            manager._testSetLaunchAgentReadinessCandidate(port: port, pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: 4242), forPort: port)
            defer { manager.desiredActive = false }

            let readiness = Task {
                await DeviceIdentityStore.withStateDirectory(stateDir) {
                    await manager.waitForGatewayReady(timeout: 1)
                }
            }
            let clockDriver = Task {
                for gate in probeGates {
                    await clock.waitForSleep(until: deadline)
                    guard !Task.isCancelled else { return }
                    let probeRegistration = clock.sleepRegistrations
                    gate.open()
                    let retryAt = min(clock.now.advanced(by: .milliseconds(300)), deadline)
                    // The final retry shares the probe deadline, but owns a later timer.
                    await clock.waitForSleep(until: retryAt, after: probeRegistration)
                    guard !Task.isCancelled else { return }
                    clock.advance(by: clock.now.duration(to: retryAt))
                }
            }
            let ready = await readiness.value
            clockDriver.cancel()
            probeGates.forEach { $0.open() }
            await clockDriver.value
            #expect(probes.withLock { $0 } >= 2)
            #expect(ready == maintenanceFinishes)
            #expect(!manager._testHasLaunchAgentReadinessFailure())
            #expect(!FileManager.default.fileExists(atPath: databaseURL.path))
            #expect(FileManager.default.fileExists(atPath: credentialsURL.path) == maintenanceFinishes)
            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `responsive health rejection does not arm launchd repair`() async throws {
        let port = 19105
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                sendHook: { task, message, sendIndex in
                    guard sendIndex > 0 else { return }
                    guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                    let response = Data(
                        """
                        {"type":"res","id":"\(id)","ok":false,
                         "error":{"code":"INVALID_REQUEST","message":"health rejected"}}
                        """.utf8)
                    task.emitReceiveSuccess(.data(response))
                })
        }

        try await self.withLaunchAgentEnvironment(statusPayload: self.loadedGatewayStatus(port: port)) {
            manager.desiredActive = true
            manager.setTestingStatus(.attachedExisting(details: "pid 4242"))
            manager._testClearLaunchAgentReadinessFailure()
            manager._testSetLaunchAgentReadinessCandidate(port: port, pid: 4242)
            defer {
                manager.desiredActive = false
                manager.lastFailureReason = nil
                manager._testClearLaunchAgentReadinessFailure()
            }

            let descriptor = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)

            #expect(await manager.waitForGatewayReady(timeout: 0.5) == false)
            #expect(!manager._testHasLaunchAgentReadinessFailure())
            guard case let .failed(reason) = manager.status else {
                Issue.record("expected responsive health failure")
                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
                return
            }
            #expect(reason.contains("health rejected"))

            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            _ = await manager.enableLaunchAgentIfNeeded(port: port).error
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .filter { $0.first == "install" }.isEmpty)

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test(arguments: [
        (Duration.zero, Duration.milliseconds(300), true, false),
        (.milliseconds(600), .milliseconds(300), true, false),
        (.milliseconds(900), .milliseconds(100), false, false),
        (.zero, .milliseconds(300), true, true),
        (.milliseconds(600), .milliseconds(300), true, true),
        (.milliseconds(900), .milliseconds(100), false, true),
    ])
    func `transient health startup response retries within its budget`(
        responseDelay: Duration,
        retryDelay: Duration,
        becomesReady: Bool,
        coreReadyInPayload: Bool) async throws
    {
        let stateDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-gateway-ready-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: stateDir) }
        try await self.withLaunchAgentEnvironment {
            try await DeviceIdentityStore.withStateDirectory(stateDir) {
                let port = GatewayEnvironment.gatewayPort()
                // Named profiles require the healthy listener to match their managed service.
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port))
                let url = try #require(URL(string: "ws://example.invalid"))
                let clock = ManualTestClock()
                let startedAt = clock.now
                let firstHealthRequest = AsyncTestGate()
                let responseGate = AsyncTestGate()
                defer { responseGate.open() }
                let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url, clock: clock) {
                    self.gatewayTask(
                        healthSucceedsAfter: coreReadyInPayload ? 0 : 1,
                        healthPayloads: coreReadyInPayload ? [#"{"coreReady":false}"#, #"{"coreReady":true}"#] : [],
                        healthResponseGates: [responseGate],
                        firstHealthRequest: firstHealthRequest)
                }
                let descriptor = self.gatewayDescriptor(pid: 4242)

                manager.desiredActive = true
                manager.setTestingStatus(.starting)
                manager._testClearLaunchAgentReadinessFailure()
                manager._testSetLaunchAgentReadinessCandidate(port: port, pid: 4242)
                await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
                defer {
                    manager.desiredActive = false
                    manager.lastFailureReason = nil
                    manager._testClearLaunchAgentReadinessFailure()
                    manager._testSetLastObservedGatewayPID(nil)
                }

                _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
                let readiness = Task { await manager.waitForGatewayReady(timeout: 1) }
                await clock.waitForSleep(until: startedAt.advanced(by: .seconds(1)))
                await firstHealthRequest.wait()
                clock.advance(by: responseDelay)
                let probeRegistration = clock.sleepRegistrations
                responseGate.open()
                // A clipped retry shares the old probe's deadline, but must own a new timer.
                await clock.waitForSleep(until: clock.now.advanced(by: retryDelay), after: probeRegistration)
                #expect(session.latestTask()?.snapshotSendCount() == 3)
                #expect(manager.status == .starting)
                #expect(!manager._testHasLaunchAgentReadinessFailure())
                clock.advance(by: retryDelay)

                #expect(await readiness.value == becomesReady)
                #expect(session.snapshotMakeCount() == 1)
                #expect(session.latestTask()?.snapshotSendCount() == (becomesReady ? 4 : 3))
                #expect(manager.status == (becomesReady ? .running(details: "pid 4242") : .starting))
                #expect(!manager._testHasLaunchAgentReadinessFailure())
                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .allSatisfy { $0.first != "install" })

                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            }
        }
    }

    @Test(arguments: [
        ("UNAVAILABLE", "startup-sidecars", true, true),
        ("UNAVAILABLE", "startup-sidecars", false, false),
        ("UNAUTHORIZED", "auth-token-mismatch", true, false),
        ("UNAVAILABLE", "other", true, false),
    ])
    func `startup handshake retries without repairing while auth rejections remain terminal`(
        code: String,
        reason: String,
        retryable: Bool,
        schedulesRetry: Bool) async throws
    {
        let stateDir = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: stateDir) }
        try await self.withLaunchAgentEnvironment {
            try await DeviceIdentityStore.withStateDirectory(stateDir) {
                let port = GatewayEnvironment.gatewayPort()
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(self.loadedGatewayStatus(port: port))
                let url = try #require(URL(string: "ws://example.invalid"))
                let clock = ManualTestClock()
                let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url, clock: clock) {
                    GatewayTestWebSocketTask(receiveHook: { task, index in
                        if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                        let id = task.snapshotConnectRequestID() ?? "connect"
                        return .data(Data("""
                        {"type":"res","id":"\(id)","ok":false,"error":{
                          "code":"\(code)","message":"fixture connect rejected","retryable":\(retryable),
                          "details":{"reason":"\(reason)"}}}
                        """.utf8))
                    })
                }
                manager.desiredActive = true
                manager.setTestingStatus(.starting)
                manager._testSetLaunchAgentReadinessCandidate(port: port, pid: 4242)
                await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: 4242), forPort: port)
                defer {
                    manager.desiredActive = false
                    manager._testClearLaunchAgentReadinessFailure()
                    manager._testSetLastObservedGatewayPID(nil)
                }
                let retryAt = clock.now.advanced(by: .milliseconds(300))
                let observed = AsyncTestGate()
                var retryScheduled = false
                let retryObserver = Task {
                    await clock.waitForSleep(until: retryAt)
                    guard !Task.isCancelled else { return }
                    retryScheduled = true
                    observed.open()
                }
                let readiness = Task {
                    let ready = await manager.waitForGatewayReady(timeout: 1)
                    observed.open()
                    return ready
                }
                await observed.wait()
                #expect(retryScheduled == schedulesRetry)
                if schedulesRetry {
                    #expect(manager.status == .starting)
                } else if case .failed = manager.status {
                    // Authentication and unrelated refusals terminate the first probe.
                } else {
                    Issue.record("expected a terminal handshake rejection")
                }
                // End this lifecycle before a second connection can enter the transport's backoff.
                manager.desiredActive = false
                retryObserver.cancel()
                clock.advance(by: .milliseconds(300))
                #expect(await readiness.value == false)
                await retryObserver.value
                #expect(session.snapshotMakeCount() == 1)
                #expect(!manager._testHasLaunchAgentReadinessFailure())
                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .allSatisfy { $0.first != "install" })

                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            }
        }
    }

    @Test func `readiness waiter rechecks after current owner fails past its timeout`() async throws {
        let port = 19114
        let waiterTimeout: TimeInterval = 6
        let url = try #require(URL(string: "ws://example.invalid"))
        let ownerReachedFailure = AsyncTestGate()
        let finishOwner = AsyncTestGate()
        let waiterStarted = AsyncTestGate()
        let readinessFinished = Mutex(false)
        let healthMaySucceed = Mutex(false)
        let recoveryHealthRequests = Mutex(0)
        defer { finishOwner.open() }
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex > 0,
                      let id = GatewayWebSocketTestSupport.requestID(from: message)
                else { return }
                if GatewayWebSocketTestSupport.requestMethod(from: message) == "health" {
                    guard healthMaySucceed.withLock({ $0 }) else { return }
                    recoveryHealthRequests.withLock { $0 += 1 }
                }
                task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
            })
        }

        try await self.withLaunchAgentEnvironment(
            port: port,
            statusPayload: self.loadedGatewayStatus(port: port),
            commandHook: { arguments in
                guard arguments.first == "status" else { return }
                ownerReachedFailure.open()
                await finishOwner.wait()
            }) {
                manager.lastFailureReason = nil
                manager._testClearLaunchAgentReadinessFailure()
                let descriptor = self.gatewayDescriptor(pid: 4242)
                await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
                defer {
                    manager.desiredActive = false
                    manager.lastFailureReason = nil
                    manager._testClearLaunchAgentReadinessFailure()
                }

                _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
                manager._testStartLaunchdGatewayReadiness(
                    port: port,
                    pid: 4242,
                    firstInstallReadinessBudget: 0.5)
                let readiness = Task { @MainActor in
                    waiterStarted.open()
                    let ready = await manager.waitForGatewayReady(timeout: waiterTimeout)
                    readinessFinished.withLock { $0 = true }
                    return ready
                }

                await waiterStarted.wait()
                await ownerReachedFailure.wait()
                // Keep the owner pending beyond the waiter's audit budget.
                // Recovery then gets its own budget, independent of this wait.
                do {
                    try await Task.sleep(for: .seconds(waiterTimeout))
                } catch {
                    readiness.cancel()
                    finishOwner.open()
                    await manager.waitForStartupAttempt()
                    _ = await readiness.value
                    await connection.shutdown()
                    await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
                    throw error
                }
                #expect(!readinessFinished.withLock { $0 })
                #expect(manager.status == .starting)
                #expect(manager.lastFailureReason == nil)
                #expect(!manager._testHasLaunchAgentReadinessFailure())
                healthMaySucceed.withLock { $0 = true }
                finishOwner.open()

                #expect(await readiness.value)
                #expect(manager.status == .running(details: "pid 4242"))
                #expect(recoveryHealthRequests.withLock { $0 } == 1)
                #expect(manager.lastFailureReason == nil)
                #expect(!manager._testHasLaunchAgentReadinessFailure())

                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            }
    }

    @Test func `cancelling an owner readiness waiter preserves startup state`() async throws {
        let port = 19115
        let url = try #require(URL(string: "ws://example.invalid"))
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            self.gatewayTask(healthSucceedsAfter: nil)
        }

        try await self.withLaunchAgentEnvironment(
            port: port,
            statusPayload: self.loadedGatewayStatus(port: port))
        {
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
            let descriptor = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)

            manager._testStartLaunchdGatewayReadiness(
                port: port,
                pid: 4242,
                firstInstallReadinessBudget: 1)
            let readiness = Task { @MainActor in
                await manager.waitForGatewayReady(timeout: 0.01)
            }
            await self.waitForCondition { session.snapshotMakeCount() > 0 }
            #expect(session.snapshotMakeCount() > 0)

            let cancelledAt = Date()
            readiness.cancel()
            #expect(await readiness.value == false)
            #expect(Date().timeIntervalSince(cancelledAt) < 0.5)
            #expect(manager.status == .starting)
            #expect(manager.lastFailureReason == nil)
            #expect(!manager._testHasLaunchAgentReadinessFailure())

            manager.stop()
            await manager.waitForStartupAttempt()
            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test(arguments: [Int32(4242), nil])
    func `new launchd gateway fails after bounded readiness grace`(startingPID: Int32?) async throws {
        let port = 19117
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask()
        }

        try await self.withLaunchAgentEnvironment(
            port: port,
            statusPayload: self.loadedGatewayStatus(port: port))
        {
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
            manager._testClearLaunchAgentInstallEvidence()
            let descriptor = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
            defer {
                manager.lastFailureReason = nil
                manager._testClearLaunchAgentReadinessFailure()
                manager._testClearLaunchAgentInstallEvidence()
            }

            manager._testStartLaunchdGatewayReadiness(
                port: port,
                pid: startingPID,
                firstInstallReadinessBudget: 0.1)
            await manager.waitForStartupAttempt()
            guard case .failed("Gateway did not start in time") = manager.status else {
                Issue.record("fresh launchd readiness did not fail within its bounded grace")
                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
                return
            }

            #expect(manager.lastFailureReason == "launchd start timeout")
            #expect(manager._testHasLaunchAgentReadinessFailure())

            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            _ = await manager.enableLaunchAgentIfNeeded(port: port).error
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .filter { $0.first == "install" }.count == 1)

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `reused launchd gateway outlasting the first-run budget is not repaired`() async throws {
        let port = 19123
        let url = try #require(URL(string: "ws://example.invalid"))
        let clock = ManualTestClock()
        let startedAt = clock.now
        // Every health probe hangs until the gate opens, as a reboot cold start slower than a first run.
        let healthResponse = AsyncTestGate()
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url, clock: clock) {
            self.gatewayTask(
                healthSucceedsAfter: 0,
                healthResponseGates: Array(repeating: healthResponse, count: 200))
        }

        try await self.withLaunchAgentEnvironment(
            port: port,
            statusPayload: self.loadedGatewayStatus(port: port))
        {
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
            manager._testClearLaunchAgentInstallEvidence()
            let descriptor = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
            defer {
                manager.lastFailureReason = nil
                manager._testClearLaunchAgentReadinessFailure()
                manager._testClearLaunchAgentInstallEvidence()
            }

            _ = try await connection.request(method: "status", params: nil, retryTransportFailures: false)
            manager._testStartLaunchdGatewayReadiness(
                port: port,
                pid: 4242,
                firstInstallReadinessBudget: 0.2,
                reusedLaunchdReadinessBudget: 5,
                hasFreshInstallEvidence: false)
            await clock.waitForSleep(until: startedAt.advanced(by: .milliseconds(1500)))
            clock.advance(by: .milliseconds(300))
            healthResponse.open()
            await manager.waitForStartupAttempt()

            #expect(manager.status == .running(details: "pid 4242"))
            #expect(manager.lastFailureReason == nil)
            #expect(!manager._testHasLaunchAgentReadinessFailure())

            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            _ = await manager.enableLaunchAgentIfNeeded(port: port).error
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .filter { $0.first == "install" }.isEmpty)

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `stopped launchd startup surfaces recent ownership refusal without extra polling`() async throws {
        let port = 19117
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask()
        }
        let payload = """
        {"service":{"loaded":true,"runtime":{"status":"stopped"}},
        "lastError":"Gateway ownership could not be verified. If the recorded holder has stopped, run `openclaw gateway recover-lock` to inspect it."}
        """
        try await self.withLaunchAgentEnvironment(port: port, statusPayload: payload) {
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
            manager._testClearLaunchAgentInstallEvidence()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            defer {
                manager.lastFailureReason = nil
                manager._testClearLaunchAgentReadinessFailure()
                manager._testClearLaunchAgentInstallEvidence()
            }
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            manager._testStartLaunchdGatewayReadiness(
                port: port, pid: nil, firstInstallReadinessBudget: 0.1)
            await manager.waitForStartupAttempt()

            guard case let .failed(reason) = manager.status else {
                Issue.record("stopped Gateway did not expose its startup failure")
                await connection.shutdown()
                return
            }
            #expect(reason.contains("may be from an earlier run"))
            #expect(reason.contains("openclaw gateway recover-lock"))
            #expect(manager.lastFailureReason == reason)
            #expect(!manager._testHasLaunchAgentReadinessFailure())
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "--json", "--no-probe"],
            ])
            await connection.shutdown()
        }
    }

    @Test func `reused launchd gateway still repairs after its bounded budget`() async throws {
        let port = 19120
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask()
        }

        try await self.withLaunchAgentEnvironment(
            port: port,
            statusPayload: self.loadedGatewayStatus(port: port))
        {
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
            manager._testClearLaunchAgentInstallEvidence()
            let descriptor = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
            defer {
                manager.lastFailureReason = nil
                manager._testClearLaunchAgentReadinessFailure()
                manager._testClearLaunchAgentInstallEvidence()
            }

            manager._testStartLaunchdGatewayReadiness(
                port: port,
                pid: 4242,
                firstInstallReadinessBudget: 0.1,
                hasFreshInstallEvidence: false)
            await manager.waitForStartupAttempt()

            #expect(manager.status == .failed("Gateway did not start in time"))
            #expect(manager.lastFailureReason == "launchd start timeout")
            #expect(manager._testHasLaunchAgentReadinessFailure())

            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            _ = await manager.enableLaunchAgentIfNeeded(port: port).error
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .filter { $0.first == "install" }.count == 1)

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `cancelled readiness probe preserves lifecycle state`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                receiveHook: { _, receiveIndex in
                    if receiveIndex == 0 {
                        try await Task.sleep(nanoseconds: 30 * 1_000_000_000)
                    }
                    throw URLError(.cancelled)
                })
        }
        manager.desiredActive = true
        manager.setTestingStatus(.running(details: "pid 4242"))
        manager.lastFailureReason = "keep newer state"
        manager._testClearLaunchAgentReadinessFailure()
        manager._testSetLaunchAgentReadinessCandidate(port: 19106, pid: 4242)
        defer {
            manager.desiredActive = false
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
        }

        let readiness = Task { @MainActor in
            await manager.waitForGatewayReady(timeout: 0.5)
        }
        await self.waitForCondition {
            session.snapshotMakeCount() > 0
        }
        #expect(session.snapshotMakeCount() == 1)
        readiness.cancel()

        #expect(await readiness.value == false)
        #expect(manager.status == .running(details: "pid 4242"))
        #expect(manager.lastFailureReason == "keep newer state")
        #expect(manager._testHasLaunchAgentReadinessCandidate())
        await connection.shutdown()
    }

    @Test func `transport cancellation does not publish readiness failure`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let cancellationThrows = Mutex(0)
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                receiveHook: { _, _ in
                    cancellationThrows.withLock { $0 += 1 }
                    throw URLError(.cancelled)
                })
        }
        manager.desiredActive = true
        manager.setTestingStatus(.running(details: "pid 4242"))
        manager.lastFailureReason = "keep current state"
        manager._testClearLaunchAgentReadinessFailure()
        manager._testSetLaunchAgentReadinessCandidate(port: 19113, pid: 4242)
        defer {
            manager.desiredActive = false
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
        }

        #expect(await manager.waitForGatewayReady(timeout: 0.5) == false)
        #expect(cancellationThrows.withLock { $0 } > 0)
        #expect(manager.status == .running(details: "pid 4242"))
        #expect(manager.lastFailureReason == "keep current state")
        #expect(manager._testHasLaunchAgentReadinessCandidate())
        await connection.shutdown()
    }

    @Test func `only endpoint reachability failures arm launchd repair`() {
        let manager = self.manager
        #expect(manager._testProbeFailureMayNeedLaunchAgentRepair(.timedOut))
        #expect(manager._testProbeFailureMayNeedLaunchAgentRepair(.cannotConnectToHost))
        #expect(manager._testProbeFailureMayNeedLaunchAgentRepair(.networkConnectionLost))
        #expect(!manager._testProbeFailureMayNeedLaunchAgentRepair(.cancelled))
        #expect(!manager._testProbeFailureMayNeedLaunchAgentRepair(.badServerResponse))
        #expect(!manager._testProbeFailureMayNeedLaunchAgentRepair(.dataNotAllowed))
        #expect(manager._testGatewayResponseRetriesWithoutRepair("UNAVAILABLE"))
        #expect(!manager._testGatewayResponseRetriesWithoutRepair("INVALID_REQUEST"))
    }

    @Test func `stale readiness wait cannot clear a newer launch failure`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                sendHook: { task, message, sendIndex in
                    guard sendIndex > 0 else { return }
                    guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                    task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                },
                receiveHook: { _, receiveIndex in
                    // Challenge late, then park the unanswered connect like a real socket; an
                    // immediate reply on every receive spins the handshake until cancellation.
                    try await Task.sleep(nanoseconds: receiveIndex == 0 ? 100_000_000 : 30 * 1_000_000_000)
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                })
        }
        manager._testBeginGatewayStartGeneration()
        defer {
            manager.desiredActive = false
            manager._testClearLaunchAgentReadinessFailure()
        }

        let staleWait = Task { @MainActor in
            await manager.waitForGatewayReady(timeout: 0.5)
        }
        await self.waitForCondition {
            session.snapshotMakeCount() > 0
        }
        #expect(session.snapshotMakeCount() == 1)
        manager._testBeginGatewayStartGeneration()
        manager._testSetLaunchAgentReadinessFailure(port: 19101, pid: 4242)

        #expect(await staleWait.value == false)
        #expect(manager._testHasLaunchAgentReadinessFailure())
        await connection.shutdown()
    }

    @Test func `same generation stale probe preserves a newer readiness candidate`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                sendHook: { task, message, sendIndex in
                    guard sendIndex > 0 else { return }
                    guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                    task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
                },
                receiveHook: { _, receiveIndex in
                    // Challenge late, then park the unanswered connect like a real socket; an
                    // immediate reply on every receive spins the handshake until cancellation.
                    try await Task.sleep(nanoseconds: receiveIndex == 0 ? 100_000_000 : 30 * 1_000_000_000)
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                })
        }
        manager.desiredActive = true
        manager._testClearLaunchAgentReadinessFailure()
        manager._testSetLaunchAgentReadinessCandidate(port: 19109, pid: 4242)
        defer {
            manager.desiredActive = false
            manager._testClearLaunchAgentReadinessFailure()
        }

        let staleWait = Task { @MainActor in
            await manager.waitForGatewayReady(timeout: 0.5)
        }
        await self.waitForCondition {
            session.snapshotMakeCount() > 0
        }
        #expect(session.snapshotMakeCount() == 1)
        manager._testSetLaunchAgentReadinessCandidate(port: 19109, pid: 4243)

        #expect(await staleWait.value == false)
        #expect(manager._testLaunchAgentReadinessCandidatePID() == 4243)
        await connection.shutdown()
    }

    @Test func `same generation stale timeout preserves a newer readiness failure`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                receiveHook: { _, receiveIndex in
                    if receiveIndex == 0 {
                        try await Task.sleep(nanoseconds: 30 * 1_000_000_000)
                    }
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                })
        }
        manager.desiredActive = true
        manager.lastFailureReason = nil
        manager._testClearLaunchAgentReadinessFailure()
        defer {
            manager.desiredActive = false
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
        }

        let staleWait = Task { @MainActor in
            await manager.waitForGatewayReady(timeout: 0.2)
        }
        await self.waitForCondition {
            session.snapshotMakeCount() > 0
        }
        #expect(session.snapshotMakeCount() == 1)
        manager.lastFailureReason = "newer same-generation failure"
        manager._testSetLaunchAgentReadinessFailure(port: 19110, pid: 4244)

        #expect(await staleWait.value == false)
        #expect(manager.lastFailureReason == "newer same-generation failure")
        #expect(manager._testHasLaunchAgentReadinessFailure())
        await connection.shutdown()
    }

    @Test func `stale readiness timeout cannot replace a newer launch failure`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                receiveHook: { _, receiveIndex in
                    if receiveIndex == 0 {
                        try await Task.sleep(nanoseconds: 30 * 1_000_000_000)
                    }
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                })
        }
        manager._testBeginGatewayStartGeneration()
        defer {
            manager.desiredActive = false
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
        }

        let staleWait = Task { @MainActor in
            await manager.waitForGatewayReady(timeout: 0.5)
        }
        await self.waitForCondition {
            session.snapshotMakeCount() > 0
        }
        #expect(session.snapshotMakeCount() == 1)
        manager._testBeginGatewayStartGeneration()
        manager.lastFailureReason = "newer command resolution failure"
        manager._testSetLaunchAgentReadinessFailure(port: 19103, pid: 4243)

        #expect(await staleWait.value == false)
        #expect(manager.lastFailureReason == "newer command resolution failure")
        #expect(manager._testHasLaunchAgentReadinessFailure())
        await connection.shutdown()
    }

    @Test func `readiness timeout includes a stalled socket connect`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let receiveGate = AsyncTestGate()
        defer { receiveGate.open() }
        let socket = GatewayTestWebSocketTask(
            receiveHook: { _, receiveIndex in
                if receiveIndex == 0 {
                    await receiveGate.wait()
                    try Task.checkCancellation()
                }
                return .data(GatewayWebSocketTestSupport.connectChallengeData())
            })
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            socket
        }
        manager.desiredActive = true
        manager.setTestingStatus(.attachedExisting(details: "pid 3131"))
        manager.lastFailureReason = nil
        manager._testClearLaunchAgentReadinessFailure()
        manager._testSetLaunchAgentReadinessFailure(port: 19111, pid: 4245)
        defer {
            manager.desiredActive = false
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
        }

        let ready = await manager.waitForGatewayReady(timeout: 0.1)
        // The readiness deadline must return before the shared handshake's own timeout.
        // Capture its state before shutdown supplies cancellation during cleanup.
        let socketState = socket.state
        let socketCancelCount = socket.snapshotCancelCount()
        await connection.shutdown()

        #expect(!ready)
        #expect(socketState == .running)
        #expect(socketCancelCount == 0)
        #expect(session.snapshotMakeCount() == 1)
        #expect(manager.status == .failed("Gateway did not start in time"))
        #expect(manager.lastFailureReason == "gateway readiness timeout")
        #expect(manager._testHasLaunchAgentReadinessFailure())
    }

    @Test func `readiness timeout preserves a concrete launch failure`() async throws {
        let url = try #require(URL(string: "ws://example.invalid"))
        let (session, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask(
                receiveHook: { _, receiveIndex in
                    if receiveIndex == 0 {
                        try await Task.sleep(nanoseconds: 30 * 1_000_000_000)
                    }
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                })
        }
        manager.desiredActive = true
        manager.setTestingStatus(.failed("launchd install denied"))
        manager.lastFailureReason = "launchd install denied"
        manager._testClearLaunchAgentReadinessFailure()
        defer {
            manager.desiredActive = false
            manager.lastFailureReason = nil
            manager._testClearLaunchAgentReadinessFailure()
        }

        #expect(await manager.waitForGatewayReady(timeout: 0.1) == false)
        #expect(session.snapshotMakeCount() == 0)
        #expect(manager.status == .failed("launchd install denied"))
        #expect(manager.lastFailureReason == "launchd install denied")
        await connection.shutdown()
    }

    @Test func `replacement readiness timeout records the pid for the next repair`() async throws {
        let port = 19104
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            GatewayTestWebSocketTask()
        }

        try await self.withLaunchAgentEnvironment(statusPayload: self.loadedGatewayStatus(port: port)) {
            manager.desiredActive = true
            manager._testClearLaunchAgentReadinessFailure()
            defer {
                manager.desiredActive = false
                manager.lastFailureReason = nil
                manager._testClearLaunchAgentReadinessFailure()
            }

            let listener = self.gatewayDescriptor(pid: 4242)
            await PortGuardian.shared.setTestingDescriptor(listener, forPort: port)

            _ = await manager.enableLaunchAgentIfNeeded(port: port).error
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .filter { $0.first == "install" }.isEmpty)
            #expect(manager._testHasLaunchAgentReadinessCandidate())

            #expect(await manager.waitForGatewayReady(timeout: 0.05) == false)
            #expect(manager._testHasLaunchAgentReadinessFailure())

            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            _ = await manager.enableLaunchAgentIfNeeded(port: port).error
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .filter { $0.first == "install" }.count == 1)

            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test(arguments: [false, true])
    func `readiness without a service record uses actual installation evidence`(_ installed: Bool) async throws {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        defer { manager.desiredActive = false }
        try await self.withLaunchAgentEnvironment(port: port) {
            manager.setTestingStatus(.starting)
            manager._testBeginGatewayStartGeneration()
            try #require(GatewayLaunchAgentManager.launchdProgramArguments() == [])
            #expect(await manager.waitForGatewayReady(timeout: 0.5, launchAgentInstalled: installed))
            #expect(manager.installation == (installed ? .managed : .external))
            await connection.shutdown()
        }
    }

    @Test(arguments: [false, true])
    func `pause preserves established installation after service removal`(_ managed: Bool) async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let port = try AppProfile.current.isActive ? GatewayEnvironment.gatewayPort() : self.availableGatewayPort()
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        defer { manager.desiredActive = false }
        try await self.withLaunchAgentEnvironment(
            port: port, homeDirectory: root, statusPayload: self.loadedGatewayStatus(port: port))
        {
            let previousResume = AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey)
            let previousHosting = AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey)
            defer {
                manager.retainedServiceCLI = nil
                AppDefaults.standard.set(previousResume, forKey: GatewayLaunchAgentManager.resumeCommandKey)
                AppDefaults.standard.set(previousHosting, forKey: GatewayHosting.defaultsKey)
            }
            let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: root, profile: .current)
            if managed {
                try FileManager.default.createDirectory(
                    at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
                let node = AppProfile.current.stateDirectoryURL().appendingPathComponent("tools/node")
                let data = try PropertyListSerialization.data(
                    fromPropertyList: ["ProgramArguments": [
                        node.appendingPathComponent("bin/node").path,
                        node.appendingPathComponent("lib/node_modules/openclaw/openclaw.mjs").path,
                        "gateway",
                    ]], format: .xml, options: 0)
                try data.write(to: plist)
            }
            await PortGuardian.shared.setTestingDescriptor(self.gatewayDescriptor(pid: 4242), forPort: port)
            do {
                #expect(await manager._testAttachExistingGatewayIfAvailable(port: port))
                #expect(manager.installation == (managed ? .managed : .external))
                manager.stop()
                _ = await manager._testAttachExistingGatewayAfterPendingDisable(port: port)
                #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                    .contains(["uninstall"]) == managed)
                if managed {
                    // Match uninstallLaunchAgent's filesystem effect without touching launchd.
                    try FileManager.default.moveItem(at: plist, to: root.appendingPathComponent("uninstalled.plist"))
                }
                #expect(!FileManager.default.fileExists(atPath: plist.path))
                #expect(manager.status == .stopped)
                #expect(manager.installation == (managed ? .managed : .external))
            } catch {
                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
                throw error
            }
            await connection.shutdown()
            await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
        }
    }

    @Test func `failed reattachment releases departed independent Gateway ownership`() async throws {
        let port = try self.availableGatewayPort()
        let url = try #require(URL(string: "ws://example.invalid"))
        let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
            self.gatewayTask(healthSucceedsAfter: 0)
        }
        defer { manager.desiredActive = false }
        try await self.withLaunchAgentEnvironment(port: port) {
            let hasNoServiceRecord = GatewayLaunchAgentManager.launchdProgramArguments() == []
            try #require(hasNoServiceRecord)
            #expect(await manager._testAttachExistingGatewayIfAvailable(port: port))
            #expect(manager.installation == .external)

            manager.stop()
            #expect(manager.installation == .external)
            _ = await manager._testAttachExistingGatewayAfterPendingDisable(port: port)
            await connection.shutdown()

            let configPath = try #require(ProcessInfo.processInfo.environment["OPENCLAW_CONFIG_PATH"])
            try Data(#"{"gateway":{"mode":"remote"}}"#.utf8)
                .write(to: URL(fileURLWithPath: configPath))
            manager.stop()
            _ = await manager._testAttachExistingGatewayAfterPendingDisable(port: port)
            try Data("{\"gateway\":{\"mode\":\"local\",\"port\":\(port)}}".utf8)
                .write(to: URL(fileURLWithPath: configPath))

            let unavailable = GatewayConnection(configProvider: { throw URLError(.cannotConnectToHost) })
            manager.setTestingConnection(unavailable)
            manager._testBeginGatewayStartGeneration()
            #expect(await manager._testAttachExistingGatewayAfterPendingDisable(port: port) == false)
            #expect(manager.installation == .managed)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
                .allSatisfy { $0.first != "install" })
            await unavailable.shutdown()
        }
    }

    @Test func `identity conflict paths cannot select Gateway auth guidance`() async throws {
        let conflict =
            "Legacy device identity sources conflict across " +
            "[/tmp/author-profile/device.json (deviceId: device-a)]; all sources preserved."
        let reason = try await self.attachFailureReason {
            throw NSError(
                domain: "ai.openclaw.device-identity-store",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: conflict])
        }

        #expect(reason.contains(conflict))
        #expect(!reason.contains("rejected auth"))
        #expect(!reason.contains("gateway.auth.token"))
    }

    @Test(arguments: [
        GatewayConnectAuthDetailCode.authTokenMissing,
        .authTokenMismatch,
        .authTokenNotConfigured,
    ])
    func `token auth rejection retains token guidance`(
        detail: GatewayConnectAuthDetailCode) async throws
    {
        let reason = try await self.attachFailureReason {
            throw GatewayConnectAuthError(
                message: detail.rawValue,
                detailCode: detail.rawValue,
                canRetryWithDeviceToken: false)
        }

        #expect(reason.contains("rejected auth"))
        #expect(reason.contains("gateway.auth.token"))
    }

    @Test func `non-token Gateway rejections preserve their diagnostics`() async throws {
        let cases: [(GatewayConnectAuthDetailCode?, String)] = [
            (.pairingRequired, "pairing required"),
            (.authPasswordMismatch, "password mismatch"),
            (.deviceIdentityRequired, "device identity required"),
            (.authTailscaleIdentityMismatch, "Tailscale identity mismatch"),
            (.authUnauthorized, "unauthorized"),
            (nil, "unstructured rejection"),
        ]

        for (detail, message) in cases {
            let reason = try await self.attachFailureReason {
                throw GatewayConnectAuthError(
                    message: message,
                    detailCode: detail?.rawValue,
                    canRetryWithDeviceToken: false)
            }

            #expect(reason.contains(message))
            #expect(!reason.contains("rejected auth"))
            #expect(!reason.contains("gateway.auth.token"))
        }
    }

    @Test func `legacy transport failures preserve their diagnostics`() async throws {
        let expectedURLMessage = URLError(.dataNotAllowed).localizedDescription
        let urlReason = try await self.attachFailureReason {
            throw URLError(.dataNotAllowed)
        }
        let closeReason = try await self.attachFailureReason {
            throw NSError(
                domain: "Gateway",
                code: 1008,
                userInfo: [NSLocalizedDescriptionKey: "policy violation"])
        }

        #expect(urlReason.contains(expectedURLMessage))
        #expect(closeReason.contains("policy violation"))
        for reason in [urlReason, closeReason] {
            #expect(!reason.contains("rejected auth"))
            #expect(!reason.contains("gateway.auth.token"))
        }
    }

    @Test func `protocol mismatch retains compatibility guidance`() async throws {
        let reason = try await self.attachFailureReason {
            throw GatewayConnectAuthError(
                message: "protocol mismatch",
                detailCode: GatewayConnectAuthDetailCode.protocolMismatch.rawValue,
                canRetryWithDeviceToken: false,
                expectedProtocol: 999)
        }

        #expect(reason.localizedCaseInsensitiveContains("protocol"))
        #expect(!reason.contains("rejected auth"))
        #expect(!reason.contains("gateway.auth.token"))
    }

    @Test func `Gateway authorization failures preserve their diagnostics`() async throws {
        let missingScope = try await self.attachFailureReason {
            throw GatewayResponseError(
                method: "health",
                code: "FORBIDDEN",
                message: "missing scope: operator.admin",
                details: nil)
        }
        let unauthorizedRole = try await self.attachFailureReason {
            throw GatewayResponseError(
                method: "health",
                code: "INVALID_REQUEST",
                message: "unauthorized role: operator",
                details: nil)
        }

        #expect(missingScope.contains("missing scope: operator.admin"))
        #expect(unauthorizedRole.contains("unauthorized role: operator"))
        for reason in [missingScope, unauthorizedRole] {
            #expect(!reason.contains("rejected auth"))
            #expect(!reason.contains("gateway.auth.token"))
        }
    }

    @Test func `attaches to existing gateway without spawning launchd`() async throws {
        let port = 19097
        do {
            let healthData = Data(
                """
                {
                  "ok": true,
                  "ts": 1,
                  "durationMs": 0,
                  "channels": {
                    "telegram": {
                      "configured": true,
                      "linked": true,
                      "authAgeMs": 60000
                    }
                  },
                  "channelOrder": ["telegram"],
                  "channelLabels": {
                    "telegram": "Telegram"
                  },
                  "heartbeatSeconds": 30,
                  "sessions": {
                    "path": "/tmp/sessions",
                    "count": 1,
                    "recent": []
                  }
                }
                """.utf8)
            let url = try #require(URL(string: "ws://example.invalid"))
            let (_, connection, manager) = self.makeGatewayReadinessFixture(url: url) {
                GatewayTestWebSocketTask(
                    sendHook: { task, message, sendIndex in
                        guard sendIndex > 0 else { return }
                        guard let id = GatewayWebSocketTestSupport.requestID(from: message) else { return }
                        if sendIndex == 1 {
                            let response = Data(
                                """
                                {"type":"res","id":"\(id)","ok":false,
                                 "error":{"code":"UNAVAILABLE","message":"gateway restarting"}}
                                """.utf8)
                            task.emitReceiveSuccess(.data(response))
                            return
                        }
                        let replacement = PortGuardian.Descriptor(
                            pid: 4343,
                            command: "openclaw-gateway",
                            executablePath: "/tmp/openclaw-gateway")
                        await PortGuardian.shared.setTestingDescriptor(replacement, forPort: port)
                        let json = """
                        {
                          "type": "res",
                          "id": "\(id)",
                          "ok": true,
                          "payload": \(String(decoding: healthData, as: UTF8.self))
                        }
                        """
                        task.emitReceiveSuccess(.data(Data(json.utf8)))
                    })
            }
            let descriptor = self.gatewayDescriptor(pid: 4242)

            await PortGuardian.shared.setTestingDescriptor(descriptor, forPort: port)
            manager.lastFailureReason = "stale"
            manager._testClearControlChannelRefreshForces()
            manager._testSetLastObservedGatewayPID(4242)

            @MainActor
            func cleanup() async {
                manager.desiredActive = false
                manager.lastFailureReason = nil
                manager._testClearControlChannelRefreshForces()
                manager._testSetLastObservedGatewayPID(nil)
                await connection.shutdown()
                await PortGuardian.shared.setTestingDescriptor(nil, forPort: port)
            }

            do {
                let attached = await manager._testAttachExistingGatewayIfAvailable(port: port)
                #expect(attached)
                #expect(manager.lastFailureReason == nil)
                guard case let .attachedExisting(statusDetails) = manager.status else {
                    Issue.record("expected attachedExisting status")
                    await cleanup()
                    return
                }
                let details = try #require(statusDetails)
                #expect(details.contains("port \(port)"))
                #expect(details.contains("Telegram linked"))
                #expect(details.contains("auth 1m"))
                #expect(details.contains("pid 4343 openclaw-gateway @ /tmp/openclaw-gateway"))
                #expect(manager._testControlChannelRefreshForces().last == true)
                await cleanup()
            } catch {
                await cleanup()
                throw error
            }
        }
    }
}
