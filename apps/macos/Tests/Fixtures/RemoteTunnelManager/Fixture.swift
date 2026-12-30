import Darwin
import Foundation

/// Compile the actual tunnel manager with the SSH process replaced. Each double records whether it
/// opened the widget sandbox forward, the fact the manager's reuse decision must honor.
/// The app's Logger is swift-log with a privacy interpolation; logs are irrelevant here.
enum AppLogPrivacy { case `public` }

extension DefaultStringInterpolation {
    mutating func appendInterpolation(_ value: some CustomStringConvertible, privacy _: AppLogPrivacy) {
        self.appendInterpolation(value.description)
    }
}

struct Logger: Sendable {
    init(subsystem _: String, category _: String) {}
    func info(_: @autoclosure () -> String) {}
    func error(_: @autoclosure () -> String) {}
}

nonisolated(unsafe) var sandboxPortAvailable = false
nonisolated(unsafe) var sandboxForwardSucceeds = false
/// Holds the sandbox forward in startup (an SSH handshake awaiting a security-key touch) until cancelled.
nonisolated(unsafe) var sandboxForwardSuspends = false
nonisolated(unsafe) var controlTunnels: [RemotePortTunnel] = []
nonisolated(unsafe) var sandboxForwards: [RemotePortTunnel] = []
nonisolated(unsafe) var sandboxForwardAttempts = 0
nonisolated(unsafe) var nextPID: pid_t = 100
nonisolated(unsafe) var creationEntered: AsyncStream<Void>.Continuation?
nonisolated(unsafe) var creationRelease: AsyncStream<Void>?
nonisolated(unsafe) var configurationFailure = false
nonisolated(unsafe) var configuredRemotePort = 18789
nonisolated(unsafe) var listenerEntered: AsyncStream<Void>.Continuation?
nonisolated(unsafe) var listenerRelease: AsyncStream<Void>?
nonisolated(unsafe) var terminationEntered: AsyncStream<Void>.Continuation?
nonisolated(unsafe) var terminationRelease: AsyncStream<Void>?

actor StopCompletion {
    var returned = false
    func markReturned() {
        self.returned = true
    }
}

actor SourceAdmission {
    var current = true
    var calls = 0
    var refusalRelease: AsyncStream<Void>?
    func revoke(refusalRelease: AsyncStream<Void>? = nil) {
        self.current = false
        self.refusalRelease = refusalRelease
    }

    func permits() async -> Bool {
        self.calls += 1
        let admitted = self.current
        if !admitted, let refusalRelease = self.refusalRelease {
            for await _ in refusalRelease {
                break
            }
        }
        return admitted
    }
}

actor JoinerCompletionAdmission {
    private var calls = 0
    private let entered: AsyncStream<Void>.Continuation
    private let release: AsyncStream<Void>
    private let admitted: Bool

    init(entered: AsyncStream<Void>.Continuation, release: AsyncStream<Void>, admitted: Bool) {
        self.entered = entered
        self.release = release
        self.admitted = admitted
    }

    func permits() async -> Bool {
        self.calls += 1
        // The existing join path admits ensure, lookup, lookup result, and join before
        // waiting for creation. Its fifth admission is completion, before publication.
        if self.calls == 5 {
            self.entered.yield(())
            for await _ in self.release {
                break
            }
        }
        return self.calls < 5 || self.admitted
    }
}

/// Stands in for the SSH process. Gateway tunnels and sandbox forwards are separate processes;
/// `sandboxForwardPort`/`canAddSandboxForward` keep the fixture compiling against the earlier
/// single-process manager so it can show that manager's failure.
final class RemotePortTunnel: @unchecked Sendable {
    struct Configuration: Equatable, Sendable {
        let remotePort: Int
        let reservedLocalPorts: Set<Int>
    }

    let localPort: UInt16
    let processIdentifier: pid_t
    let sandboxForwardPort: UInt16? = nil
    private(set) var isRunning = true

    private init(localPort: UInt16) {
        nextPID += 1
        self.processIdentifier = nextPID
        self.localPort = localPort
    }

