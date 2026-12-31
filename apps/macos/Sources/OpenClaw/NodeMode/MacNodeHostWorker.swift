import ConcurrencyExtras
import CoreFoundation
import Darwin
import Foundation
import OpenClawIPC
import OpenClawKit
import OpenClawProtocol
import OSLog
import Subprocess

extension Notification.Name {
    static let openclawNodeHostManifestChanged = Notification.Name("openclaw.node-host-worker.manifest-changed")
    static let openclawNodeHostHostingChanged = Notification.Name("openclaw.node-host-worker.hosting-changed")
    static let openclawNodeHostWorkerFailed = Notification.Name("openclaw.node-host-worker.failed")
    static let openclawNodeHostWorkerRetryExhausted = Notification.Name(
        "openclaw.node-host-worker.retry-exhausted")
}

struct MacNodeHostManifest: Equatable, Sendable {
    let version: String
    let caps: [String]
    let commands: [String]
    let computerUse: AnyCodable?
    let pathEnv: String

    init(
        version: String,
        caps: [String],
        commands: [String],
        computerUse: AnyCodable? = nil,
        pathEnv: String)
    {
        self.version = version
        self.caps = caps
        self.commands = commands
        self.computerUse = computerUse
        self.pathEnv = pathEnv
    }
}

struct MacNodeHostWorkerLaunch: Equatable, Sendable {
    let command: [String]
    let currentDirectoryURL: URL?
    let environment: [String: String]
    let configurationGeneration: UInt64

    init(
        command: [String],
        currentDirectoryURL: URL? = nil,
        environment: [String: String] = [:],
        configurationGeneration: UInt64 = 0)
    {
        self.command = command
        self.currentDirectoryURL = currentDirectoryURL
        self.environment = environment
        self.configurationGeneration = configurationGeneration
    }
}

struct MacNodeDesktopParent: Sendable {
    let id: String
    let processGeneration: UUID
    let gatewayGeneration: UInt64
    var admissionSettled = false
}

protocol MacNodeHostWorking: Sendable {
    func start(launch: MacNodeHostWorkerLaunch) async throws -> MacNodeHostManifest
    func supports(_ command: String) async -> Bool
    func invoke(_ request: BridgeInvokeRequest) async -> BridgeInvokeResponse
    func invokeDesktopConsumer(_ request: BridgeInvokeRequest, parent: MacNodeDesktopParent) async
        -> BridgeInvokeResponse
    func handleInput(invokeId: String, seq: Int, payloadJSON: String) async
    func cancel(invokeId: String) async
    func setRoute(_ route: GatewayNodeSessionRoute?, authorityGeneration: UInt64) async -> Bool
    func gatewayConnected(ifCurrentRoute route: GatewayNodeSessionRoute) async

    func stop() async
}

extension MacNodeHostWorking {
    func invokeDesktopConsumer(
        _ request: BridgeInvokeRequest,
        parent _: MacNodeDesktopParent) async -> BridgeInvokeResponse
    {
        BridgeInvokeResponse(
            id: request.id,
            ok: false,
            error: OpenClawNodeError(
                code: .unavailable,
                message: "UNAVAILABLE: native desktop consumer unavailable"))
    }
}

/// Runs the canonical TypeScript node-host runtime as an app-owned JSONL worker.
/// The worker never connects to Gateway; this app remains the sole node identity
/// and keeps TCC-sensitive execution behind the native exec-host socket.
final class MacNodeHostWorker: MacNodeHostWorking, @unchecked Sendable {
    nonisolated static let defaultStartupTimeout: TimeInterval = 300
    private static let maxPendingInvokeControlIDs = 32
    private static let maxPendingInvokeControlsPerID = 64

    private enum PendingInvokeControl: Sendable {
        case input(seq: Int, payloadJSON: String)
        case cancel
    }

    private struct PendingInvoke: Sendable {
        let request: BridgeInvokeRequest
        let cancellationState: LockIsolated<Bool>
        let processGeneration: UUID
        let gatewayGeneration: UInt64
        let continuation: CheckedContinuation<BridgeInvokeResponse, Never>
    }

    enum WorkerError: LocalizedError {
        case unavailable(reason: String, diagnostic: String? = nil)

        var errorDescription: String? {
            switch self {
            case let .unavailable(reason, diagnostic):
                diagnostic?
                    .split(separator: "\n", omittingEmptySubsequences: true)
                    .first
                    .map { "\(reason): \($0)" } ?? reason
            }
        }
    }

    private let logger = Logger(subsystem: "ai.openclaw", category: "node-host-worker")
    private let queue = DispatchQueue(label: "ai.openclaw.node-host-worker")
    private let writerQueue = DispatchQueue(label: "ai.openclaw.node-host-worker.writer")
    private let session: GatewayNodeSession
    private let startupTimeout: TimeInterval
    private let onUnexpectedExit: @Sendable (UInt64) -> Void
    private var process: ManagedProcess?
    private var processCleanupTask: Task<Void, Never>?
    private var stdinPipe: Pipe?
    private var readers: [PipeReadStream] = []
    private var processGeneration: UUID?
    private var launchedWorker: MacNodeHostWorkerLaunch?
    private var stdoutBuffer = Data()
    // Bounded head of worker stderr. CLI startup failures print their cause
    // first; without this the operator-visible error is just "exited(1)".
    private var stderrCapture = PipeTextCapture(characterLimit: 700, retention: .head)
    private var manifest: MacNodeHostManifest?
    private var workerHostingEnabled = false
    private var route: GatewayNodeSessionRoute?
    private var routeAuthorityGeneration: UInt64 = 0
    private var startContinuation: CheckedContinuation<MacNodeHostManifest, Error>?
    private var pendingInvokes: [String: PendingInvoke] = [:]
    private var nativeDesktopHandler: (@Sendable (MacNodeDesktopParent, BridgeInvokeRequest) async
        -> BridgeInvokeResponse)?
    private var nativeDesktopExecutions: [String: (id: String, parent: MacNodeDesktopParent)] = [:]
    private var nativeDesktopTasks: [String: [String: Task<Void, Never>]] = [:]

