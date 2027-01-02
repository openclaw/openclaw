import CoreLocation
import Dispatch
import Foundation
import OpenClawIPC
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClaw

@Suite(.testWaitLimit)
struct MacNodeRuntimeTests {
    private actor ComputerProviderWorkerProbe: MacNodeHostWorking {
        private let commands: Set<String>
        private let supportsEntered: AsyncTestGate?
        private let releaseSupports: AsyncTestGate?
        private let invokeEntered: AsyncTestGate?
        private let releaseInvoke: AsyncTestGate?
        private let payloadJSON: String
        private let error: OpenClawNodeError?
        private(set) var invokedCommands: [String] = []
        private(set) var invokedRequests: [BridgeInvokeRequest] = []
        private(set) var cancelledRequests: [String] = []
        private(set) var consumerRequests: [BridgeInvokeRequest] = []

        func invokeDesktopConsumer(
            _ request: BridgeInvokeRequest,
            parent _: MacNodeDesktopParent) async -> BridgeInvokeResponse
        {
            self.consumerRequests.append(request)
            self.invokeEntered?.open()
            await self.releaseInvoke?.wait()
            return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: self.payloadJSON)
        }

        init(
            commands: Set<String>,
            supportsEntered: AsyncTestGate? = nil,
            releaseSupports: AsyncTestGate? = nil,
            invokeEntered: AsyncTestGate? = nil,
            releaseInvoke: AsyncTestGate? = nil,
            payloadJSON: String = #"{"owner":"worker"}"#,
            error: OpenClawNodeError? = nil)
        {
            self.commands = commands
            self.supportsEntered = supportsEntered
            self.releaseSupports = releaseSupports
            self.invokeEntered = invokeEntered
            self.releaseInvoke = releaseInvoke
            self.payloadJSON = payloadJSON
            self.error = error
        }

        func start(launch _: MacNodeHostWorkerLaunch) async throws -> MacNodeHostManifest {
            MacNodeHostManifest(
                version: "test",
                caps: ["screen", "computer"],
                commands: Array(self.commands),
                pathEnv: "/usr/bin:/bin")
        }

        func supports(_ command: String) async -> Bool {
            self.supportsEntered?.open()
            await self.releaseSupports?.wait()
            return self.commands.contains(command)
        }

        func invoke(_ request: BridgeInvokeRequest) async -> BridgeInvokeResponse {
            self.invokedCommands.append(request.command)
            self.invokedRequests.append(request)
            self.invokeEntered?.open()
            await self.releaseInvoke?.wait()
            return BridgeInvokeResponse(
                id: request.id, ok: self.error == nil, payloadJSON: self.payloadJSON, error: self.error)
        }

        func handleInput(invokeId _: String, seq _: Int, payloadJSON _: String) {}
        func cancel(invokeId: String) {
            self.cancelledRequests.append(invokeId)
            self.releaseInvoke?.open()
        }

        func setRoute(_: GatewayNodeSessionRoute?, authorityGeneration _: UInt64) -> Bool {
            true
        }