    static func configuration() throws -> Configuration {
        if configurationFailure { throw POSIXError(.EINVAL) }
        return Configuration(remotePort: configuredRemotePort, reservedLocalPorts: [])
    }

    static func create(configuration _: Configuration) async throws -> RemotePortTunnel {
        let tunnel = RemotePortTunnel(localPort: 18789)
        controlTunnels.append(tunnel)
        creationEntered?.yield(())
        if let creationRelease {
            for await _ in creationRelease {
                break
            }
        }
        return tunnel
    }

    static func createSandboxForward(configuration _: Configuration, port: UInt16) async throws -> RemotePortTunnel {
        sandboxForwardAttempts += 1
        if sandboxForwardSuspends {
            // Like waitForListener: only cancellation ends the wait before its deadline.
            try await Task.sleep(nanoseconds: 5_000_000_000)
        }
        // ssh exits 255 when its bind fails ("Address already in use").
        guard sandboxForwardSucceeds else { throw POSIXError(.EADDRINUSE) }
        let forward = RemotePortTunnel(localPort: port)
        sandboxForwards.append(forward)
        return forward
    }

    static func availableSandboxForwardPort(
        localPort _: UInt16, remotePort _: Int, reservedLocalPorts _: Set<Int>) -> UInt16?
    {
        sandboxPortAvailable ? 18790 : nil
    }

    func canAddSandboxForward(configuration _: Configuration) -> Bool {
        sandboxPortAvailable
    }

    func terminate() async {
        terminationEntered?.yield(())
        if let terminationRelease {
            for await _ in terminationRelease {
                break
            }
        }
        self.isRunning = false
    }
}

actor PortGuardian {
    static let shared = PortGuardian()
    func isListening(port _: Int, pid: Int32? = nil) async -> Bool {
        listenerEntered?.yield(())
        if let listenerRelease {
            for await _ in listenerRelease {
                break
            }
        }
        return (controlTunnels + sandboxForwards).first { $0.processIdentifier == pid }?.isRunning == true
    }
}

@main
enum RemoteTunnelManagerFixture {
    private nonisolated(unsafe) static var failures = 0

    static func main() async {
        await self.failedSandboxForwardNeverTouchesTheGatewayTunnel()
        await self.sandboxForwardRunsBesideTheGatewayTunnel()
        await self.quitDuringSandboxStartupEndsBothTunnelsPromptly()
        await self.sourceAdmissionCannotStopASuccessor()
        await self.delayedFailureCannotStopASuccessor()
        await self.stopAndShutdownDrainOverlappingRetirement()
        await self.invalidSelectionCanDrainBothForwardOwners()
        await self.staleRetirementPreservesRestoredSelection()
        await self.staleRouteCheckLeavesSuccessorUntouched()
        await self.refusalIsNotAnAdmittedMissingTunnel()
        await self.physicalVerificationHasNoProcessEffects()
        await self.healthyLookupBoundsCanonicalAdmissionWork()
        await self.observationCannotAdoptAnExternallyChangedSelection(successorRunning: false)
        await self.observationCannotAdoptAnExternallyChangedSelection(successorRunning: true)
        await self.refusedObservationLeavesRouteUntouched(entrypoint: "running")
        await self.refusedObservationLeavesRouteUntouched(entrypoint: "current")
        await self.refusedObservationLeavesRouteUntouched(entrypoint: "invalid")
        await self.routeReplacedDuringObservationAdmission()
        await self.refusedCompletedCreationSettlesItsProcess()
        await self.refusedCompletionPreservesAnAdmittedJoiner()
        await self.refusedCreatorBeforeJoinerPublication(joinerCurrent: true)
        await self.refusedCreatorBeforeJoinerPublication(joinerCurrent: false)
        await self.refusedCreatorBeforeJoinerPublication(joinerCurrent: true, stopBeforePublication: true)
        if self.failures > 0 { exit(1) }
        print("PASS: RemoteTunnelManager headless reuse regressions")
    }

    private static func expect(_ condition: Bool, _ message: String) {
        if !condition {
            self.failures += 1
            print("FAIL: \(message)")
        }
    }