    func setNativeDesktopHandler(
        _ handler: @escaping @Sendable (MacNodeDesktopParent, BridgeInvokeRequest) async -> BridgeInvokeResponse)
    {
        self.queue.sync { self.nativeDesktopHandler = handler }
    }

    private var pendingInvokeControls: [String: [PendingInvokeControl]] = [:]
    private var pendingInvokeControlOrder: [String] = []
    private var startTimer: DispatchSourceTimer?
    private var eventDeliveryTask: Task<Void, Never>?
    private var runnerInventoryRefreshTask: Task<Void, Never>?
    private var gatewayGeneration: UInt64 = 0

    init(
        session: GatewayNodeSession,
        startupTimeout: TimeInterval = MacNodeHostWorker.defaultStartupTimeout,
        onUnexpectedExit: @escaping @Sendable (UInt64) -> Void = { _ in })
    {
        self.session = session
        self.startupTimeout = startupTimeout
        self.onUnexpectedExit = onUnexpectedExit
    }

    deinit {
        self.runnerInventoryRefreshTask?.cancel()
    }

    func start(launch: MacNodeHostWorkerLaunch) async throws -> MacNodeHostManifest {
        try await withCheckedThrowingContinuation { continuation in
            self.queue.async {
                if let manifest = self.manifest,
                   self.process?.isRunning == true,
                   self.launchedWorker == launch
                {
                    continuation.resume(returning: manifest)
                    return
                }
                guard self.startContinuation == nil else {
                    continuation.resume(throwing: WorkerError.unavailable(
                        reason: "node-host worker is already starting"))
                    return
                }
                self.startContinuation = continuation
                self.startLocked(launch: launch)
            }
        }
    }

    func supports(_ command: String) async -> Bool {
        await self.onQueue { self.manifest?.commands.contains(command) == true }
    }

    func isWorkerHostingEnabled() async -> Bool {
        await self.onQueue { self.workerHostingEnabled }
    }

    private func onQueue<T: Sendable>(_ operation: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { continuation in
            self.queue.async {
                continuation.resume(returning: operation())
            }
        }
    }

    func invoke(_ request: BridgeInvokeRequest) async -> BridgeInvokeResponse {
        await self.invoke(request, desktopParent: nil)
    }

    func invokeDesktopConsumer(
        _ request: BridgeInvokeRequest,
        parent: MacNodeDesktopParent) async -> BridgeInvokeResponse
    {
        await self.invoke(request, desktopParent: parent)
    }