        func gatewayConnected(ifCurrentRoute _: GatewayNodeSessionRoute) {}
        func stop() {}
    }

    private final class LockedCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        let changed = AsyncTestSignal()

        func increment() {
            self.lock.lock()
            self.count += 1
            self.lock.unlock()
            self.changed.notify()
        }

        func value() -> Int {
            self.lock.lock()
            defer { self.lock.unlock() }
            return self.count
        }
    }

    private func waitForCount(
        _ expected: Int,
        counter: LockedCounter,
        _ stage: String,
        sourceLocation: SourceLocation = #_sourceLocation) async throws -> Bool
    {
        try await counter.changed.wait(stage, sourceLocation: sourceLocation) { counter.value() >= expected }
        return counter.value() >= expected
    }

    private func invoke(
        _ runtime: MacNodeRuntime,
        _ id: String,
        _ command: String,
        _ paramsJSON: String? = nil,
        nodeId: String? = nil) async -> BridgeInvokeResponse
    {
        await runtime.handleInvoke(BridgeInvokeRequest(
            id: id,
            command: command,
            paramsJSON: paramsJSON,
            nodeId: nodeId))
    }

    private func invoke(
        _ runtime: MacNodeRuntime,
        _ id: String,
        _ command: String,
        params: some Encodable,
        nodeId: String? = nil) async throws -> BridgeInvokeResponse
    {
        let paramsJSON = try #require(String(bytes: JSONEncoder().encode(params), encoding: .utf8))
        return await self.invoke(
            runtime,
            id,
            command,
            paramsJSON,
            nodeId: nodeId)
    }

    actor CanvasRefreshProbe {
        private(set) var calls = 0

        func refresh() -> String? {
            self.calls += 1
            return "http://127.0.0.1:18789/__openclaw__/cap/refreshed-token"
        }
    }

    actor CanvasReconnectProbe {
        private var surfaceURL = "http://127.0.0.1:18789/__openclaw__/cap/old-token"

        func current() -> String? {
            self.surfaceURL
        }

        func reconnectDuringRefresh() -> String? {
            self.surfaceURL = "http://127.0.0.1:18789/__openclaw__/cap/new-token"
            return nil
        }
    }

    @MainActor
    final class MainActorServicesProbe: MacNodeRuntimeMainActorServices, @unchecked Sendable {
        typealias SnapshotInspection = (Int?, Int?, Double?, OpenClawScreenSnapshotFormat?) -> Void

        private let desktopDefaultsSuiteName = "MacNodeRuntimeTests.\(UUID().uuidString)"
        let desktopPlatform = DesktopPlatformProbe()
        lazy var desktopAvailability: MacDesktopAvailabilityCoordinator = {
            let defaults = UserDefaults(suiteName: self.desktopDefaultsSuiteName)!
            let owner = MacDesktopAvailabilityCoordinator(defaults: defaults, platform: self.desktopPlatform)
            owner.setRoute(generation: 1, connected: true, hostingEnabled: false)
            return owner
        }()

        var permissionStates: [Capability: OpenClawPermissionState] = [:]
        var afterPermissionCheck: (() -> Void)?

        func missingPermissions(_ capabilities: [Capability], disabled: [Capability]) async -> OpenClawNodeError? {
            defer { self.afterPermissionCheck?() }
            return PermissionManager.missingPermission(capabilities.compactMap { capability in
                if disabled.contains(capability) { return (capability, .disabledInOpenClaw) }
                return self.permissionStates[capability].map { (capability, $0) }
            })
        }

        var recordingBytes = 2
        var recordingPaths: [String] = []
        var discoverDisplay: (() async -> Void)?
        var snapshotCallCount = 0
        var receivedSnapshotParams: MacNodeScreenSnapshotParams?
        var snapshotResult: ScreenSnapshotResult
        var snapshotError: Error?
        var snapshotCalledAtMs: Int64?
        var receivedParams: OpenClawComputerActParams?
        var actError: Error?
        var performCallCount = 0
        var releaseCallCount = 0
        var releasedExecutionScopes: [UUID] = []
        var locationStatus: CLAuthorizationStatus
        var receivedLifecycleGenerations: [UInt64] = []
        var receivedReleaseGenerations: [UInt64] = []
        private let snapshotInspection: SnapshotInspection?
        private let performEnteredGate: AsyncTestGate?
        private let allowPerformGate: AsyncTestGate?
        private var latestLifecycleGeneration: UInt64 = 0

        init(
            snapshotResult: ScreenSnapshotResult = ScreenSnapshotResult(
                data: Data("ok".utf8),
                format: .jpeg,
                width: 10,
                height: 10,
                displayFrameId: "display-frame-test"),
            snapshotError: Error? = nil,
            snapshotInspection: SnapshotInspection? = nil,
            actError: Error? = nil,
            locationAuthorizationStatus: CLAuthorizationStatus = .authorizedAlways,
            performEnteredGate: AsyncTestGate? = nil,
            allowPerformGate: AsyncTestGate? = nil)
        {
            self.snapshotResult = snapshotResult
            self.snapshotError = snapshotError
            self.snapshotInspection = snapshotInspection
            self.actError = actError
            self.locationStatus = locationAuthorizationStatus
            self.performEnteredGate = performEnteredGate
            self.allowPerformGate = allowPerformGate
        }

        deinit {
            UserDefaults.standard.removePersistentDomain(forName: self.desktopDefaultsSuiteName)
        }

        func snapshotScreen(
            screenIndex: Int?,
            maxWidth: Int?,
            quality: Double?,
            format: OpenClawScreenSnapshotFormat?,
            checkScopeAllowed: @MainActor @Sendable () throws -> Void) async throws -> ScreenSnapshotResult
        {
            await self.discoverDisplay?()
            try checkScopeAllowed()
            self.snapshotCallCount += 1
            self.snapshotCalledAtMs = Int64(Date().timeIntervalSince1970 * 1000)
            self.receivedSnapshotParams = MacNodeScreenSnapshotParams(
                screenIndex: screenIndex,
                maxWidth: maxWidth,
                quality: quality,
                format: format)
            self.snapshotInspection?(screenIndex, maxWidth, quality, format)
            if let snapshotError {
                throw snapshotError
            }
            return self.snapshotResult
        }

        func recordScreen(
            screenIndex _: Int?,
            durationMs: Int?,
            fps: Double?,
            includeAudio _: Bool?) async throws -> (path: String, durationMs: Int, fps: Double, hasAudio: Bool)
        {
            let url = FileManager().temporaryDirectory
                .appendingPathComponent("openclaw-test-screen-record-\(UUID().uuidString).mp4")
            try Data(repeating: 0x41, count: self.recordingBytes).write(to: url)
            self.recordingPaths.append(url.path)
            return (
                path: url.path,
                durationMs: CaptureRateLimits.clampDurationMs(durationMs),
                fps: CaptureRateLimits.clampFps(fps, maxFps: 60),
                hasAudio: false)
        }

        var locationFix = CLLocation(latitude: 0, longitude: 0)
        var onLocationRequest: (() -> Void)?

        func locationAuthorizationStatus() -> CLAuthorizationStatus {
            self.locationStatus
        }

        func locationAccuracyAuthorization() -> CLAccuracyAuthorization {
            .fullAccuracy
        }

        func currentLocation(
            desiredAccuracy: OpenClawLocationAccuracy,
            maxAgeMs: Int?,
            timeoutMs: Int?) async throws -> CLLocation
        {
            _ = desiredAccuracy
            _ = maxAgeMs
            _ = timeoutMs
            self.onLocationRequest?()
            return self.locationFix
        }

        func performComputerAct(
            _ params: OpenClawComputerActParams,
            lifecycleGeneration: UInt64,
            desktopPermit: MacDesktopAvailabilityCoordinator.Permit) async throws -> OpenClawComputerActResult
        {
            try self.desktopAvailability.validate(desktopPermit)
            self.performCallCount += 1
            self.receivedParams = params
            self.receivedLifecycleGenerations.append(lifecycleGeneration)
            self.performEnteredGate?.open()
            await self.allowPerformGate?.wait()
            try self.desktopAvailability.validate(desktopPermit)
            guard lifecycleGeneration >= self.latestLifecycleGeneration else {
                throw ComputerActionService.ComputerActionError.lifecycleChanged
            }
            if lifecycleGeneration > self.latestLifecycleGeneration {
                self.latestLifecycleGeneration = lifecycleGeneration
            }
            if let actError {
                throw actError
            }
            return OpenClawComputerActResult(ok: true)
        }

        func releaseExecutionInput(_ permit: MacDesktopAvailabilityCoordinator.Permit) async {
            self.releasedExecutionScopes.append(permit.inputScopeId)
        }

        func releaseHeldInput(lifecycleGeneration: UInt64) async {
            guard lifecycleGeneration > self.latestLifecycleGeneration else { return }
            self.latestLifecycleGeneration = lifecycleGeneration
            self.receivedReleaseGenerations.append(lifecycleGeneration)
            self.releaseCallCount += 1
        }
    }

    @Test func `handle invoke rejects unknown command`() async {
        let runtime = MacNodeRuntime()
        let response = await invoke(runtime, "req-1", "unknown.command")
        #expect(response.ok == false)
    }

    @Test func `handle invoke returns injected Codex thread catalog`() async {
        let payload = #"{"sessions":[]}"#
        let runtime = MacNodeRuntime(
            codexThreadCatalogEnabled: { true },
            codexThreadListRequest: { paramsJSON in
                #expect(paramsJSON == #"{"limit":7}"#)
                return payload
            })
        let response = await invoke(
            runtime, "req-codex-threads", MacNodeCodexThreadCatalogContract.listCommand, #"{"limit":7}"#)

        #expect(response.ok)
        #expect(response.payloadJSON == payload)
    }

    @Test func `shutdown removes only its owned window captures`() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-window-observation-test-\(UUID().uuidString)", isDirectory: true)
        defer { WindowObservationArtifacts.removeAll(in: directory) }
        let executorDirectory = directory.appendingPathComponent("executor", isDirectory: true)
        try WindowObservationArtifacts.createPrivateDirectory(executorDirectory)
        let capture = executorDirectory.appendingPathComponent("peekaboo-observation.png")
        try Data([0x89, 0x50]).write(to: capture)

        let runtime = MacNodeRuntime(windowObservationDirectory: directory)
        await MacNodeRuntime().shutdown()
        try #require(FileManager.default.fileExists(atPath: capture.path))
        await runtime.shutdown()

        #expect(!FileManager.default.fileExists(atPath: capture.path))
        #expect(!FileManager.default.fileExists(atPath: directory.path))
    }

    @Test func `handle invoke enforces local Codex catalog consent`() async {
        let runtime = MacNodeRuntime(
            codexThreadCatalogEnabled: { false },
            codexThreadListRequest: { _ in
                Issue.record("disabled Codex catalog request must not execute")
                return #"{"sessions":[]}"#
            })
        let response = await invoke(
            runtime, "req-codex-disabled", MacNodeCodexThreadCatalogContract.listCommand)

        #expect(!response.ok)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message == "UNAVAILABLE: Codex session catalog is disabled")
    }

    @Test func `handle invoke returns an injected Codex transcript turn page`() async {
        let payload = #"{"data":[{"id":"item-1","type":"agentMessage","text":"answer"}],"nextCursor":"page-2"}"#
        let runtime = MacNodeRuntime(
            codexThreadCatalogEnabled: { true },
            codexThreadTurnsRequest: { paramsJSON in
                #expect(paramsJSON == #"{"threadId":"thread-1","limit":50}"#)
                return payload
            })
        let response = await invoke(
            runtime,
            "req-codex-items",
            MacNodeCodexThreadCatalogContract.turnsCommand,
            #"{"threadId":"thread-1","limit":50}"#)

        #expect(response.ok)
        #expect(response.payloadJSON == payload)
    }

    @Test(arguments: MacNodeClaudeSessionCatalogContract.commands)
    func `Claude catalog uses the advertised worker`(command: String) async {
        let payload = #"{"sessions":[],"items":[],"nextCursor":"next"}"#
        let worker = ComputerProviderWorkerProbe(commands: [command], payloadJSON: payload)
        let runtime = MacNodeRuntime(nodeHostWorker: worker)
        let params = command == MacNodeClaudeSessionCatalogContract.listCommand
            ? #"{"limit":7}"#
            : #"{"threadId":"thread-1","limit":7}"#
        let response = await invoke(runtime, "claude-page", command, params)

        #expect(response.ok)
        #expect(response.payloadJSON == payload)
        #expect(await worker.invokedRequests.first?.paramsJSON == params)
    }

    @Test func `Claude catalog requires worker advertisement`() async {
        let worker = ComputerProviderWorkerProbe(commands: [])
        let response = await invoke(
            MacNodeRuntime(nodeHostWorker: worker),
            "claude-disabled",
            MacNodeClaudeSessionCatalogContract.listCommand)

        #expect(!response.ok)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message == "UNAVAILABLE: Claude session catalog is disabled")
        #expect(await worker.invokedCommands.isEmpty)
    }

    @Test(arguments: [
        (
            "Error: Claude session read parameters must be an object",
            "INVALID_REQUEST: parameters must be valid JSON objects"),
        (
            "Error: unknown Claude session catalog parameter: extra",
            "INVALID_REQUEST: unknown Claude session parameter: extra"),
        ("Error: chat history cursor is invalid", "INVALID_REQUEST: chat history cursor is invalid"),
        (
            "Error: EACCES: permission denied, open /private/example",
            "UNAVAILABLE: Claude session catalog is unavailable"),
        (
            "Error: Claude chat history changed while it was being read",
            "UNAVAILABLE: Claude session catalog is unavailable"),
        (
            "Error: Claude chat history page exceeded the safe scan limit",
            "UNAVAILABLE: Claude session item exceeded the size limit"),
    ])
    func `Claude worker failures keep native errors`(message: String, expected: String) async {
        let command = MacNodeClaudeSessionCatalogContract.readCommand
        let worker = ComputerProviderWorkerProbe(
            commands: [command], error: OpenClawNodeError(code: .invalidRequest, message: message))
        let response = await invoke(MacNodeRuntime(nodeHostWorker: worker), "claude-error", command)

        #expect(!response.ok)
        #expect(response.error?.message == expected)
        #expect(response.error?.code == (expected.hasPrefix("INVALID_REQUEST") ? .invalidRequest : .unavailable))
    }

    @Test func `hosted Canvas commands refresh capability and preserve target components`() async throws {
        let probe = CanvasRefreshProbe()
        let resolver = MacNodeCanvasHostedSurfaceResolver(
            currentSurfaceURL: { "http://127.0.0.1:18789/__openclaw__/cap/current-token" },
            refreshSurfaceURL: { _ in await probe.refresh() })

        let resolved = try await resolver.resolveTarget(
            "/__openclaw__/canvas/demo%20page.html?mode=proof#result")
        #expect(resolved?.absoluteString ==
            "http://127.0.0.1:18789/__openclaw__/cap/refreshed-token/__openclaw__/canvas/demo%20page.html?mode=proof#result")
        #expect(await probe.calls == 1)

        let external = try await resolver.resolveTarget("https://example.com/")
        #expect(external == nil)
        #expect(await probe.calls == 1)
    }

    @Test func `hosted Canvas commands use replacement route after refresh fails`() async throws {
        let probe = CanvasReconnectProbe()
        let resolver = MacNodeCanvasHostedSurfaceResolver(
            currentSurfaceURL: { await probe.current() },
            refreshSurfaceURL: { _ in await probe.reconnectDuringRefresh() })

        let resolved = try await resolver.resolveTarget("/__openclaw__/canvas/demo.html")

        #expect(resolved?.absoluteString ==
            "http://127.0.0.1:18789/__openclaw__/cap/new-token/__openclaw__/canvas/demo.html")
    }

    @Test func `removed Canvas commands are unknown even when Canvas is disabled`() async {
        await TestIsolation.withUserDefaultsValues([canvasEnabledKey: false]) {
            let response = await self.invoke(MacNodeRuntime(), "req-canvas-eval", "canvas.eval")

            #expect(response.error?.code == .invalidRequest)
            #expect(response.error?.message == "INVALID_REQUEST: unknown command")
        }
    }

    @Test func `Canvas commands reject arbitrary web targets`() async {
        await TestIsolation.withUserDefaultsValues([canvasEnabledKey: true]) {
            let response = await self.invoke(
                MacNodeRuntime(),
                "req-canvas-external",
                OpenClawCanvasCommand.navigate.rawValue,
                #"{"url":"https://example.com/widget.html"}"#)

            #expect(response.error?.code == .invalidRequest)
            #expect(response.error?.message ==
                "INVALID_REQUEST: canvas target must be a hosted widget-document path or app-local Canvas URL")
        }
    }

    @Test func `handle invoke rejects empty notification`() async throws {
        let runtime = MacNodeRuntime()
        let params = OpenClawSystemNotifyParams(title: "", body: "")
        let response = try await invoke(
            runtime, "req-3", OpenClawSystemCommand.notify.rawValue, params: params)
        #expect(response.ok == false)
    }

    @Test @MainActor func `cancelled notification cannot present an overlay`() async throws {
        let overlay = NotifyOverlayController.shared
        try #require(!overlay.model.isVisible)
        defer { overlay.dismiss() }
        let runtime = MacNodeRuntime()
        let params = OpenClawSystemNotifyParams(
            title: "Cancelled notification test",
            body: "This overlay must not appear.",
            delivery: .overlay)
        let request = Task { @MainActor in
            try await self.invoke(
                runtime,
                "cancelled-overlay",
                OpenClawSystemCommand.notify.rawValue,
                params: params)
        }
        request.cancel()
        let response = try await request.value

        #expect(!response.ok)
        #expect(!overlay.model.isVisible)
    }

    @Test func `camera enumeration requires only the OpenClaw toggle`() async {
        await TestIsolation.withUserDefaultsValues([cameraEnabledKey: false]) {
            let services = await MainActor.run {
                let services = MainActorServicesProbe()
                services.permissionStates = [.camera: .denied]
                return services
            }
            let runtime = await MacNodeRuntime(
                desktopAvailability: services.desktopAvailability,
                makeMainActorServices: { services })
            let response = await self.invoke(runtime, "req-4", OpenClawCameraCommand.list.rawValue)
            #expect(response.ok == false)
            #expect(response.error?.details == .init(capabilities: ["cameraEnabled"], state: .disabledInOpenClaw))
            let disabledCapture = await self.invoke(runtime, "req-camera-disabled", OpenClawCameraCommand.snap.rawValue)
            #expect(disabledCapture.error?.details == .init(
                capabilities: ["cameraEnabled", "camera"], state: .disabledInOpenClaw))

            await MainActor.run { AppDefaults.standard.set(true, forKey: cameraEnabledKey) }
            let enabled = await self.invoke(runtime, "req-camera-list-enabled", OpenClawCameraCommand.list.rawValue)
            #expect(enabled.ok)
            #expect(enabled.error == nil)
            let capture = await self.invoke(runtime, "req-camera-denied", OpenClawCameraCommand.snap.rawValue)
            #expect(capture.error?.details == .init(capabilities: ["camera"], state: .denied))
        }
    }

    @Test func `handle location invoke applies authorization required by mode`() async throws {
        let authorizedWhenInUse = try #require(CLAuthorizationStatus(rawValue: 4))
        let cases: [(mode: OpenClawLocationMode, status: CLAuthorizationStatus, accepted: Bool)] = [
            (.off, authorizedWhenInUse, false),
            (.off, .authorizedAlways, false),
            (.whileUsing, authorizedWhenInUse, true),
            (.always, authorizedWhenInUse, false),
            (.whileUsing, .authorizedAlways, true),
            (.always, .authorizedAlways, true),
        ]

        for testCase in cases {
            await TestIsolation.withUserDefaultsValues([locationModeKey: testCase.mode.rawValue]) {
                let services = await MainActor.run {
                    MainActorServicesProbe(locationAuthorizationStatus: testCase.status)
                }
                let runtime = await MacNodeRuntime(
                    desktopAvailability: services.desktopAvailability,
                    makeMainActorServices: { services })

                let response = await self.invoke(
                    runtime, "req-location", OpenClawLocationCommand.get.rawValue)

                #expect(response.ok == testCase.accepted)
                if testCase.mode == .off {
                    #expect(response.error?.details == .init(capabilities: ["location"], state: .disabledInOpenClaw))
                }
            }
        }
    }

    @Test(arguments: [
        (atRequest: true, atAnswer: true, accuracy: 5.0, sharedAccuracy: 5.0),
        (atRequest: false, atAnswer: false, accuracy: 5.0, sharedAccuracy: 2000.0),
        (atRequest: true, atAnswer: false, accuracy: 5.0, sharedAccuracy: 2000.0),
        (atRequest: false, atAnswer: true, accuracy: 5.0, sharedAccuracy: 2000.0),
        (atRequest: false, atAnswer: false, accuracy: 2500.0, sharedAccuracy: 4100.0),
        (atRequest: false, atAnswer: false, accuracy: -1.0, sharedAccuracy: -1.0),
    ])
    func `location get shares an exact fix only while precise location is on`(
        atRequest: Bool,
        atAnswer: Bool,
        accuracy: Double,
        sharedAccuracy: Double) async throws
    {
        try await TestIsolation.withUserDefaultsValues([
            locationModeKey: OpenClawLocationMode.whileUsing.rawValue,
            locationPreciseKey: atRequest,
        ]) {
            let fix = CLLocation(
                coordinate: CLLocationCoordinate2D(latitude: 48.2085, longitude: 16.3721),
                altitude: 182, horizontalAccuracy: accuracy, verticalAccuracy: 3,
                course: 90, speed: 1, timestamp: Date())
            let services = await MainActor.run {
                let services = MainActorServicesProbe()
                services.locationFix = fix
                services.onLocationRequest = { AppDefaults.standard.set(atAnswer, forKey: locationPreciseKey) }
                return services
            }
            let runtime = await MacNodeRuntime(
                desktopAvailability: services.desktopAvailability,
                makeMainActorServices: { services })

            let response = await self.invoke(
                runtime, "req-location", OpenClawLocationCommand.get.rawValue, #"{"desiredAccuracy":"precise"}"#)
            let payload = try JSONDecoder().decode(
                OpenClawLocationPayload.self,
                from: Data(#require(response.payloadJSON).utf8))

            let exact = atRequest && atAnswer
            let distance = CLLocation(latitude: payload.lat, longitude: payload.lon).distance(from: fix)
            #expect(payload.isPrecise == exact)
            #expect(payload.accuracyMeters == sharedAccuracy)
            #expect((payload.lat == 48.2085) == exact)
            #expect((payload.lon == 16.3721) == exact)
            #expect(exact || (500...1600).contains(distance))
            #expect(payload.altitudeMeters == (exact ? 182 : nil))
            #expect(payload.speedMps == (exact ? 1 : nil))
            #expect(payload.headingDeg == (exact ? 90 : nil))
        }
    }

    @Test(arguments: [
        (OpenClawCameraCommand.snap.rawValue, #"{"delayMs":"500"}"#),
        (OpenClawCameraCommand.clip.rawValue, #"{"includeAudio":"no"}"#),
        (OpenClawLocationCommand.get.rawValue, #"{"timeoutMs":"5000"}"#),
        (OpenClawScreenCommand.record.rawValue, #"{"format":"mov","fps":"x"}"#),
    ])
    func `malformed device params are rejected before permissions or capture`(
        command: String,
        paramsJSON: String) async
    {
        await TestIsolation.withUserDefaultsValues([
            cameraEnabledKey: true,
            locationModeKey: OpenClawLocationMode.always.rawValue,
        ]) {
            let services = await MainActor.run {
                let services = MainActorServicesProbe()
                services.permissionStates = [.camera: .denied, .microphone: .denied]
                return services
            }
            let runtime = await MacNodeRuntime(
                desktopAvailability: services.desktopAvailability,
                makeMainActorServices: { services })

            let response = await self.invoke(runtime, "req-malformed-params", command, paramsJSON)

            #expect(response.ok == false)
            #expect(response.error?.code == .invalidRequest)
            #expect(response.error?.message == "INVALID_REQUEST: invalid \(command) params")
            let recordingPaths = await MainActor.run { services.recordingPaths }
            #expect(recordingPaths.isEmpty)
        }
    }

    @Test func `handle invoke screen record uses injected services`() async throws {
        let services = await MainActor.run { MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let params = OpenClawScreenRecordParams(durationMs: 250)
        let response = try await invoke(
            runtime, "req-5", OpenClawScreenCommand.record.rawValue, params: params)
        #expect(response.ok == true)
        let payloadJSON = try #require(response.payloadJSON)

        struct Payload: Decodable {
            var format: String
            var base64: String
        }
        let payload = try JSONDecoder().decode(Payload.self, from: Data(payloadJSON.utf8))
        #expect(payload.format == "mp4")
        #expect(!payload.base64.isEmpty)
    }

    @Test(arguments: [
        (OpenClawScreenRecordParams(durationMs: 120_000, fps: 120), 60000, 60.0),
        (OpenClawScreenRecordParams(), 10000, 10.0),
    ])
    func `handle invoke screen record reports the duration and fps the recorder used`(
        params: OpenClawScreenRecordParams,
        durationMs: Int,
        fps: Double) async throws
    {
        let services = await MainActor.run { MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = try await invoke(
            runtime, "req-screen-record-clamped", OpenClawScreenCommand.record.rawValue, params: params)
        let payloadJSON = try #require(response.payloadJSON)

        struct Payload: Decodable {
            var durationMs: Int?
            var fps: Double?
        }
        let payload = try JSONDecoder().decode(Payload.self, from: Data(payloadJSON.utf8))
        #expect(payload.durationMs == durationMs)
        #expect(payload.fps == fps)
    }

    @Test(arguments: [19_660_800, 19_660_801])
    func `handle invoke screen record rejects recordings exceeding the frame budget`(recordingBytes: Int) async throws {
        let services = await MainActor.run {
            let services = MainActorServicesProbe()
            services.recordingBytes = recordingBytes
            return services
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = try await invoke(
            runtime,
            "req-screen-record-too-large",
            OpenClawScreenCommand.record.rawValue,
            params: OpenClawScreenRecordParams(durationMs: 60000))

        #expect(response.ok == false)
        let hasPayload = response.payloadJSON != nil
        #expect(!hasPayload)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message == "UNAVAILABLE: screen.record payload too large; reduce durationMs or fps")
        let path = try #require(await MainActor.run { services.recordingPaths.first })
        #expect(!FileManager().fileExists(atPath: path))
    }

    @Test func `handle invoke screen record accepts near-limit recordings that fit the frame`() async throws {
        let services = await MainActor.run {
            let services = MainActorServicesProbe()
            services.recordingBytes = 19_660_100
            return services
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = try await invoke(
            runtime,
            "req-screen-record-fit",
            OpenClawScreenCommand.record.rawValue,
            params: OpenClawScreenRecordParams(durationMs: 60000),
            nodeId: "node-fit")

        #expect(response.ok == true)
        let payloadJSON = try #require(response.payloadJSON)
        let projected = try MacNodeRuntime.projectedOuterFrameBytes(
            forPayloadJSON: payloadJSON,
            requestId: "req-screen-record-fit",
            nodeId: "node-fit")
        #expect(projected <= 25 * 1024 * 1024)
    }

    @Test func `handle invoke screen snapshot uses injected services`() async throws {
        let services = await MainActor.run {
            MainActorServicesProbe(
                snapshotResult: ScreenSnapshotResult(
                    data: Data("ok".utf8),
                    format: .jpeg,
                    width: 800,
                    height: 450,
                    displayFrameId: "display-frame-test"),
                snapshotInspection: { screenIndex, maxWidth, quality, _ in
                    #expect(screenIndex == 0)
                    #expect(maxWidth == 800)
                    #expect(quality == 0.5)
                })
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let params = MacNodeScreenSnapshotParams(
            screenIndex: 0,
            maxWidth: 800,
            quality: 0.5,
            format: .jpeg)
        let response = try await invoke(
            runtime, "req-screen-snapshot", OpenClawScreenCommand.snapshot.rawValue, params: params)
        #expect(response.ok == true)
        let payloadJSON = try #require(response.payloadJSON)

        struct Payload: Decodable {
            var format: String
            var base64: String
            var displayFrameId: String
            var width: Int
            var height: Int
            var capturedAtMs: Int64
        }

        let payload = try JSONDecoder().decode(Payload.self, from: Data(payloadJSON.utf8))
        #expect(payload.format == "jpeg")
        #expect(payload.base64 == Data("ok".utf8).base64EncodedString())
        #expect(payload.displayFrameId == "display-frame-test")
        #expect(payload.width == 800)
        #expect(payload.height == 450)
        #expect(payload.capturedAtMs > 0)
        let snapshotCalledAtMs = try #require(await MainActor.run { services.snapshotCalledAtMs })
        #expect(payload.capturedAtMs <= snapshotCalledAtMs)
    }

    @Test func `handle invoke screen snapshot rejects malformed params before capture`() async {
        let services = await MainActor.run { MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = await invoke(
            runtime, "req-screen-snapshot-invalid", OpenClawScreenCommand.snapshot.rawValue, #"{"screenIndex":"#)

        #expect(response.ok == false)
        #expect(response.error?.code == .invalidRequest)
        #expect(response.error?.message == "INVALID_REQUEST: invalid screen snapshot params")
        let snapshotCallCount = await MainActor.run { services.snapshotCallCount }
        #expect(snapshotCallCount == 0)
    }

    @Test func `handle invoke screen snapshot keeps nil params as defaults`() async {
        let services = await MainActor.run { MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = await invoke(
            runtime, "req-screen-snapshot-defaults", OpenClawScreenCommand.snapshot.rawValue)

        #expect(response.ok == true)
        let received = await MainActor.run { services.receivedSnapshotParams }
        #expect(received == MacNodeScreenSnapshotParams())
    }

    @Test func `handle invoke rejects computer act when control disabled`() async throws {
        let services = await MainActor.run { MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { false })

        let params = OpenClawComputerActParams(action: .leftClick, x: 5, y: 6, refWidth: 1280)
        let response = try await invoke(
            runtime, "req-computer-disabled", OpenClawComputerCommand.act.rawValue, params: params)

        #expect(response.ok == false)
        #expect(response.error?.code == .permissionMissing)
        #expect(response.error?.details?.capabilities.contains("computerControl") == true)
        let received = await MainActor.run { services.receivedParams }
        #expect(received == nil)
    }

    @Test func `handle invoke routes computer act to the injected services when enabled`() async throws {
        let services = await MainActor.run { MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true })

        let params = OpenClawComputerActParams(action: .leftClick, x: 12, y: 34, refWidth: 1280)
        let response = try await invoke(
            runtime, "req-computer-ok", OpenClawComputerCommand.act.rawValue, params: params)

        #expect(response.ok == true)
        let received = await MainActor.run { services.receivedParams }
        #expect(received?.action == .leftClick)
        #expect(received?.x == 12)
        let payloadJSON = try #require(response.payloadJSON)
        let result = try JSONDecoder().decode(OpenClawComputerActResult.self, from: Data(payloadJSON.utf8))
        #expect(result.ok == true)
        let object = try #require(JSONSerialization.jsonObject(with: Data(payloadJSON.utf8)) as? [String: Any])
        #expect(object.keys.sorted() == ["ok"])
    }

    @MainActor
    @Test func `viewer cancellation during display discovery prevents capture`() async {
        let services = MainActorServicesProbe()
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        defer { release.open() }
        services.discoverDisplay = {
            entered.open()
            await release.wait()
        }
        let runtime = MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .peekaboo })
        let parent = MacNodeDesktopParent(id: "viewer", processGeneration: UUID(), gatewayGeneration: 1)
        let capture = Task {
            await runtime.handleDesktopConsumerInvoke(
                BridgeInvokeRequest(id: "capture", command: "screen.snapshot"), parent: parent)
        }
        await entered.wait()
        capture.cancel()
        release.open()
        #expect(await !capture.value.ok)
        #expect(services.snapshotCallCount == 0)
    }

    @MainActor
    @Test func `rejected viewer captures do not exhaust desktop execution slots after unlock`() async {
        let services = MainActorServicesProbe()
        let runtime = MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .peekaboo })
        services.desktopPlatform.state = .locked
        let generation = UUID()
        for index in 0..<128 {
            var parent = MacNodeDesktopParent(
                id: "viewer-\(index)",
                processGeneration: generation,
                gatewayGeneration: 1)
            let id = UUID().uuidString
            let capture = BridgeInvokeRequest(
                id: "capture", command: "screen.snapshot", paramsJSON: "{\"executionId\":\"\(id)\"}")
            let rejected = await runtime.handleDesktopConsumerInvoke(capture, parent: parent)
            #expect(rejected.error?.code == .desktopLocked)
            parent.admissionSettled = true
            let close = BridgeInvokeRequest(
                id: "close",
                command: "computer.act",
                paramsJSON: "{\"executionId\":\"\(id)\",\"action\":\"__close_execution\"}")
            #expect(await runtime.handleDesktopConsumerInvoke(close, parent: parent).ok)
        }
        services.desktopPlatform.state = .unlocked
        #expect(await self.invoke(runtime, "after-unlock", "screen.snapshot").ok)
        #expect(services.snapshotCallCount == 1)
    }

    @MainActor
    @Test func `Peekaboo viewer input keeps its acknowledgement when Computer Control is disabled`() async {
        let enabled = Mutex(true)
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        defer { release.open() }
        let services = MainActorServicesProbe(performEnteredGate: entered, allowPerformGate: release)
        let runtime = MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { enabled.withLock { $0 } },
            computerControlProvider: { .peekaboo })
        let parent = MacNodeDesktopParent(id: "viewer", processGeneration: UUID(), gatewayGeneration: 1)
        let request = BridgeInvokeRequest(
            id: "viewer-click", command: "computer.act",
            paramsJSON: #"{"action":"left_click","x":2,"y":3,"refWidth":10}"#)
        let pending = Task { await runtime.handleDesktopConsumerInvoke(request, parent: parent) }
        await entered.wait()
        enabled.withLock { $0 = false }
        release.open()

        let response = await pending.value
        #expect(response.ok)
        #expect(response.payloadJSON == #"{"ok":true}"#)
        let denied = await runtime.handleDesktopConsumerInvoke(request, parent: parent)
        #expect(denied.error?.code == .permissionMissing)
        #expect(services.performCallCount == 1)
    }

    @MainActor
    @Test func `Peekaboo viewer snapshots require live Computer Control without changing standalone screenshots`() async {
        let enabled = Mutex(false)
        var revokeDuringCapture = false
        let services = MainActorServicesProbe(snapshotInspection: { _, _, _, _ in
            if revokeDuringCapture { enabled.withLock { $0 = false } }
        })
        let runtime = MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { enabled.withLock { $0 } },
            computerControlProvider: { .peekaboo })
        let parent = MacNodeDesktopParent(id: "viewer", processGeneration: UUID(), gatewayGeneration: 1)
        let request = BridgeInvokeRequest(id: "viewer-capture", command: "screen.snapshot")

        let denied = await runtime.handleDesktopConsumerInvoke(request, parent: parent)
        #expect(denied.error?.details?.capabilities.contains("computerControl") == true)
        #expect(services.snapshotCallCount == 0)
        #expect(await self.invoke(runtime, "standalone", "screen.snapshot").ok)
        #expect(services.snapshotCallCount == 1)

        enabled.withLock { $0 = true }
        services.afterPermissionCheck = { enabled.withLock { $0 = false } }
        let retired = await runtime.handleDesktopConsumerInvoke(request, parent: parent)
        #expect(retired.error?.code == .permissionMissing)
        #expect(services.snapshotCallCount == 1)

        services.afterPermissionCheck = nil
        enabled.withLock { $0 = true }
        #expect(await runtime.handleDesktopConsumerInvoke(request, parent: parent).ok)
        revokeDuringCapture = true
        let revoked = await runtime.handleDesktopConsumerInvoke(request, parent: parent)
        #expect(revoked.error?.code == .permissionMissing)
        #expect(revoked.payloadJSON == nil)
        #expect(services.snapshotCallCount == 3)
    }

    @MainActor
    @Test(arguments: ["click", "refused", "capture"])
    func `viewer lock after CUA dispatch preserves only a confirmed input receipt`(_ scenario: String) async {
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        defer { release.open() }
        let services = MainActorServicesProbe()
        let worker = ComputerProviderWorkerProbe(
            commands: ["screen.snapshot", "computer.act"], invokeEntered: entered, releaseInvoke: release,
            payloadJSON: scenario == "refused" ? #"{"ok":false}"# : #"{"ok":true,"details":{"private":true}}"#)
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true }, computerControlProvider: { .cua })
        let parent = MacNodeDesktopParent(id: "viewer", processGeneration: UUID(), gatewayGeneration: 1)
        let request = BridgeInvokeRequest(
            id: "pending", command: scenario == "capture" ? "screen.snapshot" : "computer.act",
            paramsJSON: scenario == "capture" ? "{}" : #"{"action":"left_click","x":2,"y":3,"refWidth":10}"#)
        let pending = Task { await runtime.handleDesktopConsumerInvoke(request, parent: parent) }
        await entered.wait()
        services.desktopPlatform.state = .locked
        release.open()
        let response = await pending.value
        #expect(response.ok == (scenario == "click"))
        #expect(response.payloadJSON == (scenario == "click" ? #"{"ok":true}"# : nil))
        #expect(services.desktopPlatform.assertions.isEmpty)
        let denied = await runtime.handleDesktopConsumerInvoke(request, parent: parent)
        #expect(denied.error?.code == .desktopLocked)
        #expect(await worker.consumerRequests.count == 1)
    }

    @MainActor
    @Test func `private CUA desktop uses the guarded consumer while agent commands retain their owner`() async {
        let worker = ComputerProviderWorkerProbe(commands: ["screen.snapshot", "computer.act"])
        let services = MainActorServicesProbe()
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true }, computerControlProvider: { .cua })
        let parent = MacNodeDesktopParent(id: "viewer", processGeneration: UUID(), gatewayGeneration: 1)
        let request = BridgeInvokeRequest(
            id: "viewer-capture",
            command: "screen.snapshot",
            paramsJSON: #"{"executionId":"11111111-1111-4111-8111-111111111111"}"#)
        #expect(await self.invoke(runtime, "agent-capture", "screen.snapshot").ok)
        #expect(await runtime.handleDesktopConsumerInvoke(request, parent: parent).ok)
        #expect(await worker.consumerRequests.map(\.command) == ["screen.snapshot"])
        #expect(await worker.invokedCommands == ["screen.snapshot"])
        #expect(services.snapshotCallCount == 0)
        let close = BridgeInvokeRequest(
            id: "viewer-close",
            command: "computer.act",
            paramsJSON: #"{"executionId":"11111111-1111-4111-8111-111111111111","action":"__close_execution"}"#)
        #expect(await runtime.handleDesktopConsumerInvoke(close, parent: parent).ok)
        #expect(await worker.consumerRequests.map(\.command) == ["screen.snapshot", "computer.act"])
        #expect(await self.invoke(runtime, "agent-still-active", "screen.snapshot").ok)
        #expect(await worker.invokedCommands == ["screen.snapshot", "screen.snapshot"])

        services.permissionStates = [.screenRecording: .denied]
        let denied = BridgeInvokeRequest(id: "denied", command: "screen.snapshot")
        #expect(await !(runtime.handleDesktopConsumerInvoke(denied, parent: parent)).ok)
        #expect(await worker.consumerRequests.count == 2)
        services.permissionStates = [:]
        services.desktopPlatform.state = .locked
        #expect(await !(runtime.handleDesktopConsumerInvoke(denied, parent: parent)).ok)
        #expect(await worker.consumerRequests.count == 2)
    }

    @Test func `provider selection owns both snapshot and action without cross-provider fallback`() async throws {
        let commands: Set<String> = [OpenClawScreenCommand.snapshot.rawValue, OpenClawComputerCommand.act.rawValue]
        let cuaWorker = ComputerProviderWorkerProbe(commands: commands)
        let cuaServices = await MainActor.run { MainActorServicesProbe() }
        let cuaRuntime = await MacNodeRuntime(
            nodeHostWorker: cuaWorker,
            desktopAvailability: cuaServices.desktopAvailability,
            makeMainActorServices: { cuaServices },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        let action = OpenClawComputerActParams(action: .leftClick, x: 12, y: 34, refWidth: 1280)

        #expect(await (self.invoke(
            cuaRuntime,
            "cua-snapshot",
            OpenClawScreenCommand.snapshot.rawValue)).ok)
        #expect(try await (self.invoke(
            cuaRuntime,
            "cua-action",
            OpenClawComputerCommand.act.rawValue,
            params: action)).ok)
        #expect(await cuaWorker.invokedCommands == [
            OpenClawScreenCommand.snapshot.rawValue,
            OpenClawComputerCommand.act.rawValue,
        ])
        #expect(await MainActor.run { cuaServices.snapshotCallCount == 0 && cuaServices.performCallCount == 0 })

        let peekabooWorker = ComputerProviderWorkerProbe(commands: commands)
        let peekabooServices = await MainActor.run { MainActorServicesProbe() }
        let peekabooRuntime = await MacNodeRuntime(
            nodeHostWorker: peekabooWorker,
            desktopAvailability: peekabooServices.desktopAvailability,
            makeMainActorServices: { peekabooServices },
            computerControlEnabled: { true },
            computerControlProvider: { .peekaboo })
        #expect(await (self.invoke(
            peekabooRuntime,
            "peekaboo-snapshot",
            OpenClawScreenCommand.snapshot.rawValue)).ok)
        #expect(try await (self.invoke(
            peekabooRuntime,
            "peekaboo-action",
            OpenClawComputerCommand.act.rawValue,
            params: action)).ok)
        #expect(await peekabooWorker.invokedCommands.isEmpty)
        #expect(await MainActor.run {
            peekabooServices.snapshotCallCount == 1 && peekabooServices.performCallCount == 1
        })

        let unavailableWorker = ComputerProviderWorkerProbe(commands: [])
        let unavailableServices = await MainActor.run { MainActorServicesProbe() }
        let unavailableRuntime = await MacNodeRuntime(
            nodeHostWorker: unavailableWorker,
            desktopAvailability: unavailableServices.desktopAvailability,
            makeMainActorServices: { unavailableServices },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        let unavailable = await invoke(
            unavailableRuntime,
            "cua-unavailable",
            OpenClawScreenCommand.snapshot.rawValue)
        #expect(!unavailable.ok)
        #expect(await MainActor.run { unavailableServices.snapshotCallCount == 0 })
    }
}