    private static func settle() async {
        for _ in 0..<50 {
            await Task.yield()
        }
        try? await Task.sleep(nanoseconds: 50_000_000)
    }

    private static func reset() {
        sandboxPortAvailable = false
        sandboxForwardSucceeds = false
        sandboxForwardSuspends = false
        controlTunnels = []
        sandboxForwards = []
        sandboxForwardAttempts = 0
        creationEntered = nil
        creationRelease = nil
        configurationFailure = false
        configuredRemotePort = 18789
        listenerEntered = nil
        listenerRelease = nil
        terminationEntered = nil
        terminationRelease = nil
    }

    private static func refusedCompletionPreservesAnAdmittedJoiner() async {
        self.reset()
        let manager = RemoteTunnelManager()
        let admission = SourceAdmission()
        let entered = AsyncStream<Void>.makeStream()
        let released = AsyncStream<Void>.makeStream()
        let refusal = AsyncStream<Void>.makeStream()
        creationEntered = entered.continuation
        creationRelease = released.stream
        let retired = Task {
            try await manager.ensureControlTunnelRoute(ifCurrent: { await admission.permits() })
        }
        for await _ in entered.stream {
            break
        }
        await admission.revoke(refusalRelease: refusal.stream)
        let joined = Task { try await manager.ensureControlTunnelRoute() }
        released.continuation.yield(())
        released.continuation.finish()
        let successor = try? await joined.value
        refusal.continuation.yield(())
        refusal.continuation.finish()
        if case .success = await retired.result { self.expect(false, "retired creator received a route") }
        self.expect(successor != nil && controlTunnels.count == 1, "admitted joiner failed to publish the creation")
        self.expect(controlTunnels.first?.isRunning == true, "refused creator terminated an admitted joiner's process")
        let current = try? await manager.controlTunnelRouteIfRunning()
        self.expect(current == successor, "refused creator retired the successor route")
        creationEntered = nil
        creationRelease = nil
        await manager.shutdown()
    }

    private static func refusedCreatorBeforeJoinerPublication(
        joinerCurrent: Bool, stopBeforePublication: Bool = false) async
    {
        self.reset()
        let manager = RemoteTunnelManager()
        let admission = SourceAdmission()
        let entered = AsyncStream<Void>.makeStream()
        let released = AsyncStream<Void>.makeStream()
        let refusal = AsyncStream<Void>.makeStream()
        let completionEntered = AsyncStream<Void>.makeStream()
        let completionRelease = AsyncStream<Void>.makeStream()
        let joinerAdmission = JoinerCompletionAdmission(
            entered: completionEntered.continuation, release: completionRelease.stream, admitted: joinerCurrent)
        creationEntered = entered.continuation
        creationRelease = released.stream
        let retired = Task {
            try await manager.ensureControlTunnelRoute(ifCurrent: { await admission.permits() })
        }
        for await _ in entered.stream {
            break
        }
        await admission.revoke(refusalRelease: refusal.stream)
        let joined = Task {
            try await manager.ensureControlTunnelRoute(ifCurrent: { await joinerAdmission.permits() })
        }
        released.continuation.yield(())
        released.continuation.finish()
        for await _ in completionEntered.stream {
            break
        }
        refusal.continuation.yield(())
        refusal.continuation.finish()
        if case .success = await retired.result { self.expect(false, "retired creator received the joined route") }
        if stopBeforePublication { await manager.stopAll() }
        completionRelease.continuation.yield(())
        completionRelease.continuation.finish()
        let successor = try? await joined.value
        let current = try? await manager.controlTunnelRouteIfRunning()
        if joinerCurrent, !stopBeforePublication {
            self.expect(successor != nil, "admitted joiner failed after creator refused before publication")
            self.expect(current != nil && current == successor, "admitted joiner did not own the current route")
            self.expect(controlTunnels.filter(\.isRunning).count == 1, "joiner did not leave exactly one owned process")
        } else {
            self.expect(successor == nil && current == nil, "refused or stopped joiner received a route")
            self.expect(controlTunnels.allSatisfy { !$0.isRunning }, "refused or stopped joiner left a process running")
        }
        creationEntered = nil
        creationRelease = nil
        await manager.shutdown()
        self.expect(controlTunnels.allSatisfy { !$0.isRunning }, "joiner cleanup left a process running")
    }