    private func invoke(
        _ request: BridgeInvokeRequest,
        desktopParent: MacNodeDesktopParent?) async -> BridgeInvokeResponse
    {
        let cancellationState = LockIsolated(false)
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                self.queue.async {
                    guard !cancellationState.value else {
                        _ = self.takePendingInvokeControlsLocked(invokeId: request.id)
                        continuation.resume(returning: Self.unavailableResponse(
                            request.id,
                            "UNAVAILABLE: node-host worker invocation cancelled"))
                        return
                    }
                    guard self.process?.isRunning == true, self.manifest != nil,
                          let processGeneration = self.processGeneration
                    else {
                        continuation.resume(returning: Self.unavailableResponse(
                            request.id,
                            "UNAVAILABLE: node-host worker is not running"))
                        return
                    }
                    if let desktopParent,
                       desktopParent.processGeneration != processGeneration || desktopParent.gatewayGeneration != self
                           .gatewayGeneration
                    {
                        continuation.resume(returning: Self.unavailableResponse(
                            request.id,
                            "UNAVAILABLE: desktop parent route changed"))
                        return
                    }
                    guard self.pendingInvokes[request.id] == nil else {
                        continuation.resume(returning: Self.unavailableResponse(
                            request.id,
                            "UNAVAILABLE: duplicate node-host worker request"))
                        return
                    }
                    self.pendingInvokes[request.id] = PendingInvoke(
                        request: request,
                        cancellationState: cancellationState,
                        processGeneration: processGeneration,
                        gatewayGeneration: self.gatewayGeneration,
                        continuation: continuation)
                    do {
                        let workerRequest: [String: Any] = [
                            "id": request.id,
                            "nodeId": request.nodeId ?? "",
                            "command": request.command,
                            "paramsJSON": request.paramsJSON ?? NSNull(),
                            "sessionKey": request.sessionKey ?? NSNull(),
                            "timeoutMs": request.timeoutMs ?? NSNull(),
                            "idempotencyKey": request.idempotencyKey ?? NSNull(),
                        ]
                        var frame: [String: Any] = [
                            "type": desktopParent == nil ? "invoke" : "desktop-consumer",
                            "generation": self.gatewayGeneration,
                            "request": workerRequest,
                        ]
                        if let desktopParent { frame["parentInvokeId"] = desktopParent.id }
                        try self.enqueueWriteLocked(frame)
                        for control in self.takePendingInvokeControlsLocked(invokeId: request.id) {
                            try self.enqueueInvokeControlLocked(control, invokeId: request.id)
                            if case .cancel = control {
                                self.finishCancelledInvokeLocked(invokeId: request.id)
                            }
                        }
                    } catch {
                        self.pendingInvokes.removeValue(forKey: request.id)?.continuation.resume(returning:
                            Self.unavailableResponse(request.id, "UNAVAILABLE: node-host worker write failed"))
                    }
                }
            }
        } onCancel: {
            cancellationState.setValue(true)
            self.queue.async {
                self.cancelInvokeLocked(invokeId: request.id, cancellationState: cancellationState)
            }
        }
    }

    private func cancelInvokeLocked(invokeId: String, cancellationState: LockIsolated<Bool>) {
        // The queued handler must not cancel a later reuse of this ID or a replacement worker.
        guard let pending = self.pendingInvokes[invokeId], pending.cancellationState === cancellationState
        else { return }
        if pending.processGeneration == self.processGeneration,
           pending.gatewayGeneration == self.gatewayGeneration
        {
            try? self.enqueueInvokeControlLocked(.cancel, invokeId: invokeId)
        }
        self.finishCancelledInvokeLocked(invokeId: invokeId)
    }

    func handleInput(invokeId: String, seq: Int, payloadJSON: String) async {
        await self.handleInvokeControl(.input(seq: seq, payloadJSON: payloadJSON), invokeId: invokeId)
    }

    func cancel(invokeId: String) async {
        await self.handleInvokeControl(.cancel, invokeId: invokeId)
    }

    private func handleInvokeControl(_ control: PendingInvokeControl, invokeId: String) async {
        await self.onQueue {
            if self.pendingInvokes[invokeId] != nil {
                try? self.enqueueInvokeControlLocked(control, invokeId: invokeId)
                if case .cancel = control {
                    self.finishCancelledInvokeLocked(invokeId: invokeId)
                }
            } else if self.process?.isRunning == true, self.manifest != nil {
                self.bufferInvokeControlLocked(control, invokeId: invokeId)
            }
        }
    }

    private func bufferInvokeControlLocked(_ control: PendingInvokeControl, invokeId: String) {
        // Gateway control events can overtake detached invoke dispatch. Keep the
        // short race window bounded, then flush controls after the invoke frame.
        if self.pendingInvokeControls[invokeId] == nil {
            if self.pendingInvokeControlOrder.count >= Self.maxPendingInvokeControlIDs,
               let oldest = self.pendingInvokeControlOrder.first
            {
                self.pendingInvokeControlOrder.removeFirst()
                self.pendingInvokeControls.removeValue(forKey: oldest)
            }
            self.pendingInvokeControlOrder.append(invokeId)
            self.pendingInvokeControls[invokeId] = []
        }
        var controls = self.pendingInvokeControls[invokeId] ?? []
        if controls.contains(where: {
            if case .cancel = $0 { return true }
            return false
        }) {
            return
        }
        if controls.count >= Self.maxPendingInvokeControlsPerID {
            controls.removeFirst()
        }
        controls.append(control)
        self.pendingInvokeControls[invokeId] = controls
    }

    private func takePendingInvokeControlsLocked(invokeId: String) -> [PendingInvokeControl] {
        self.pendingInvokeControlOrder.removeAll { $0 == invokeId }
        return self.pendingInvokeControls.removeValue(forKey: invokeId) ?? []
    }

    private func enqueueInvokeControlLocked(_ control: PendingInvokeControl, invokeId: String) throws {
        var frame: [String: Any] = ["generation": self.gatewayGeneration, "invokeId": invokeId]
        switch control {
        case let .input(seq, payloadJSON):
            frame["type"] = "invoke-input"
            frame["seq"] = seq
            frame["payloadJSON"] = payloadJSON
        case .cancel:
            frame["type"] = "invoke-cancel"
        }
        try self.enqueueWriteLocked(frame)
    }

    private func finishCancelledInvokeLocked(invokeId: String) {
        self.closeNativeDesktopLocked(parentInvokeId: invokeId)
        self.pendingInvokes.removeValue(forKey: invokeId)?.continuation.resume(returning:
            Self.unavailableResponse(invokeId, "UNAVAILABLE: node-host worker invocation cancelled"))
    }

    func setRoute(_ route: GatewayNodeSessionRoute?, authorityGeneration: UInt64) async -> Bool {
        await self.onQueue {
            guard authorityGeneration >= self.routeAuthorityGeneration else { return false }
            self.routeAuthorityGeneration = authorityGeneration
            SimpleTaskSupport.stop(task: &self.runnerInventoryRefreshTask)
            self.route = route
            self.gatewayGeneration &+= 1
            try? self.enqueueWriteLocked([
                "type": "gateway-connection", "generation": self.gatewayGeneration, "connection": NSNull(),
            ])
            self.failPendingInvokesLocked("UNAVAILABLE: Gateway route changed")
            SimpleTaskSupport.stop(task: &self.eventDeliveryTask)
            return true
        }
    }

    func gatewayConnected(ifCurrentRoute route: GatewayNodeSessionRoute) async {
        let context: (UUID, UInt64)? = await self.onQueue {
            guard self.route == route, let processGeneration = self.processGeneration else { return nil }
            return (processGeneration, self.gatewayGeneration)
        }
        guard let (processGeneration, previousGatewayGeneration) = context else { return }
        // Buffer approvals before publishing the connection: a same-socket approval
        // can retire inventory while the worker is handling its initial publication.
        let subscription = await self.session.makeServerEventSubscription(bufferingNewest: 1) { event in
            event.event == "node.pair.resolved" &&
                event.payload?.dictionaryValue?["decision"]?.stringValue == "approved"
        }
        guard let data = await self.session.workerConnectionData(ifCurrentRoute: route) else {
            subscription.cancel()
            return
        }
        await self.onQueue { [self] in
            guard self.route == route,
                  self.processGeneration == processGeneration,
                  self.gatewayGeneration == previousGatewayGeneration,
                  let connection = try? JSONSerialization.jsonObject(with: data)
            else {
                subscription.cancel()
                return
            }
            self.gatewayGeneration &+= 1
            try? self.enqueueWriteLocked([
                "type": "gateway-connection", "generation": self.gatewayGeneration, "connection": connection,
            ])
            let gatewayGeneration = self.gatewayGeneration
            let session = self.session
            self.runnerInventoryRefreshTask?.cancel()
            self.runnerInventoryRefreshTask = Task { [weak self] in
                defer { subscription.cancel() }
                for await _ in subscription.events {
                    guard !Task.isCancelled, await session.currentRoute() == route else { break }
                    await self?.refreshRunnerInventory(
                        ifCurrentRoute: route,
                        processGeneration: processGeneration,
                        gatewayGeneration: gatewayGeneration)
                }
            }
        }
    }

    private func refreshRunnerInventory(
        ifCurrentRoute route: GatewayNodeSessionRoute,
        processGeneration: UUID,
        gatewayGeneration: UInt64) async
    {
        await self.onQueue {
            guard self.route == route,
                  self.processGeneration == processGeneration,
                  self.gatewayGeneration == gatewayGeneration
            else { return }
            try? self.enqueueWriteLocked([
                "type": "runner-inventory-refresh", "generation": gatewayGeneration,
            ])
        }
    }

    func stop() async {
        let cleanup = await self.onQueue { self.stopLocked(reason: "worker stopped") }
        await cleanup?.value
    }

    private func startLocked(launch: MacNodeHostWorkerLaunch) {
        let command = launch.command
        guard let executable = command.first, !executable.isEmpty else {
            self.finishStartLocked(.failure(WorkerError.unavailable(reason: "node-host worker command missing")))
            return
        }
        if self.process != nil {
            let cleanup = self.stopLocked(reason: "worker restarted", preserveStart: true)
            Task { [weak self] in
                await cleanup?.value
                self?.queue.async { [weak self] in
                    guard let self, self.startContinuation != nil else { return }
                    self.startLocked(launch: launch)
                }
            }
            return
        }
        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        defer {
            try? stdoutPipe.fileHandleForReading.close()
            try? stderrPipe.fileHandleForReading.close()
        }
        guard stdinPipe.fileHandleForWriting.disableSIGPIPE() else {
            self.finishStartLocked(.failure(WorkerError.unavailable(reason: "could not protect worker input pipe")))
            return
        }
        let processGeneration = UUID()
        let stderrCapture = self.stderrCapture
        let consumeStderr: @Sendable (Data, Bool) -> Void = { [weak self] data, atEOF in
            guard let self, self.processGeneration == processGeneration, self.processCleanupTask == nil else { return }
            let message = stderrCapture.append(data, atEOF: atEOF)
            if !message.isEmpty { self.logger.error("node-host worker stderr: \(message, privacy: .private)") }
        }
        do {
            self.readers = try [
                PipeReadStream(handle: stdoutPipe.fileHandleForReading, queue: self.queue, onData: { [weak self] data in
                    guard let self, self.processGeneration == processGeneration,
                          self.processCleanupTask == nil else { return }
                    self.consumeStdoutLocked(data)
                }),
                PipeReadStream(
                    handle: stderrPipe.fileHandleForReading,
                    queue: self.queue,
                    onData: { consumeStderr($0, false) },
                    onClose: { consumeStderr(Data(), true) }),
            ]
        } catch {
            self.finishStartLocked(.failure(WorkerError.unavailable(reason: "could not read worker output")))
            return
        }
        var environment = ProcessInfo.processInfo.environment.filter { key, _ in
            !CuaDriverWorkerEnvironment.inheritedFamilyPrefixes.contains { key.hasPrefix($0) }
        }
        environment.merge(launch.environment, uniquingKeysWith: { _, explicit in explicit })
        let privateRuntimePath = launch.environment["PATH"].map { $0 + ":" } ?? ""
        environment["PATH"] = privateRuntimePath + CommandResolver.preferredPaths().joined(separator: ":")
        environment["OPENCLAW_NODE_EXEC_HOST"] = "app"
        environment["OPENCLAW_NODE_EXEC_FALLBACK"] = "0"
        // ManagedProcess owns this worker by process group. The CLI startup respawn
        // would setsid() the real worker out of that group, so it must stay in-process.
        environment["OPENCLAW_NO_RESPAWN"] = "1"
        self.launchedWorker = launch
        self.stdinPipe = stdinPipe
        self.processGeneration = processGeneration

        let timer = DispatchSource.makeTimerSource(queue: self.queue)
        // Cold config and plugin discovery can exceed the old 20-second bound.
        // Keep a hard deadline, but leave enough room for a cold CLI worker start.
        timer.schedule(deadline: .now() + self.startupTimeout)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let state = self.process?.isRunning == true ? "running" : "exited"
            self.finishStartLocked(.failure(WorkerError.unavailable(
                reason: "node-host worker startup timed out (process \(state), " +
                    "buffered \(self.stdoutBuffer.count) bytes)")))
            self.stopLocked(reason: "worker startup timed out", notifyUnexpectedExit: true)
        }
        self.startTimer = timer
        timer.resume()

        let configuration = Subprocess.Configuration(
            executable: .path(.init(executable)),
            arguments: Arguments(Array(command.dropFirst())),
            environment: ManagedProcess.environment(from: environment),
            workingDirectory: launch.currentDirectoryURL.map { .init($0.path) })
        let process = ManagedProcess.launch(
            configuration: configuration,
            stdin: stdinPipe.fileHandleForReading,
            stdout: stdoutPipe.fileHandleForWriting,
            stderr: stderrPipe.fileHandleForWriting)
        self.process = process
        Task { [weak self] in
            let started = await (try? process.waitUntilStarted()) != nil
            self?.queue.async { [weak self] in
                self?.finishProcessLaunch(started: started, generation: processGeneration)
            }
        }
    }

    private func finishProcessLaunch(
        started: Bool,
        generation: UUID)
    {
        guard self.processGeneration == generation, self.processCleanupTask == nil else { return }
        guard started, let process else {
            self.stopLocked(reason: "worker launch failed")
            return
        }
        Task { [weak self, completionTask = process.completionTask] in
            let status = await completionTask.value
            // Retire the route before draining queued worker messages; unlike
            // diagnostic-only pipes, stdout can request privileged operations.
            self?.queue.async { [weak self] in
                guard let self,
                      self.processGeneration == generation,
                      self.processCleanupTask == nil
                else { return }
                self.stopLocked(
                    reason: status.map {
                        String(format: String(localized: "worker exited with status %@"), String(describing: $0))
                    }
                        ?? String(localized: "worker exited with unknown status"),
                    notifyUnexpectedExit: true)
            }
        }
    }

    private func consumeStdoutLocked(_ data: Data) {
        var searchStart = self.stdoutBuffer.count
        self.stdoutBuffer.append(data)
        guard self.stdoutBuffer.count <= 25 * 1024 * 1024 else {
            self.stopLocked(reason: "worker response exceeded limit", notifyUnexpectedExit: true)
            return
        }
        while let newline = self.stdoutBuffer[searchStart...].firstIndex(of: 0x0A) {
            let line = self.stdoutBuffer.prefix(upTo: newline)
            self.stdoutBuffer.removeSubrange(...newline)
            searchStart = 0
            guard !line.isEmpty,
                  let message = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any]
            else { continue }
            self.handleMessageLocked(message)
        }
    }

    private func handleMessageLocked(_ message: [String: Any]) {
        let type = message["type"] as? String
        if type == "invoke-result" || type == "node-event" || type == "gateway-request" || type == "native-desktop" ||
            type == "native-desktop-cancel"
        {
            guard (message["generation"] as? NSNumber)?.uint64Value == self.gatewayGeneration else { return }
        }
        if type == "native-desktop" || type == "native-desktop-cancel" {
            self.handleNativeDesktopLocked(message)
            return
        }
        switch type {
        case "ready", "manifest":
            guard let version = message["version"] as? String,
                  let rawManifest = message["manifest"] as? [String: Any],
                  let caps = rawManifest["caps"] as? [String],
                  let commands = rawManifest["commands"] as? [String],
                  let pathEnv = rawManifest["pathEnv"] as? String
            else {
                self.stopLocked(reason: "worker returned invalid manifest")
                return
            }
            let computerUse: AnyCodable?
            if let rawComputerUse = rawManifest["computerUse"] {
                guard let rawComputerUse = rawComputerUse as? [String: Any],
                      let data = try? JSONSerialization.data(withJSONObject: rawComputerUse),
                      let decoded = try? JSONDecoder().decode(AnyCodable.self, from: data)
                else {
                    self.stopLocked(reason: "worker returned invalid computer-use descriptor")
                    return
                }
                computerUse = decoded
            } else {
                computerUse = nil
            }
            let manifest = MacNodeHostManifest(
                version: version,
                caps: caps,
                commands: commands,
                computerUse: computerUse,
                pathEnv: pathEnv)
            self.manifest = manifest
            if type == "ready" {
                self.updateWorkerHostingLocked(Self.decodeWorkerHosting(message["workerHostingEnabled"]) ?? false)
                self.finishStartLocked(.success(manifest))
            } else {
                NotificationCenter.default.post(name: .openclawNodeHostManifestChanged, object: nil)
            }
        case "worker-hosting":
            guard self.manifest != nil,
                  let enabled = Self.decodeWorkerHosting(message["enabled"])
            else { return }
            self.updateWorkerHostingLocked(enabled)
        case "invoke-result":
            guard let result = message["result"] as? [String: Any],
                  let id = result["id"] as? String,
                  let pending = self.pendingInvokes.removeValue(forKey: id)
            else { return }
            self.closeNativeDesktopLocked(parentInvokeId: id)
            pending.continuation.resume(returning: Self.decodeInvokeResponse(result, id: id))
        case "node-event":
            guard let event = message["event"] as? [String: Any],
                  let name = event["event"] as? String,
                  let route = self.route
            else { return }
            let payload = event["payloadJSON"] as? String
            let previous = self.eventDeliveryTask
            let session = self.session
            let delivery = Task {
                await previous?.value
                guard !Task.isCancelled else { return }
                _ = await session.sendEvent(
                    event: name,
                    payloadJSON: payload,
                    ifCurrentRoute: route)
            }
            self.eventDeliveryTask = delivery
        case "gateway-request":
            guard let id = message["id"] as? String,
                  let method = message["method"] as? String
            else { return }
            let params = message["params"] ?? [:]
            guard let route = self.route,
                  JSONSerialization.isValidJSONObject(params),
                  let paramsData = try? JSONSerialization.data(withJSONObject: params),
                  let processGeneration = self.processGeneration
            else {
                self.writeGatewayUnavailableLocked(id: id)
                return
            }
            let timeoutMs = (message["timeoutMs"] as? NSNumber)?.intValue ?? 15000
            let gatewayGeneration = self.gatewayGeneration
            Task {
                await self.handleGatewayRequest(
                    id: id,
                    method: method,
                    paramsData: paramsData,
                    timeoutMs: timeoutMs,
                    route: route,
                    processGeneration: processGeneration,
                    gatewayGeneration: gatewayGeneration)
            }
        case "protocol-error":
            self.logger.error("node-host worker rejected a protocol frame")
        default:
            break
        }
    }

    private func handleNativeDesktopLocked(_ message: [String: Any]) {
        guard let id = message["id"] as? String else { return }
        if message["type"] as? String == "native-desktop-cancel" {
            guard let parentID = message["parentInvokeId"] as? String,
                  let parent = self.pendingInvokes[parentID],
                  parent.processGeneration == self.processGeneration,
                  parent.gatewayGeneration == self.gatewayGeneration else { return }
            self.nativeDesktopTasks[parentID]?[id]?.cancel()
            return
        }
        var admitted = false
        defer {
            if !admitted {
                try? self.enqueueWriteLocked([
                    "type": "native-desktop-response", "generation": self.gatewayGeneration,
                    "id": id, "ok": false,
                    "error": ["code": "UNAVAILABLE", "message": "Native desktop parent is unavailable"],
                ])
            }
        }
        guard let parentID = message["parentInvokeId"] as? String,
              let executionID = message["executionId"] as? String,
              UUID(uuidString: executionID) != nil,
              let command = message["command"] as? String,
              ["screen.snapshot", "computer.act", "close"].contains(command),
              let parent = self.pendingInvokes[parentID],
              parent.request.command == "desktop.stream",
              !parent.cancellationState.value,
              parent.processGeneration == self.processGeneration,
              parent.gatewayGeneration == self.gatewayGeneration,
              self.route != nil,
              let handler = self.nativeDesktopHandler,
              var params = message["params"] as? [String: Any]
        else { return }
        let current = self.nativeDesktopExecutions[parentID]
        if let current, current.id != executionID { return }
        let desktopParent = MacNodeDesktopParent(
            id: parentID,
            processGeneration: parent.processGeneration,
            gatewayGeneration: parent.gatewayGeneration,
            admissionSettled: command == "close" && current?.parent.admissionSettled == true)
        self.nativeDesktopExecutions[parentID] = (executionID, desktopParent)
        params["executionId"] = executionID
        if command == "close" { params["action"] = "__close_execution" }
        guard let data = try? JSONSerialization.data(withJSONObject: params),
              let paramsJSON = String(data: data, encoding: .utf8) else { return }
        let request = BridgeInvokeRequest(
            id: id,
            command: command == "close" ? "computer.act" : command,
            paramsJSON: paramsJSON,
            nodeId: parent.request.nodeId,
            sessionKey: parent.request.sessionKey,
            timeoutMs: message["timeoutMs"] as? Int ?? 30000)
        let closesExecution = request.command == "computer.act" &&
            params["action"] as? String == "__close_execution"
        let task = Task { [weak self] in
            guard let self else { return }
            let current = await self.onQueue {
                self.pendingInvokes[parentID]?.cancellationState === parent.cancellationState &&
                    self.processGeneration == parent.processGeneration &&
                    self.gatewayGeneration == parent.gatewayGeneration
            }
            guard current, !Task.isCancelled else { return }
            let result = await handler(desktopParent, request)
            await self.onQueue {
                self.nativeDesktopTasks[parentID]?.removeValue(forKey: id)
                guard self.pendingInvokes[parentID]?.cancellationState === parent.cancellationState,
                      self.processGeneration == parent.processGeneration,
                      self.gatewayGeneration == parent.gatewayGeneration else { return }
                if self.nativeDesktopExecutions[parentID]?.id == executionID {
                    if closesExecution, result.ok {
                        self.nativeDesktopExecutions.removeValue(forKey: parentID)
                    } else if !closesExecution, self.nativeDesktopTasks[parentID]?.isEmpty == true {
                        self.nativeDesktopExecutions[parentID]?.parent.admissionSettled = true
                    }
                }
                let payload = result.payloadJSON.flatMap { text in
                    text.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) }
                } ?? result.payload.flatMap { value in
                    (try? JSONEncoder().encode(value)).flatMap {
                        try? JSONSerialization.jsonObject(with: $0)
                    }
                } ?? [:]
                let error = Self.nativeDesktopError(closesExecution ? nil : result.error)
                try? self.enqueueWriteLocked([
                    "type": "native-desktop-response", "generation": parent.gatewayGeneration,
                    "id": id, "ok": result.ok, "result": result.ok ? payload : [:], "error": error,
                ])
            }
        }
        self.nativeDesktopTasks[parentID, default: [:]][id] = task
        admitted = true
    }

    static func nativeDesktopError(_ error: OpenClawNodeError?) -> [String: String] {
        if error?.code == .desktopLocked {
            return ["code": OpenClawNodeErrorCode.desktopLocked.rawValue, "message": "Unlock the paired Mac"]
        }
        guard error?.code == .permissionMissing else {
            return ["code": "UNAVAILABLE", "message": "Native desktop unavailable"]
        }
        let capabilities = error?.details?.capabilities ?? []
        // Only the highest-priority state is known for a group of missing capabilities.
        if capabilities.contains(Capability.computerControl.rawValue),
           capabilities.count == 1 || error?.details?.state == .disabledInOpenClaw
        {
            return ["code": "COMPUTER_CONTROL_REQUIRED", "message": "Check Computer Control in OpenClaw"]
        }
        switch capabilities {
        case [Capability.screenRecording.rawValue]:
            return ["code": "SCREEN_RECORDING_REQUIRED", "message": "Check Screen Recording for OpenClaw"]
        case [Capability.accessibility.rawValue]:
            return ["code": "ACCESSIBILITY_REQUIRED", "message": "Check Accessibility for OpenClaw"]
        case [Capability.eventPosting.rawValue]:
            return ["code": "EVENT_POSTING_REQUIRED", "message": "Check Event Posting for OpenClaw"]
        default:
            return ["code": "PERMISSION_MISSING", "message": "Check desktop permissions in OpenClaw"]
        }
    }

    private func closeNativeDesktopLocked(parentInvokeId: String) {
        self.nativeDesktopTasks.removeValue(forKey: parentInvokeId)?.values.forEach { $0.cancel() }
        guard let execution = self.nativeDesktopExecutions.removeValue(forKey: parentInvokeId),
              let handler = self.nativeDesktopHandler else { return }
        // Native close releases held input even after the worker or route has gone.
        let params = "{\"executionId\":\"\(execution.id)\",\"action\":\"__close_execution\"}"
        Task {
            _ = await handler(execution.parent, BridgeInvokeRequest(
                id: UUID().uuidString, command: "computer.act", paramsJSON: params))
        }
    }

    private func updateWorkerHostingLocked(_ enabled: Bool) {
        guard self.workerHostingEnabled != enabled else { return }
        self.workerHostingEnabled = enabled
        NotificationCenter.default.post(name: .openclawNodeHostHostingChanged, object: self)
    }

    private static func decodeWorkerHosting(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    private func handleGatewayRequest(
        id: String,
        method: String,
        paramsData: Data,
        timeoutMs: Int,
        route: GatewayNodeSessionRoute,
        processGeneration: UUID,
        gatewayGeneration: UInt64) async
    {
        let result: Result<Data, Error>
        do {
            let paramsJSON = String(bytes: paramsData, encoding: .utf8)!
            result = try await .success(self.session.request(
                method: method,
                paramsJSON: paramsJSON,
                timeoutSeconds: max(1, Int(ceil(Double(timeoutMs) / 1000.0))),
                ifCurrentRoute: route,
                distinguishPreDispatchRouteChange: true))
        } catch {
            result = .failure(error)
        }
        self.queue.async {
            // A replacement worker restarts request ids. Never deliver an old
            // route response into the replacement process.
            guard self.processGeneration == processGeneration,
                  self.gatewayGeneration == gatewayGeneration,
                  self.route == route else { return }
            switch result {
            case let .success(data):
                guard let payload = try? JSONSerialization.jsonObject(with: data) else { return }
                try? self.enqueueWriteLocked([
                    "type": "gateway-response", "generation": gatewayGeneration, "id": id,
                    "ok": true, "result": payload,
                ])
            case let .failure(error):
                // Preserve only public RPC errors used for shared publication classification.
                let responseError = error as? GatewayResponseError
                let code = responseError?.code ?? "UNAVAILABLE"
                let publicMessage = responseError?.message
                let message = code == "INVALID_REQUEST" &&
                    (publicMessage == "unknown method: \(method)" || publicMessage == "unauthorized role: node")
                    ? publicMessage! : "Gateway request unavailable"
                self.writeGatewayUnavailableLocked(id: id, code: code, message: message)
            }
        }
    }

    private func writeGatewayUnavailableLocked(
        id: String, code: String = "UNAVAILABLE", message: String = "Gateway request unavailable")
    {
        try? self.enqueueWriteLocked([
            "type": "gateway-response",
            "generation": self.gatewayGeneration,
            "id": id,
            "ok": false,
            "error": ["code": code, "message": message],
        ])
    }

    private func enqueueWriteLocked(_ object: [String: Any]) throws {
        guard let handle = self.stdinPipe?.fileHandleForWriting,
              self.process?.isRunning == true,
              let processGeneration = self.processGeneration
        else {
            throw WorkerError.unavailable(reason: "node-host worker is not running")
        }
        var data = try JSONSerialization.data(withJSONObject: object)
        data.append(0x0A)
        let frame = data
        self.writerQueue.async { [weak self] in
            do {
                try handle.write(contentsOf: frame)
            } catch {
                self?.queue.async { [weak self] in
                    guard let self, self.processGeneration == processGeneration else { return }
                    self.stopLocked(reason: "worker input write failed", notifyUnexpectedExit: true)
                }
            }
        }
    }

    private func finishStartLocked(_ result: Result<MacNodeHostManifest, Error>) {
        self.startTimer?.cancel()
        self.startTimer = nil
        SimpleTaskSupport.stop(task: &self.eventDeliveryTask)
        guard let continuation = self.startContinuation else { return }
        self.startContinuation = nil
        continuation.resume(with: result)
    }

    @discardableResult
    private func stopLocked(
        reason: String,
        preserveStart: Bool = false,
        notifyUnexpectedExit: Bool = false) -> Task<Void, Never>?
    {
        let stoppedWorker = self.launchedWorker
        // A worker that dies before its ready manifest still needs its stderr
        // surfaced: the raw exit status alone cannot explain a CLI bootstrap
        // refusal (missing runtime, incompatible state database, bad install).
        let diagnostic = self.stderrCapture.snapshot().nonEmpty
        self.stderrCapture = PipeTextCapture(characterLimit: 700, retention: .head)
        self.startTimer?.cancel()
        self.startTimer = nil
        self.launchedWorker = nil
        self.stdoutBuffer.removeAll(keepingCapacity: false)
        self.manifest = nil
        self.updateWorkerHostingLocked(false)
        SimpleTaskSupport.stop(task: &self.runnerInventoryRefreshTask)
        self.route = nil
        if !preserveStart {
            self.finishStartLocked(.failure(WorkerError.unavailable(reason: reason, diagnostic: diagnostic)))
        }
        if let processCleanupTask = self.processCleanupTask { return processCleanupTask }
        let readers = self.readers
        self.readers.removeAll()
        self.failPendingInvokesLocked("UNAVAILABLE: node-host worker stopped")
        // Startup-time exits count too: without this, a worker that dies before
        // its ready manifest never consumes retry budget and the coordinator
        // respawns a broken CLI forever instead of latching retry exhaustion.
        if notifyUnexpectedExit, let stoppedWorker {
            self.onUnexpectedExit(stoppedWorker.configurationGeneration)
        }
        guard let process = self.process else {
            return nil
        }
        let cleanupTask = Task { [weak self] in
            // Keep draining through TERM cleanup: closing the pipes early can
            // interrupt the child's shutdown handler with SIGPIPE.
            await process.terminate()
            readers.forEach { $0.close() }
            for reader in readers {
                await reader.finish()
            }
            guard let self else { return }
            await self.onQueue {
                try? self.stdinPipe?.fileHandleForWriting.close()
                self.process = nil
                self.processCleanupTask = nil
                self.stdinPipe = nil
                self.processGeneration = nil
            }
        }
        self.processCleanupTask = cleanupTask
        return cleanupTask
    }

    private static func decodeInvokeResponse(_ result: [String: Any], id: String) -> BridgeInvokeResponse {
        let ok = result["ok"] as? Bool ?? false
        let payload = result["payload"].map(AnyCodable.init)
        let payloadJSON = result["payloadJSON"] as? String
        let rawError = result["error"] as? [String: Any]
        let code = OpenClawNodeErrorCode(rawValue: rawError?["code"] as? String ?? "UNAVAILABLE") ?? .unavailable
        let details = rawError?["details"].flatMap { rawDetails -> OpenClawPermissionDetails? in
            guard let data = try? JSONSerialization.data(withJSONObject: rawDetails) else { return nil }
            return try? JSONDecoder().decode(OpenClawPermissionDetails.self, from: data)
        }
        let error = ok ? nil : OpenClawNodeError(
            code: code,
            message: rawError?["message"] as? String ?? "UNAVAILABLE: node-host worker failed",
            details: details)
        return BridgeInvokeResponse(id: id, ok: ok, payload: payload, payloadJSON: payloadJSON, error: error)
    }

    private static func unavailableResponse(_ id: String, _ message: String) -> BridgeInvokeResponse {
        BridgeInvokeResponse(
            id: id,
            ok: false,
            error: OpenClawNodeError(code: .unavailable, message: message))
    }

    private func failPendingInvokesLocked(_ message: String) {
        let pending = self.pendingInvokes
        self.pendingInvokes.removeAll()
        self.pendingInvokeControls.removeAll()
        self.pendingInvokeControlOrder.removeAll()
        for (id, invocation) in pending {
            self.closeNativeDesktopLocked(parentInvokeId: id)
            invocation.continuation.resume(returning: Self.unavailableResponse(id, message))
        }
    }
}