extension MacNodeRuntimeTests {
    @Test(arguments: [MacDesktopAvailabilityCoordinator.State.locked, .unknown])
    @MainActor
    func `registered Computer capture refuses an unavailable desktop before CUA dispatch`(
        _ state: MacDesktopAvailabilityCoordinator.State) async
    {
        let services = MainActorServicesProbe()
        services.desktopPlatform.state = state
        let worker = ComputerProviderWorkerProbe(commands: ["screen.snapshot", "computer.act"])
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        let response = await self.invoke(
            runtime,
            "desktop-unavailable",
            "screen.snapshot",
            #"{"executionId":"11111111-1111-4111-8111-111111111111"}"#)
        #expect(!response.ok)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message.contains(state == .locked ? "DESKTOP_LOCKED" : "DESKTOP_UNKNOWN") == true)
        #expect(await worker.invokedCommands.isEmpty)
        #expect(services.desktopPlatform.assertions.isEmpty)
    }

    @MainActor
    @Test func `registered background Computer execution keeps one assertion until its exact close`() async {
        let services = MainActorServicesProbe()
        let worker = ComputerProviderWorkerProbe(commands: ["screen.snapshot", "computer.act"])
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        let execution = "11111111-1111-4111-8111-111111111111"
        let first = await self.invoke(
            runtime,
            "background",
            "computer.act",
            "{\"executionId\":\"\(execution)\",\"action\":\"get_window_state\",\"delivery\":\"background\"}")
        #expect(first.ok)
        #expect(services.desktopPlatform.assertions.count == 1)
        let second = await self.invoke(
            runtime, "snapshot", "screen.snapshot", "{\"executionId\":\"\(execution)\"}")
        #expect(second.ok)
        #expect(services.desktopPlatform.assertions.count == 1)
        let closed = await self.invoke(
            runtime,
            "close",
            "computer.act",
            "{\"executionId\":\"\(execution)\",\"action\":\"__close_execution\",\"reason\":\"cancellation\"}")
        #expect(closed.ok)
        #expect(services.desktopPlatform.assertions.isEmpty)
    }

    @MainActor
    @Test func `exact execution close retires a Computer request waiting for worker availability`() async {
        let services = MainActorServicesProbe()
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        defer { release.open() }
        let worker = ComputerProviderWorkerProbe(
            commands: ["screen.snapshot", "computer.act"], supportsEntered: entered, releaseSupports: release)
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        let pending = Task {
            await self.invoke(
                runtime,
                "pending",
                "screen.snapshot",
                #"{"executionId":"11111111-1111-4111-8111-111111111111"}"#)
        }
        await entered.wait()
        #expect(services.desktopPlatform.assertions.count == 1)
        let closed = await self.invoke(
            runtime,
            "close",
            "computer.act",
            #"{"executionId":"11111111-1111-4111-8111-111111111111","action":"__close_execution"}"#)
        #expect(closed.ok)
        #expect(services.desktopPlatform.assertions.isEmpty)
        release.open()
        let result = await pending.value
        #expect(!result.ok)
        #expect(result.error?.message.contains("COMPUTER_EXECUTION_CLOSED") == true)
        #expect(await worker.invokedCommands == ["computer.act"])
    }

    @MainActor
    @Test func `cancelling one registered invocation preserves its Computer execution assertion`() async {
        let services = MainActorServicesProbe()
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        defer { release.open() }
        let worker = ComputerProviderWorkerProbe(
            commands: ["screen.snapshot", "computer.act"], supportsEntered: entered, releaseSupports: release)
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        let params = #"{"executionId":"11111111-1111-4111-8111-111111111111"}"#
        let pending = Task { await self.invoke(runtime, "cancel-one", "screen.snapshot", params) }
        await entered.wait()
        pending.cancel()
        release.open()
        #expect(await !(pending.value).ok)
        #expect(services.desktopPlatform.assertions.count == 1)
        #expect(await self.invoke(runtime, "next-call", "screen.snapshot", params).ok)
        #expect(services.desktopPlatform.assertions.count == 1)
        let close = await self.invoke(
            runtime,
            "close",
            "computer.act",
            #"{"executionId":"11111111-1111-4111-8111-111111111111","action":"__close_execution","# +
                #""reason":"cancellation"}"#)
        #expect(close.ok)
        #expect(services.desktopPlatform.assertions.isEmpty)
    }

    @MainActor
    @Test func `manual lock cancels a registered one shot capture without an execution ID`() async {
        let services = MainActorServicesProbe()
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        defer { release.open() }
        let worker = ComputerProviderWorkerProbe(
            commands: ["screen.snapshot", "computer.act"], invokeEntered: entered, releaseInvoke: release)
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        let desktop = services.desktopAvailability
        var revoked: [MacDesktopAvailabilityCoordinator.Permit] = []
        desktop.onExecutionsRevoked = { permits, _ in revoked.append(contentsOf: permits) }
        let capture = Task { await self.invoke(runtime, "one-shot", "screen.snapshot") }
        await entered.wait()
        services.desktopPlatform.state = .locked
        desktop.refresh()
        await runtime.revokeDesktopExecutions(revoked, reason: "desktop-locked")
        #expect(await worker.cancelledRequests == ["one-shot"])
        #expect(services.desktopPlatform.assertions.isEmpty)
        release.open()
        #expect(await !(capture.value).ok)
    }

    @MainActor
    @Test func `unknown execution close preserves another native execution and fences late admission`() async {
        let services = MainActorServicesProbe()
        let runtime = MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .peekaboo })
        let active = #"{"executionId":"11111111-1111-4111-8111-111111111111","# +
            #""action":"left_click","x":2,"y":3,"refWidth":10}"#
        #expect(await self.invoke(runtime, "active", "computer.act", active).ok)
        let close = await self.invoke(
            runtime,
            "unrelated-close",
            "computer.act",
            #"{"executionId":"22222222-2222-4222-8222-222222222222","action":"__close_execution"}"#)
        #expect(close.ok)
        #expect(services.releaseCallCount == 0)
        #expect(services.desktopPlatform.assertions.count == 1)
        #expect(await self.invoke(runtime, "active-again", "computer.act", active).ok)
        let late = await self.invoke(
            runtime,
            "late",
            "screen.snapshot",
            #"{"executionId":"22222222-2222-4222-8222-222222222222"}"#)
        #expect(!late.ok)
        #expect(late.error?.message.contains("COMPUTER_EXECUTION_CLOSED") == true)
        #expect(services.performCallCount == 2)
    }

    @MainActor
    @Test func `registered native execution does not resume after manual lock and unlock`() async {
        let services = MainActorServicesProbe()
        let runtime = MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .peekaboo })
        let request = #"{"executionId":"11111111-1111-4111-8111-111111111111","# +
            #""action":"left_click","x":2,"y":3,"refWidth":10}"#
        #expect(await self.invoke(runtime, "first", "computer.act", request).ok)
        services.desktopPlatform.state = .locked
        services.desktopAvailability.refresh()
        services.desktopPlatform.state = .unlocked
        services.desktopAvailability.refresh()
        let resumed = await self.invoke(runtime, "resumed", "computer.act", request)
        #expect(!resumed.ok)
        #expect(resumed.error?.message.contains("COMPUTER_EXECUTION_CLOSED") == true)
        #expect(services.performCallCount == 1)
        let close = await self.invoke(
            runtime,
            "close",
            "computer.act",
            #"{"executionId":"11111111-1111-4111-8111-111111111111","action":"__close_execution"}"#)
        #expect(close.ok)
        #expect(services.desktopPlatform.assertions.isEmpty)
    }

    @Test func `concurrent invokes share one main actor services initialization`() async throws {
        let services = await MainActor.run { MainActorServicesProbe() }
        let factoryGate = AsyncTestGate()
        defer { factoryGate.open() }
        let factoryCalls = LockedCounter()
        let secondAdmission = AsyncTestGate()
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: {
                factoryCalls.increment()
                await factoryGate.wait()
                return services
            },
            computerControlEnabled: { true },
            computerControlProvider: { .peekaboo })
        let params = OpenClawComputerActParams(action: .leftClick, x: 12, y: 34, refWidth: 1280)
        let json = try String(data: JSONEncoder().encode(params), encoding: .utf8)

        let first = Task {
            await self.invoke(runtime, "req-computer-single-flight-1", OpenClawComputerCommand.act.rawValue, json)
        }
        try #require(try await waitForCount(1, counter: factoryCalls, "services factory call"))
        await MainActor.run {
            services.desktopPlatform.onConsoleStateRead = { secondAdmission.open() }
        }
        let second = Task {
            await self.invoke(runtime, "req-computer-single-flight-2", OpenClawComputerCommand.act.rawValue, json)
        }
        try await secondAdmission.wait("second desktop admission")
        // Permission evaluation runs after service initialization; observe desktop admission instead.
        await runtime.updateMainSessionKey("single-flight-barrier")

        #expect(factoryCalls.value() == 1)
        factoryGate.open()
        let firstResponse = await first.value
        let secondResponse = await second.value
        #expect(firstResponse.ok)
        #expect(secondResponse.ok)
        #expect(factoryCalls.value() == 1)
    }

    @MainActor
    @Test(arguments: [MacDesktopAvailabilityCoordinator.State.locked, .unknown])
    func `desktop transition retires an invoke awaiting native service initialization`(
        _ unavailable: MacDesktopAvailabilityCoordinator.State) async
    {
        let services = MainActorServicesProbe()
        let factoryEntered = AsyncTestGate()
        let factoryRelease = AsyncTestGate()
        defer { factoryRelease.open() }
        let runtime = MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: {
                factoryEntered.open()
                await factoryRelease.wait()
                return services
            },
            computerControlEnabled: { true },
            computerControlProvider: { .peekaboo })
        let pending = Task {
            await self.invoke(
                runtime,
                "before-lock",
                "computer.act",
                #"{"executionId":"11111111-1111-4111-8111-111111111111","# +
                    #""action":"left_click","x":2,"y":3,"refWidth":10}"#)
        }
        await factoryEntered.wait()
        services.desktopPlatform.state = unavailable
        services.desktopAvailability.refresh()
        services.desktopPlatform.state = .unlocked
        services.desktopAvailability.refresh()
        factoryRelease.open()
        let response = await pending.value
        #expect(!response.ok)
        #expect(response.error?.message.contains("COMPUTER_EXECUTION_CLOSED") == true)
        #expect(services.performCallCount == 0)
        #expect(services.desktopPlatform.assertions.isEmpty)
    }

    @MainActor
    @Test func `retired route cleanup closes the old worker execution and preserves a new execution`() async {
        let services = MainActorServicesProbe()
        let worker = ComputerProviderWorkerProbe(commands: ["screen.snapshot", "computer.act"])
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })
        var revoked: [MacDesktopAvailabilityCoordinator.Permit] = []
        services.desktopAvailability.onExecutionsRevoked = { permits, _ in revoked.append(contentsOf: permits) }
        #expect(await self.invoke(
            runtime,
            "old",
            "screen.snapshot",
            #"{"executionId":"11111111-1111-4111-8111-111111111111"}"#).ok)
        services.desktopAvailability.revoke(generation: 1, reason: "disconnect")
        services.desktopAvailability.setRoute(generation: 2, connected: true, hostingEnabled: false)
        #expect(await self.invoke(
            runtime,
            "new",
            "screen.snapshot",
            #"{"executionId":"22222222-2222-4222-8222-222222222222"}"#).ok)
        await runtime.revokeDesktopExecutions(revoked, reason: "disconnect")
        #expect(await worker.invokedCommands == ["screen.snapshot", "screen.snapshot", "computer.act"])
        #expect(services.releasedExecutionScopes == revoked.map(\.inputScopeId))
        #expect(services.releaseCallCount == 0)
        #expect(services.desktopPlatform.assertions.count == 1)
    }