    private static func refusedCompletedCreationSettlesItsProcess() async {
        self.reset()
        let manager = RemoteTunnelManager()
        let admission = SourceAdmission()
        let entered = AsyncStream<Void>.makeStream()
        let released = AsyncStream<Void>.makeStream()
        creationEntered = entered.continuation
        creationRelease = released.stream
        let request = Task {
            try await manager.ensureControlTunnelRoute(ifCurrent: { await admission.permits() })
        }
        for await _ in entered.stream {
            break
        }
        await admission.revoke()
        released.continuation.yield(())
        released.continuation.finish()
        if case .success = await request.result { self.expect(false, "retired source accepted its creation") }
        self.expect(controlTunnels.count == 1, "creation fixture did not start exactly one process")
        self.expect(controlTunnels.first?.isRunning == false, "refused completed creation left its process running")
        creationEntered = nil
        creationRelease = nil
        let fresh = try? await manager.ensureControlTunnelRoute()
        self.expect(fresh != nil && controlTunnels.count == 2, "fresh request reused a refused creation slot")
        await manager.shutdown()
    }

    private static func refusedObservationLeavesRouteUntouched(entrypoint: String) async {
        self.reset()
        let manager = RemoteTunnelManager()
        guard let route = try? await manager.ensureControlTunnelRoute() else {
            self.expect(false, "observation fixture failed to establish its route")
            return
        }
        let admission = SourceAdmission()
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        if entrypoint == "invalid" {
            configurationFailure = true
            await admission.revoke()
            await self.expectObservationRefusal {
                try await manager.controlTunnelRouteIfRunning(ifCurrent: { await admission.permits() })
            }
            let current = await manager.isCurrentRoute(route, ifCurrent: { await admission.permits() })
            self.expect(!current, "refused invalid-config verification returned a route")
            configurationFailure = false
        } else {
            let entered = AsyncStream<Void>.makeStream()
            let released = AsyncStream<Void>.makeStream()
            listenerEntered = entered.continuation
            listenerRelease = released.stream
            let pending = Task {
                if entrypoint == "current" {
                    return await manager.isCurrentRoute(route, ifCurrent: { await admission.permits() })
                }
                return try await manager.controlTunnelRouteIfRunning(ifCurrent: { await admission.permits() }) != nil
            }
            for await _ in entered.stream {
                break
            }
            await admission.revoke()
            released.continuation.yield(())
            released.continuation.finish()
            do {
                let current = try await pending.value
                self.expect(
                    entrypoint == "current" && !current,
                    "refused observation returned a missing/ready result instead of cancellation")
            } catch is CancellationError {
                self.expect(entrypoint == "running", "read-only verification unexpectedly threw")
            } catch {
                self.expect(false, "refused observation lost its cancellation identity")
            }
            listenerEntered = nil
            listenerRelease = nil
        }
        await self.settle()
        self.expect(controlTunnels.first?.isRunning == true, "refused observation retired the selected process")
        self.expect(sandboxForwardAttempts == 0, "refused observation started the selected widget forward")
        let fresh = try? await manager.controlTunnelRouteIfRunning()
        await self.settle()
        self.expect(fresh == route, "fresh admitted observation lost the route")
        self.expect(sandboxForwardAttempts == 1, "fresh admitted observation lost sandbox retry behavior")
        await manager.shutdown()
    }