    @Test func `lifecycle release invalidates first invoke awaiting service initialization`() async throws {
        let services = await MainActor.run { MainActorServicesProbe() }
        let factoryGate = AsyncTestGate()
        defer { factoryGate.open() }
        let factoryCalls = LockedCounter()
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: {
                factoryCalls.increment()
                await factoryGate.wait()
                return services
            },
            computerControlEnabled: { true })
        let params = OpenClawComputerActParams(action: .leftMouseDown, x: 12, y: 34, refWidth: 1280)
        let json = try String(data: JSONEncoder().encode(params), encoding: .utf8)
        let invoke = Task {
            await self.invoke(runtime, "req-computer-release-during-init", OpenClawComputerCommand.act.rawValue, json)
        }
        try #require(try await waitForCount(1, counter: factoryCalls, "services factory call"))

        await runtime.releaseHeldComputerInput()
        factoryGate.open()
        let response = await invoke.value
        let counts = await MainActor.run {
            (perform: services.performCallCount, release: services.releaseCallCount)
        }

        #expect(!response.ok)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message == "UNAVAILABLE: computer control lifecycle changed")
        #expect(counts.perform == 0)
        #expect(counts.release == 0)
    }

    @Test func `lifecycle release after runtime admission invalidates service execution`() async throws {
        let performEntered = AsyncTestGate()
        let allowPerform = AsyncTestGate()
        defer {
            performEntered.open()
            allowPerform.open()
        }
        let services = await MainActor.run {
            MainActorServicesProbe(
                performEnteredGate: performEntered,
                allowPerformGate: allowPerform)
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true })
        let params = OpenClawComputerActParams(action: .leftMouseDown, x: 12, y: 34, refWidth: 1280)
        let json = try String(data: JSONEncoder().encode(params), encoding: .utf8)
        let invoke = Task {
            await self.invoke(
                runtime,
                "req-computer-release-after-admission",
                OpenClawComputerCommand.act.rawValue,
                json)
        }
        await performEntered.wait()

        await runtime.releaseHeldComputerInput()
        allowPerform.open()
        let response = await invoke.value
        let generations = await MainActor.run {
            (
                perform: services.receivedLifecycleGenerations,
                release: services.receivedReleaseGenerations)
        }

        #expect(!response.ok)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message.contains("COMPUTER_STALE_OBSERVATION") == true)
        #expect(generations.perform == [0])
        #expect(generations.release == [1])
    }

    @Test func `handle invoke preserves a late accessibility denial as typed permission missing`() async throws {
        let services = await MainActor.run {
            MainActorServicesProbe(actError: ComputerActionService.ComputerActionError.accessibilityNotTrusted)
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true })

        let params = OpenClawComputerActParams(action: .leftClick, x: 1, y: 1, refWidth: 1280)
        let response = try await invoke(
            runtime, "req-computer-ax", OpenClawComputerCommand.act.rawValue, params: params)

        #expect(response.ok == false)
        #expect(response.error?.code == .permissionMissing)
        #expect(response.error?.details == .init(capabilities: ["accessibility"], state: .notDetermined))
    }

    @Test func `handle invoke rejects malformed computer act params`() async {
        let services = await MainActor.run { MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true })

        let response = await invoke(
            runtime, "req-computer-bad", OpenClawComputerCommand.act.rawValue, #"{"action":"#)

        #expect(response.ok == false)
        #expect(response.error?.code == .invalidRequest)
        #expect(response.error?.message == "INVALID_REQUEST: invalid computer.act params")
    }

    @Test func `handle invoke screen snapshot sanitizes capture failures`() async {
        struct SensitiveError: LocalizedError {
            let detail: String
            var errorDescription: String? {
                self.detail
            }
        }

        let services = await MainActor.run {
            MainActorServicesProbe(snapshotError: SensitiveError(detail: "TCC_DENIED display-id=ABC123"))
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = await invoke(
            runtime, "req-screen-snapshot-error", OpenClawScreenCommand.snapshot.rawValue)

        #expect(response.ok == false)
        #expect(response.error?.code == .unavailable)
        #expect(response.error?.message == "UNAVAILABLE: screen snapshot failed")
    }

    @Test func `handle invoke screen snapshot reports validation failures as invalid request`() async {
        let invalidIndexServices = await MainActor.run {
            MainActorServicesProbe(
                snapshotError: ScreenSnapshotService.ScreenSnapshotError.invalidScreenIndex(4))
        }
        let invalidIndexRuntime = await MacNodeRuntime(
            desktopAvailability: invalidIndexServices.desktopAvailability,
            makeMainActorServices: { invalidIndexServices })
        let invalidIndexResponse = await invoke(
            invalidIndexRuntime, "req-screen-snapshot-bad-index", OpenClawScreenCommand.snapshot.rawValue)

        #expect(invalidIndexResponse.ok == false)
        #expect(invalidIndexResponse.error?.code == .invalidRequest)
        #expect(invalidIndexResponse.error?.message == "INVALID_REQUEST: invalid screen index 4")

        let noDisplaysServices = await MainActor.run {
            MainActorServicesProbe(snapshotError: ScreenSnapshotService.ScreenSnapshotError.noDisplays)
        }
        let noDisplaysRuntime = await MacNodeRuntime(
            desktopAvailability: noDisplaysServices.desktopAvailability,
            makeMainActorServices: { noDisplaysServices })
        let noDisplaysResponse = await invoke(
            noDisplaysRuntime, "req-screen-snapshot-no-displays", OpenClawScreenCommand.snapshot.rawValue)

        #expect(noDisplaysResponse.ok == false)
        #expect(noDisplaysResponse.error?.code == .invalidRequest)
        #expect(
            noDisplaysResponse.error?.message ==
                "INVALID_REQUEST: no displays available for screen snapshot")
    }

    @Test func `handle invoke screen snapshot rejects raw payloads above base64 ceiling`() async {
        let payloadSize = 19_660_801
        let services = await MainActor.run {
            MainActorServicesProbe(snapshotResult: ScreenSnapshotResult(
                data: Data(repeating: 0x41, count: payloadSize),
                format: .jpeg,
                width: 4000,
                height: 3000,
                displayFrameId: "display-frame-test"))
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = await invoke(
            runtime, "req-screen-snapshot-too-large", OpenClawScreenCommand.snapshot.rawValue)

        #expect(response.ok == false)
        #expect(response.payloadJSON == nil)
        #expect(response.error?.code == .unavailable)
        #expect(
            response.error?.message ==
                "UNAVAILABLE: screen snapshot payload too large; reduce maxWidth or use jpeg")
    }

    @Test func `handle invoke screen snapshot rejects escaped oversized outer frames`() async {
        let payloadSize = 12 * 1024 * 1024
        let services = await MainActor.run {
            MainActorServicesProbe(snapshotResult: ScreenSnapshotResult(
                data: Data(repeating: 0xFF, count: payloadSize),
                format: .png,
                width: 4000,
                height: 3000,
                displayFrameId: "display-frame-test"))
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = await invoke(
            runtime,
            "req-screen-snapshot-slash-heavy",
            OpenClawScreenCommand.snapshot.rawValue,
            nodeId: "node-slash-heavy")

        #expect(response.ok == false)
        #expect(response.error?.code == .unavailable)
        #expect(
            response.error?.message ==
                "UNAVAILABLE: screen snapshot payload too large; reduce maxWidth or use jpeg")
    }

    @Test func `handle invoke screen snapshot accepts near-limit frames that fit`() async throws {
        let payloadSize = 19_660_100
        let services = await MainActor.run {
            MainActorServicesProbe(snapshotResult: ScreenSnapshotResult(
                data: Data(repeating: 0x00, count: payloadSize),
                format: .jpeg,
                width: 4000,
                height: 3000,
                displayFrameId: "display-frame-test"))
        }
        let runtime = await MacNodeRuntime(
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services })

        let response = await invoke(
            runtime, "req-fit", OpenClawScreenCommand.snapshot.rawValue, nodeId: "node-fit")

        #expect(response.ok == true)
        let payloadJSON = try #require(response.payloadJSON)
        let projected = try MacNodeRuntime.projectedOuterFrameBytes(
            forPayloadJSON: payloadJSON,
            requestId: "req-fit",
            nodeId: "node-fit")
        #expect(projected < 25 * 1024 * 1024)
    }

    @Test func `projected outer frame bytes accounts for dynamic node id escaping`() throws {
        let inner = "{\"format\":\"png\",\"note\":\"\u{0001}\u{0002}\n\t\\\"raw\\\"\"," +
            "\"width\":1,\"height\":1,\"capturedAtMs\":0}"
        let projected = try MacNodeRuntime.projectedOuterFrameBytes(
            forPayloadJSON: inner,
            requestId: "req-control",
            nodeId: "node-\u{0001}\u{0002}\u{0003}\n\t-id")

        struct Frame: Encodable {
            let type = "req"
            let id = "00000000-0000-0000-0000-000000000000"
            let method = "node.invoke.result"
            let params: Params

            struct Params: Encodable {
                let id: String
                let nodeId: String
                let ok: Bool
                let payloadJSON: String
            }
        }
        let serialized = try JSONEncoder().encode(Frame(params: Frame.Params(
            id: "req-control",
            nodeId: "node-\u{0001}\u{0002}\u{0003}\n\t-id",
            ok: true,
            payloadJSON: inner)))

        #expect(projected == serialized.count)

        let controlHeavyNodeId = String(repeating: "\u{0001}", count: 5 * 1024 * 1024)
        let controlHeavyProjection = try MacNodeRuntime.projectedOuterFrameBytes(
            forPayloadJSON: "{}",
            requestId: "req-control",
            nodeId: controlHeavyNodeId)
        #expect(controlHeavyProjection > 25 * 1024 * 1024)
    }
}