    private static func routeReplacedDuringObservationAdmission() async {
        self.reset()
        let manager = RemoteTunnelManager()
        guard let original = try? await manager.ensureControlTunnelRoute() else {
            self.expect(false, "queued observation fixture failed to establish its route")
            return
        }
        let entered = AsyncStream<Void>.makeStream()
        let released = AsyncStream<Void>.makeStream()
        let pending = Task {
            await manager.isCurrentRoute(original, ifCurrent: {
                entered.continuation.yield(())
                for await _ in released.stream {
                    break
                }
                return true
            })
        }
        for await _ in entered.stream {
            break
        }
        await manager.stopAll()
        let successor = try? await manager.ensureControlTunnelRoute()
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        released.continuation.yield(())
        released.continuation.finish()
        await self.expect(!pending.value, "queued observation accepted a retired physical route")
        await self.settle()
        self.expect(sandboxForwardAttempts == 0, "queued observation affected the successor widget forward")
        self.expect(controlTunnels.last?.isRunning == true, "queued observation stopped its successor")
        let fresh = try? await manager.ensureControlTunnelRoute()
        self.expect(fresh != nil && fresh == successor, "successor could not be reused after stale observation")
        await manager.shutdown()
    }

    private static func observationCannotAdoptAnExternallyChangedSelection(successorRunning: Bool) async {
        self.reset()
        let manager = RemoteTunnelManager()
        var selectedRoute = try? await manager.ensureControlTunnelRoute()
        let captured = try? RemotePortTunnel.configuration()
        self.expect(captured?.remotePort == 18789, "watcher-delay fixture did not capture selection A")
        configuredRemotePort = 18889
        if successorRunning { selectedRoute = try? await manager.ensureControlTunnelRoute() }
        let selected = controlTunnels.last
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        await self.expectObservationRefusal {
            try await manager.controlTunnelRouteIfRunning(matching: captured, ifCurrent: { true })
        }
        if let selectedRoute {
            let current = await manager.isCurrentRoute(selectedRoute, matching: captured, ifCurrent: { true })
            self.expect(!current, "stale verification adopted the changed canonical selection")
        }
        await self.settle()
        self.expect(
            selected?.isRunning == true,
            "watcher-delayed observation retired a tunnel without selection admission")
        self.expect(sandboxForwardAttempts == 0, "watcher-delayed observation refreshed the successor forward")
        let fresh = try? await manager.ensureControlTunnelRoute()
        self.expect(fresh != nil, "fresh request could not resolve the changed selection")
        let currentConfiguration = try? RemotePortTunnel.configuration()
        let admitted = try? await manager.controlTunnelRouteIfRunning(
            matching: currentConfiguration,
            ifCurrent: { true })
        self.expect(admitted != nil && admitted == fresh, "fresh configuration-bound observation lost the route")
        await manager.shutdown()
    }

    private static func expectObservationRefusal(
        _ operation: @Sendable () async throws -> RemoteTunnelManager.Route?) async
    {
        do {
            _ = try await operation()
            self.expect(false, "refused observation was flattened to an admitted missing tunnel")
        } catch is CancellationError {
        } catch {
            self.expect(false, "refused observation lost cancellation identity")
        }
    }

    private static func refusalIsNotAnAdmittedMissingTunnel() async {
        self.reset()
        let manager = RemoteTunnelManager()
        do {
            let missing = try await manager.controlTunnelRouteIfRunning()
            self.expect(missing == nil, "admitted empty observation did not report a missing tunnel")
        } catch {
            self.expect(false, "admitted missing tunnel was refused")
        }
        await self.expectObservationRefusal {
            try await manager.controlTunnelRouteIfRunning(ifCurrent: { false })
        }
        let route = try? await manager.ensureControlTunnelRoute()
        await self.expectObservationRefusal {
            try await manager.controlTunnelRouteIfRunning(ifCurrent: { false })
        }
        let captured = try? RemotePortTunnel.configuration()
        configuredRemotePort = 18889
        await self.expectObservationRefusal {
            try await manager.controlTunnelRouteIfRunning(matching: captured)
        }
        self.expect(controlTunnels.first?.isRunning == true, "refused observation retired the active client route")
        configuredRemotePort = 18789
        let fresh = try? await manager.controlTunnelRouteIfRunning()
        self.expect(route != nil && fresh == route, "fresh observation could not reuse preserved readiness")
        await manager.shutdown()
    }

    private static func physicalVerificationHasNoProcessEffects() async {
        self.reset()
        let manager = RemoteTunnelManager()
        guard let route = try? await manager.ensureControlTunnelRoute() else {
            self.expect(false, "verification fixture could not establish its route")
            await manager.shutdown()
            return
        }
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        await self.expect(manager.isCurrentRoute(route), "healthy physical route did not verify")
        await self.settle()
        self.expect(sandboxForwardAttempts == 0, "physical verification started a widget forward")
        configurationFailure = true
        await self.expect(!manager.isCurrentRoute(route), "invalid current configuration still verified")
        self.expect(controlTunnels.first?.isRunning == true, "physical verification retired its active process")
        configurationFailure = false
        let fresh = try? await manager.controlTunnelRouteIfRunning()
        await self.settle()
        self.expect(fresh == route, "verification changed readiness before a fresh observation")
        self.expect(sandboxForwardAttempts == 1, "admitted observation no longer retries the widget forward")
        await manager.shutdown()
    }

    private static func healthyLookupBoundsCanonicalAdmissionWork() async {
        self.reset()
        let manager = RemoteTunnelManager()
        guard let route = try? await manager.ensureControlTunnelRoute() else {
            self.expect(false, "canonical work fixture failed to establish readiness")
            await manager.shutdown()
            return
        }
        let observation = SourceAdmission()
        let observed = try? await manager.controlTunnelRouteIfRunning(ifCurrent: { await observation.permits() })
        self.expect(observed == route, "healthy observation lost its route")
        await self.expect(observation.calls == 2, "healthy observation repeated canonical admission before its probe")
        let verification = SourceAdmission()
        await self.expect(
            manager.isCurrentRoute(route, ifCurrent: { await verification.permits() }),
            "healthy physical verification failed")
        await self.expect(verification.calls == 1, "physical verification repeated canonical source admission")
        await manager.shutdown()
    }

    private static func staleRouteCheckLeavesSuccessorUntouched() async {
        self.reset()
        let manager = RemoteTunnelManager()
        let original = try? await manager.ensureControlTunnelRoute()
        await manager.stopAll()
        let successor = try? await manager.ensureControlTunnelRoute()
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        if let original {
            await self.expect(!manager.isCurrentRoute(original), "stale route was accepted as current")
        } else {
            self.expect(false, "observation fixture failed to establish the original route")
        }
        await self.settle()
        self.expect(sandboxForwardAttempts == 0, "stale route observation started the successor's widget forward")
        self.expect(controlTunnels.last?.isRunning == true, "stale route observation terminated the successor")
        let admitted = try? await manager.ensureControlTunnelRoute()
        await self.settle()
        self.expect(admitted != nil && admitted == successor, "admitted reuse lost the successor route")
        self.expect(sandboxForwardAttempts == 1, "admitted reuse did not retry the widget forward")
        await manager.shutdown()
    }

    private static func stopAndShutdownDrainOverlappingRetirement() async {
        self.reset()
        let manager = RemoteTunnelManager()
        _ = try? await manager.ensureControlTunnelRoute()
        let admissionEntered = AsyncStream<Void>.makeStream()
        let admissionRelease = AsyncStream<Void>.makeStream()
        let retiring = AsyncStream<Void>.makeStream()
        let releaseTermination = AsyncStream<Void>.makeStream()
        terminationEntered = retiring.continuation
        terminationRelease = releaseTermination.stream
        let guardedDone = StopCompletion()
        let unconditionalDone = StopCompletion()
        let shutdownDone = StopCompletion()
        let guarded = Task {
            await manager.stopAll(ifCurrent: {
                admissionEntered.continuation.yield(())
                for await _ in admissionRelease.stream {
                    break
                }
                return true
            })
            await guardedDone.markReturned()
        }
        for await _ in admissionEntered.stream {
            break
        }
        let firstStop = Task { await manager.stopAll() }
        for await _ in retiring.stream {
            break
        }
        let unconditional = Task {
            await manager.stopAll()
            await unconditionalDone.markReturned()
        }
        let shutdown = Task {
            await manager.shutdown()
            await shutdownDone.markReturned()
        }
        admissionRelease.continuation.yield(())
        admissionRelease.continuation.finish()
        await self.settle()
        await self.expect(!guardedDone.returned, "generation-lost stop returned before retirement drained")
        await self.expect(!unconditionalDone.returned, "unconditional stop returned before retirement drained")
        await self.expect(!shutdownDone.returned, "shutdown returned while SSH still owned the listener")
        self.expect(controlTunnels.first?.isRunning == true, "retirement fixture released its listener too early")
        releaseTermination.continuation.yield(())
        releaseTermination.continuation.finish()
        await guarded.value
        await firstStop.value
        await unconditional.value
        await shutdown.value
        self.expect(controlTunnels.allSatisfy { !$0.isRunning }, "stop completion left a listener owned")
        await self.expect(guardedDone.returned, "guarded cleanup completion was not delivered")
        await self.expect(unconditionalDone.returned, "unconditional cleanup completion was not delivered")
        await self.expect(shutdownDone.returned, "shutdown cleanup completion was not delivered")
        terminationEntered = nil
        terminationRelease = nil
    }

    private static func invalidSelectionCanDrainBothForwardOwners() async {
        self.reset()
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        let manager = RemoteTunnelManager()
        guard await (try? manager.ensureControlTunnelRoute()) != nil else {
            self.expect(false, "invalid-selection cleanup fixture failed to establish its route")
            await manager.shutdown()
            return
        }
        await self.settle()
        self.expect(controlTunnels.first?.isRunning == true, "control listener was not established")
        self.expect(sandboxForwards.first?.isRunning == true, "widget listener was not established")
        configurationFailure = true
        await manager.retireStaleControlTunnel(ifCurrent: { false })
        self.expect(controlTunnels.first?.isRunning == true, "refused invalid cleanup retired the control owner")
        self.expect(sandboxForwards.first?.isRunning == true, "refused invalid cleanup retired the widget owner")
        await manager.retireStaleControlTunnel(ifCurrent: { true })
        self.expect(
            controlTunnels.allSatisfy { !$0.isRunning },
            "invalid selection left the old control listener alive")
        self.expect(
            sandboxForwards.allSatisfy { !$0.isRunning },
            "invalid selection left the old widget listener alive")
        configurationFailure = false
        let corrected = try? await manager.ensureControlTunnelRoute()
        self.expect(
            corrected != nil && controlTunnels.count == 2,
            "corrected selection reused the retired control owner")
        await manager.shutdown()
    }

    private static func staleRetirementPreservesRestoredSelection() async {
        self.reset()
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        let manager = RemoteTunnelManager()
        guard let route = try? await manager.ensureControlTunnelRoute() else {
            self.expect(false, "restored-selection fixture failed to establish its route")
            await manager.shutdown()
            return
        }
        await self.settle()
        configurationFailure = true
        let entered = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let pending = Task {
            await manager.retireStaleControlTunnel(ifCurrent: {
                entered.continuation.yield(())
                for await _ in release.stream {
                    break
                }
                return true
            })
        }
        for await _ in entered.stream {
            break
        }
        configurationFailure = false
        release.continuation.yield(())
        release.continuation.finish()
        await pending.value
        self.expect(
            controlTunnels.first?.isRunning == true,
            "stale invalid selection retired the restored control owner")
        self.expect(
            sandboxForwards.first?.isRunning == true,
            "stale invalid selection retired the restored widget owner")
        await self.expect(manager.isCurrentRoute(route), "restored selection lost its existing physical route")
        await manager.shutdown()
    }

    private static func sourceAdmissionCannotStopASuccessor() async {
        self.reset()
        let manager = RemoteTunnelManager()
        do {
            _ = try await manager.ensureControlTunnelRoute(ifCurrent: { false })
            self.expect(false, "refused source created a tunnel")
        } catch {
            self.expect(controlTunnels.isEmpty, "refused source started a control process")
        }
        let original = try? await manager.ensureControlTunnelRoute()
        await manager.stopAll(ifCurrent: { false })
        self.expect(controlTunnels.first?.isRunning == true, "refused source stopped the selected tunnel")
        let entered = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let queuedStop = Task {
            await manager.stopAll(ifCurrent: {
                entered.continuation.yield(())
                for await _ in release.stream {
                    return true
                }
                return false
            })
        }
        for await _ in entered.stream {
            break
        }
        await manager.stopAll()
        let successor = try? await manager.ensureControlTunnelRoute()
        release.continuation.yield(())
        release.continuation.finish()
        await queuedStop.value
        self.expect(original != nil && successor != nil && original != successor, "successor was not installed")
        self.expect(controlTunnels.last?.isRunning == true, "queued admission stopped the successor tunnel")
        let current = try? await manager.controlTunnelRouteIfRunning()
        self.expect(current == successor, "queued admission changed the successor route")
        await manager.shutdown()
    }

    private static func delayedFailureCannotStopASuccessor() async {
        self.reset()
        let manager = RemoteTunnelManager()
        let original = try? await manager.ensureControlTunnelRoute()
        await manager.stopAll()
        let successor = try? await manager.ensureControlTunnelRoute()
        if let original {
            await manager.stopAll(matching: original.generation, ifCurrent: { true })
        } else {
            self.expect(false, "delayed failure fixture did not create its original route")
        }
        self.expect(controlTunnels.last?.isRunning == true, "delayed failure terminated the healthy successor")
        let reused = try? await manager.controlTunnelRouteIfRunning()
        self.expect(successor != nil && reused == successor, "delayed failure changed successor authority")
        if let successor {
            await manager.stopAll(matching: successor.generation, ifCurrent: { true })
        }
        self.expect(controlTunnels.last?.isRunning == false, "current failed authority no longer stops its route")
        await manager.shutdown()
    }

    private static func failedSandboxForwardNeverTouchesTheGatewayTunnel() async {
        self.reset()
        let manager = RemoteTunnelManager()
        let first = try? await manager.ensureControlTunnelRoute()

        // The probe passes but ssh cannot bind (a wildcard GatewayPorts listener, a lost race).
        sandboxPortAvailable = true
        let afterFailure = try? await manager.ensureControlTunnelRoute()
        await self.settle()
        let retried = try? await manager.ensureControlTunnelRoute()
        await self.settle()

        self.expect(controlTunnels.count == 1, "Gateway tunnel was replaced for the widget forward")
        self.expect(controlTunnels.first?.isRunning == true, "Gateway tunnel was terminated for the widget forward")
        self.expect(first != nil && afterFailure == first && retried == first, "Gateway route changed")
        self.expect(sandboxForwardAttempts == 1, "failed widget forward retried without backoff")
        await manager.stopAll()
    }

    private static func sandboxForwardRunsBesideTheGatewayTunnel() async {
        self.reset()
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        let manager = RemoteTunnelManager()
        let route = try? await manager.ensureControlTunnelRoute()
        await self.settle()
        let reused = try? await manager.ensureControlTunnelRoute()
        await self.settle()

        self.expect(
            sandboxForwards.count == 1 && sandboxForwards.first?.isRunning == true,
            "widget forward did not open beside the Gateway tunnel")
        self.expect(controlTunnels.count == 1 && route != nil && reused == route, "Gateway route changed")

        await manager.stopAll()
        self.expect(sandboxForwards.first?.isRunning == false, "retirement left the widget forward running")
        self.expect(controlTunnels.first?.isRunning == false, "retirement left the Gateway tunnel running")
    }

    private static func quitDuringSandboxStartupEndsBothTunnelsPromptly() async {
        self.reset()
        sandboxPortAvailable = true
        sandboxForwardSucceeds = true
        sandboxForwardSuspends = true
        let manager = RemoteTunnelManager()
        _ = try? await manager.ensureControlTunnelRoute()
        await self.settle()
        self.expect(sandboxForwardAttempts == 1, "widget forward startup did not begin")

        // App termination allows two seconds for cleanup; the suspended handshake must not hold it.
        let started = Date()
        await manager.shutdown()
        let elapsed = Date().timeIntervalSince(started)
        self.expect(elapsed < 1, "quit waited \(elapsed)s on the unfinished widget forward")
        self.expect(controlTunnels.first?.isRunning == false, "quit left the Gateway tunnel running")
        self.expect(sandboxForwards.isEmpty, "cancelled widget forward still opened")
    }
}
