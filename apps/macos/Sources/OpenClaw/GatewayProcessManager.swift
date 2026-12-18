import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawNativeState

private struct GatewayHealthProbeTimeout: LocalizedError, Sendable {
    let timeoutMs: Double

    var errorDescription: String? {
        "Gateway health probe timed out after \(Int(self.timeoutMs))ms"
    }
}

private struct GatewayHealthReadiness: Decodable {
    let coreReady: Bool?
    let ok: Bool?

    var isReady: Bool { self.coreReady != false && self.ok != false }

    static func externalResponse(_ data: Data) -> Self? {
        guard let reply = try? JSONDecoder().decode(Self.self, from: data),
              reply.coreReady != nil || reply.ok != nil || decodeHealthSnapshot(from: data) != nil
        else { return nil }
        return reply
    }
}

private struct GatewayNonlocalReadinessDestination: LocalizedError {
    var errorDescription: String? { "The configured Gateway destination is not a local address on this port." }
}

private struct GatewayHealthStartupPending: LocalizedError, Sendable {
    var errorDescription: String? {
        "Gateway is still preparing to accept chat"
    }
}

@MainActor
@Observable
final class GatewayProcessManager {
    static let shared = GatewayProcessManager()

    enum GatewayReadinessFailure {
        case attachProbe(String)
        case responsiveProbe(String)
        case serviceInspection(String)
        case timeoutWithRepairEvidence(LaunchAgentReadinessFailure)
        case deadlineWithoutRepairEvidence

        var reason: String {
            switch self {
            case let .attachProbe(reason), let .responsiveProbe(reason), let .serviceInspection(reason): reason
            case .timeoutWithRepairEvidence: "Gateway did not start in time"
            case .deadlineWithoutRepairEvidence: "Gateway did not become ready in time"
            }
        }
    }

    struct ExternalGatewayServer: Sendable {
        let connection: GatewayConnection
        let lease: GatewayConnection.ServerLease
        // Set only when this socket's readiness and listener are published together.
        var listenerPID: Int32?
    }

    enum GatewayReadinessTerminal {
        case ready(
            instance: PortGuardian.Descriptor?,
            startingPID: Int32?,
            snapshot: HealthSnapshot?)
        case externalReady(
            instance: PortGuardian.Descriptor?,
            startingPID: Int32?,
            snapshot: HealthSnapshot?,
            server: ExternalGatewayServer)
        case auditedReady(
            instance: PortGuardian.Descriptor?,
            startingPID: Int32?,
            snapshot: HealthSnapshot?,
            server: ExternalGatewayServer)
        case superseded
        case failed(GatewayReadinessFailure, auditedServer: ExternalGatewayServer? = nil)
    }

    var status: Status = .stopped {
        didSet { CanvasManager.shared.refreshDebugStatus() }
    }

    /// Pause removes managed service records without changing installation responsibility.
    /// Remember the established owner, not just that this port once answered.
    var gatewayOwnership: (port: Int, installation: Installation)?

    private(set) var log: String = ""
    private(set) var environmentStatus: GatewayEnvironmentStatus = .checking
    private(set) var existingGatewayDetails: String?
    var lastFailureReason: String?
    var nodeMigrationFailure: String?
    var nodeMigrationVersionUpdated = false
    var nodeMigrationCompleted = false
    @ObservationIgnored var canonicalUpdateStage: (generation: UInt64, result: CLIInstaller.CanonicalUpdateResult)?
    var nodeMigrationAttempted = false
    var retainedServiceCLI: GatewayLaunchAgentManager.InstalledServiceCLI? {
        didSet {
            if let cli = self.retainedServiceCLI {
                AppDefaults.standard.set(
                    try? GatewayLaunchAgentManager.resumeData(for: cli),
                    forKey: GatewayLaunchAgentManager.resumeCommandKey)
            } else {
                AppDefaults.standard.removeObject(forKey: GatewayLaunchAgentManager.resumeCommandKey)
            }
        }
    }

    var installation: Installation {
        self.installation(for: GatewayEnvironment.gatewayPort(), whenMissing: .managed)
    }

    var gatewayHosting: GatewayHosting {
        _ = self.hostingRevision
        if self.retainedServiceCLI != nil ||
            AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) != nil
        {
            return .service
        }
        #if DEBUG
        let bundled = self.testingHostingIsBundled ?? BundledRuntime.isBundledApp
        #else
        let bundled = BundledRuntime.isBundledApp
        #endif
        return GatewayHosting.resolve(
            stored: AppDefaults.standard.string(forKey: GatewayHosting.defaultsKey),
            bundled: bundled,
            serviceExists: GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty != true)
    }

    var hasAppHostedGateway: Bool {
        self.childSupervisor.isActive
    }

    var gatewayOperationShutdownTimeout: TimeInterval {
        if self.launchAgentEnableCurrentRequest?.nodeMigration != nil {
            return ManagedNodeGatewayMigration.shutdownTimeout
        }
        guard self.hostingChangeTask != nil || self.bundledUpdateTask != nil ||
            self.launchAgentEnableTask != nil || self.launchAgentDisableTask != nil
        else { return 0 }
        return GatewayChildSupervisor.shutdownTimeoutSeconds +
            2 * GatewayLaunchAgentManager.startupMigrationTolerance + 15
    }

    var keepGatewayRunningAvailable: Bool {
        if (try? self.shouldDeferLegacyServiceWhilePaused()) != false { return false }
        guard BundledRuntime.isBundledApp,
              AppStateStore.shared.connectionMode != .unconfigured,
              self.installation == .managed,
              !CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary,
              let arguments = GatewayLaunchAgentManager.launchdProgramArguments()
        else { return false }
        return GatewayHosting.canChangeHosting(
            hasService: !arguments.isEmpty,
            installedCLI: GatewayLaunchAgentManager.installedServiceCLI(),
            retainedCLI: try? self.serviceCLIForResume(),
            hasRetainedMetadata: AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) != nil,
            stateDirectory: AppProfile.current.stateDirectoryURL())
    }

    var usesSeededGateway: Bool {
        if (try? self.shouldDeferLegacyServiceWhilePaused()) != false { return false }
        guard BundledRuntime.isBundledApp, self.installation == .managed,
              !CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary,
              let arguments = GatewayLaunchAgentManager.launchdProgramArguments()
        else { return false }
        return GatewayHosting.usesSeededGateway(
            hasService: !arguments.isEmpty,
            installedCLI: GatewayLaunchAgentManager.installedServiceCLI(),
            hasCurrentSeed: self.childSupervisor.isActive || (try? BundledRuntime.seeded()) != nil,
            stateDirectory: OpenClawPaths.stateDirURL,
            hasRetainedService: self.retainedServiceCLI != nil ||
                AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) != nil,
            retainedCLI: self.retainedServiceCLI)
    }

    /// A remembered managed installation does not supersede the responder that forbids an app child.
    var defersPassiveBundledRuntimeRepair: Bool {
        self.hasNoGatewaySupervisor(generation: self.gatewayStartGeneration) &&
            self.externalRecovery?.preventsAppHostedStart(on: GatewayEnvironment.gatewayPort()) == true
    }

    private struct ExternalGatewaySnapshot: Equatable {
        let lease: GatewayConnection.ServerLease
        let generation: UInt64
    }

    private enum ExternalGatewayHealth {
        case ready(Data), notReady, inconclusive

        init(_ data: Data) {
            if let reply = GatewayHealthReadiness.externalResponse(data) {
                self = reply.isReady ? .ready(data) : .notReady
            } else {
                self = .inconclusive
            }
        }

        var readyData: Data? {
            if case let .ready(data) = self { return data }
            return nil
        }
    }

    @MainActor
    private final class PendingExternalSnapshot {
        let receipt: ExternalGatewaySnapshot
        var reconciling = false
        var health: (revision: UInt64, observation: ExternalGatewayHealth)?
        var needsProfileOwnershipCheck = AppProfile.current.isActive

        var hasUncheckedRejection: Bool {
            guard needsProfileOwnershipCheck, case .notReady? = self.health?.observation else { return false }
            return true
        }

        init(receipt: ExternalGatewaySnapshot) {
            self.receipt = receipt
        }

        func observeHealth(_ observation: ExternalGatewayHealth) {
            self.health = ((self.health?.revision ?? 0) &+ 1, observation)
        }
    }

    struct ExternalGatewayOrigin: Equatable, Sendable {
        let connection: GatewayConnection
        let route: GatewayConnection.Route

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.connection === rhs.connection && lhs.route.hasSameConfiguredIdentity(as: rhs.route)
        }
    }

    /// One discovery attempt, including its deadline retries and final attachment check.
    /// Only a connection-authorized learned-pin renewal can replace its initial route.
    @MainActor
    final class ExternalGatewayProbeSelection {
        var origin: ExternalGatewayOrigin

        init(_ origin: ExternalGatewayOrigin) {
            self.origin = origin
        }
    }

    private struct ExternalGatewayRecovery {
        let port: Int
        let generation: UInt64
        // A responder owns the decision not to launch. Only a verified physical server owns readiness.
        let origin: ExternalGatewayOrigin?
        var server: ExternalGatewayServer?
        var awaitingConfigurationRepair = false

        func accepts(_ candidate: ExternalGatewayOrigin) -> Bool {
            guard let origin else { return true }
            if self.awaitingConfigurationRepair {
                return origin.connection === candidate.connection &&
                    origin.route.hasSameEndpointSettings(as: candidate.route)
            }
            return origin == candidate
        }

        func preventsAppHostedStart(on port: Int) -> Bool {
            // A passive start cannot retarget an admitted responder when the configured port changes.
            self.port == port || self.origin != nil
        }
    }

    @ObservationIgnored private var pendingExternalSnapshot: PendingExternalSnapshot?
    @ObservationIgnored private var externalRecovery: ExternalGatewayRecovery? {
        didSet {
            if self.externalRecovery == nil || (oldValue != nil && self.externalRecovery?.port != oldValue?.port) {
                self.pendingExternalSnapshot = nil
            }
        }
    }
    @ObservationIgnored var readinessListenerDescriptor: @MainActor (Int, String?) async -> PortGuardian.Descriptor? = {
        port, host in
        if let host { return await PortGuardian.shared.describe(port: port, host: host) }
        return await PortGuardian.shared.describe(port: port)
    }
    @ObservationIgnored var readinessInterfaceIPv4: () -> [String] = { NetworkInterfaceIPv4.addresses().map(\.ip) }
    @ObservationIgnored var recoveryListenerPresence: @MainActor (Int) async -> PortGuardian.RecoveryListenerPresence = {
        await PortGuardian.shared.recoveryListenerPresence(on: $0)
    }

    var desiredActive = false {
        didSet {
            if !self.desiredActive { self.externalRecovery = nil }
        }
    }
    @ObservationIgnored var terminalChildFailureGeneration: UInt64?
    var isTerminating = false
    private var environmentRefreshTask: Task<Void, Never>?
    private var lastEnvironmentRefresh: Date?
    private var logRefreshTask: Task<Void, Never>?
    var launchAgentEnableTask: Task<[UInt64: LaunchAgentEnableResult], Never>?
    var launchAgentEnableCurrentRequest: LaunchAgentEnableRequest?
    private var launchAgentEnablePendingRequest: LaunchAgentEnableRequest?
    private var launchAgentEnableNextInvocationID: UInt64 = 0
    var launchAgentDisableTask: Task<Void, Never>?
    private var launchAgentDisableGeneration: UInt64?
    private var launchAgentReadinessFailure: LaunchAgentReadinessFailure?
    private var launchAgentReadinessCandidate: LaunchAgentReadinessCandidate?
    private var launchAgentReadinessRevision: UInt64 = 0
    private var launchAgentInstallGeneration: UInt64?
    private var launchAgentFreshInstallGeneration: UInt64?
    private var profilePortConflict: String?
    private var lastObservedGatewayPID: Int32?
    /// Async readiness audits may outlive stop/restart. Only the current generation may publish
    /// their failure state or retain a PID for a later repair.
    var gatewayStartGeneration: UInt64 = 0 {
        didSet {
            self.canonicalUpdateStage = nil
            self.pendingExternalSnapshot = nil
        }
    }

    var gatewayStartTask: Task<Void, Never>?
    private var gatewayStartTaskGeneration: UInt64?
    private var gatewayStartTaskID: UUID?
    let childSupervisor: GatewayChildSupervisor
    var bundledUpdateTask: Task<BundledRuntimeUpdateResult, Error>?
    var bundledUpdateTaskID: UUID?
    var hostingChangeTask: Task<Void, Error>?
    var hostingChangeID: UUID?
    var hostingChangeInProgress = false
    var hostingRevision: UInt64 = 0
    #if DEBUG
    @ObservationIgnored private var testingHostingIsBundled: Bool?
    private var testingConnection: GatewayConnection?
    private var testingLaunchAgentDisableWaitHook: (() -> Void)?
    private var testingSkipControlChannelRefresh = false
    private var testingControlChannelRefreshForces: [Bool] = []
    #endif
    let logger = Logger(subsystem: "ai.openclaw", category: "gateway.process")

    private let logLimit = 20000 // characters to keep in-memory
    private let environmentRefreshMinInterval: TimeInterval = 30
    let readinessClock: any Clock<Duration>

    init(
        readinessClock: any Clock<Duration> = ContinuousClock(),
        childSupervisor: GatewayChildSupervisor = GatewayChildSupervisor())
    {
        self.readinessClock = readinessClock
        self.childSupervisor = childSupervisor
    }

    var hostsLocalGatewayWithRemotePrimary: Bool {
        CommandResolver.connectionModeIsRemote() && AppStateStore.shared.hostsLocalGatewayWithRemotePrimary
    }

    var connection: GatewayConnection {
        get async {
            #if DEBUG
            if let testingConnection { return testingConnection }
            #endif
            if CommandResolver.connectionModeIsRemote() {
                return await MacGatewayConnectionFleet.shared.localConnection()
            }
            return .shared
        }
    }

    enum ActivationSource {
        case request
        case recovery
    }

    func setActive(_ active: Bool) {
        // Startup, deep links, and installer activation are not an explicit Retry of an external Gateway.
        self.setActive(active, source: active && self.externalRecovery != nil ? .recovery : .request)
    }

    func setActive(_ active: Bool, source: ActivationSource) {
        guard !self.isTerminating else { return }
        if source == .request {
            // Only an explicit request releases a stale displayed owner. A bare activation must stay passive.
            if active, let recovery = self.externalRecovery {
                if let server = recovery.server, self.reportsActiveGateway,
                   !self.externalSnapshotIsCurrent(
                       .init(lease: server.lease, generation: recovery.generation),
                       connection: server.connection, port: recovery.port)
                {
                    self.existingGatewayDetails = nil
                    self.status = .stopped
                } else if self.status == .starting {
                    self.status = .stopped
                }
            }
            self.terminalChildFailureGeneration = nil
            if !active || !self.reportsActiveGateway { self.externalRecovery = nil }
        }
        if active, source == .recovery {
            guard self.desiredActive, !AppStateStore.shared.isPaused else { return }
        }
        if CommandResolver.connectionModeIsRemote(), !self.hostsLocalGatewayWithRemotePrimary {
            self.desiredActive = false
            self.stop()
            self.status = .stopped
            self.appendLog("[gateway] remote mode active; skipping local gateway\n")
            self.logger.info("gateway process skipped: remote mode active")
            return
        }
        if active, self.profilePortConflict != nil {
            // Background recovery cannot erase an ownership rejection and briefly
            // publish the rejected endpoint as ready before the next attach fails.
            guard source != .recovery else { return }
            self.profilePortConflict = nil
            Task { await GatewayEndpointStore.shared.setLocalUnavailableReason(nil) }
        }
        if active {
            do {
                _ = try GatewayEndpointStore.localEndpoint(
                    hostingBesideRemotePrimary: self.hostsLocalGatewayWithRemotePrimary)
            } catch let error as GatewayEndpointStore.LocalPortConflict {
                let conflict = error.localizedDescription
                if self.desiredActive { self.stop() }
                self.desiredActive = false
                self.recordProfilePortConflict(conflict)
                Task { await GatewayEndpointStore.shared.setLocalUnavailableReason(conflict) }
                return
            } catch {
                // Configuration can recover from a file edit. Only an ownership
                // conflict may latch endpoint unavailability and withdraw activation intent.
                if self.desiredActive {
                    // The invalid configuration may not resolve the attached port. Keep its recorded
                    // owner across this recoverable stop, not across an explicit request or pause.
                    let attachment = source == .recovery ? self.externalRecovery : nil
                    self.stop(preservingActivationIntent: true)
                    if let attachment {
                        // The old route constrains the wait, but its client and health no longer verify a server.
                        self.externalRecovery = ExternalGatewayRecovery(
                            port: attachment.port, generation: self.gatewayStartGeneration,
                            origin: attachment.origin, server: nil, awaitingConfigurationRepair: attachment.origin != nil)
                    }
                }
                self.desiredActive = true
                self.fail(error.localizedDescription)
                Task { await GatewayEndpointStore.shared.refresh() }
                return
            }
        }
        self.desiredActive = active
        self.refreshEnvironmentStatus()
        if active, self.hostingChangeInProgress { return }
        if active {
            if source == .recovery, self.recheckActiveGatewayForRecovery() { return }
            self.startIfNeeded()
        } else {
            self.stop()
        }
    }

    func ensureLaunchAgentEnabledIfNeeded() async -> Bool {
        guard !self.hostingChangeInProgress else { return false }
        guard self.gatewayHosting == .service else { return false }
        guard !CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary else { return false }
        guard self.desiredActive else { return false }
        guard self.profilePortConflict == nil else { return false }
        if GatewayLaunchAgentManager.isLaunchAgentWriteDisabled() {
            self.appendLog("[gateway] launchd auto-enable skipped (attach-only)\n")
            self.logger.info("gateway launchd auto-enable skipped (disable marker set)")
            return false
        }
        let port = GatewayEnvironment.gatewayPort()
        let result = await self.enableLaunchAgentIfNeeded(
            port: port,
            generation: self.gatewayStartGeneration)
        if let err = result.error {
            self.appendLog("[gateway] launchd auto-enable failed: \(err)\n")
        }
        return result.installed
    }

    func enableLaunchAgentIfNeeded(
        port: Int,
        generation expectedGeneration: UInt64? = nil,
        runtimeForUpdate: BundledRuntime? = nil,
        runtimeEnvironment: [String: String]? = nil,
        nodeMigration: ManagedNodeGatewayMigration.Candidate? = nil,
        serviceForRestoration: ServiceRestoration? = nil,
        expectedServiceAuthority: GatewayLaunchAgentManager.ServiceAuthority? = nil,
        mutationCheck: (@MainActor @Sendable () async throws -> Void)? = nil) async -> LaunchAgentEnableResult
    {
        do { try self.loadRetainedServiceForResume() } catch {
            return .failed(error.localizedDescription)
        }
        let generation = expectedGeneration ?? self.gatewayStartGeneration
        await self.waitForPendingLaunchAgentDisable()
        guard generation == self.gatewayStartGeneration else { return .skipped }
        self.launchAgentEnableNextInvocationID &+= 1
        let invocationID = self.launchAgentEnableNextInvocationID
        let request = LaunchAgentEnableRequest(
            port: port,
            allowUnconfigured: self.hostsLocalGatewayWithRemotePrimary,
            generation: generation,
            runtimeForUpdate: runtimeForUpdate,
            runtimeEnvironment: runtimeEnvironment,
            nodeMigration: nodeMigration,
            serviceForRestoration: serviceForRestoration,
            expectedServiceAuthority: expectedServiceAuthority,
            mutationCheck: mutationCheck,
            invocationIDs: [invocationID])
        if let task = self.launchAgentEnableTask {
            if var current = self.launchAgentEnableCurrentRequest,
               current.hasSameConfiguration(as: request)
            {
                // The in-flight request already represents the newest configuration. Drop an
                // older queued change so A -> B -> A cannot finish on B.
                current.invocationIDs.append(invocationID)
                self.launchAgentEnableCurrentRequest = current
                self.launchAgentEnablePendingRequest = nil
            } else if var pending = self.launchAgentEnablePendingRequest,
                      pending.hasSameConfiguration(as: request)
            {
                pending.invocationIDs.append(invocationID)
                self.launchAgentEnablePendingRequest = pending
            } else {
                self.launchAgentEnablePendingRequest = request
            }
            let results = await task.value
            return results[invocationID] ?? .skipped
        }

        self.launchAgentEnablePendingRequest = request
        let task = Task { @MainActor in
            await self.drainLaunchAgentEnableRequests()
        }
        self.launchAgentEnableTask = task
        let results = await task.value
        return results[invocationID] ?? .skipped
    }

    func waitForPendingLaunchAgentDisable() async {
        // A stop may already be uninstalling launchd. Wait until it finishes so a newer start's
        // attach/install is ordered last; loop because another stop can supersede it while waiting.
        while let disableTask = self.launchAgentDisableTask {
            #if DEBUG
            self.testingLaunchAgentDisableWaitHook?()
            #endif
            await disableTask.value
        }
    }

    private func drainLaunchAgentEnableRequests()
        async -> [UInt64: LaunchAgentEnableResult]
    {
        var results: [UInt64: LaunchAgentEnableResult] = [:]
        while let request = self.launchAgentEnablePendingRequest {
            self.launchAgentEnablePendingRequest = nil
            self.launchAgentEnableCurrentRequest = request
            let result = await self.performLaunchAgentEnable(request)
            let completedRequest = self.launchAgentEnableCurrentRequest ?? request
            for invocationID in completedRequest.invocationIDs {
                results[invocationID] = result
            }
            self.launchAgentEnableCurrentRequest = nil
        }
        // Clear the task before returning. A later caller then starts a fresh drain instead of
        // joining a completed task after the final pending-request check.
        self.launchAgentEnableTask = nil
        return results
    }

    private func performLaunchAgentEnable(_ request: LaunchAgentEnableRequest) async -> LaunchAgentEnableResult {
        if let candidate = request.nodeMigration {
            return await self.performManagedNodeMigration(candidate, generation: request.generation)
        }
        let error: String?
        if let restoration = request.serviceForRestoration {
            let cli = restoration.retained
            do { try await request.mutationCheck?() } catch { return .failed(error.localizedDescription) }
            guard self.isCurrentGatewayStart(request.generation), let bun = cli.prefix.first,
                  let runtime = cli.prefix.last.flatMap(BundledRuntime.init(serviceEntrypoint:))
            else { return .skipped }
            // Restoration keeps the retained executable; only the stable path needs this build's Bun.
            error = await GatewayLaunchAgentManager.runDaemonCommand(
                GatewayLaunchAgentManager.installArguments(
                    port: request.port,
                    allowUnconfigured: request.allowUnconfigured,
                    runtime: nil,
                    launchAgentExists: false) + ["--runtime", "bun", "--runtime-path", bun],
                runtime: restoration.installer,
                serviceRuntime: bun == runtime.serviceBun.path ? runtime : nil,
                restoring: cli,
                expectedServiceAuthority: request.expectedServiceAuthority,
                checkCurrent: request.mutationCheck)
        } else if let runtime = request.runtimeForUpdate {
            guard self.isCurrentGatewayStart(request.generation) else { return .skipped }
            error = await GatewayLaunchAgentManager.reinstallBundledRuntime(
                runtime: runtime,
                port: request.port,
                allowUnconfigured: request.allowUnconfigured,
                environment: request.runtimeEnvironment,
                expectedServiceAuthority: request.expectedServiceAuthority,
                checkCurrent: request.mutationCheck)
        } else {
            return await self.performLaunchAgentInstall(request)
        }
        if let error { return .failed(error) }
        self.launchAgentInstallGeneration = request.generation
        self.launchAgentFreshInstallGeneration = request.generation
        return .installedService
    }

    private func performLaunchAgentInstall(_ request: LaunchAgentEnableRequest) async -> LaunchAgentEnableResult {
        if let failure = self.nodeMigrationFailure {
            return .failed(failure)
        }
        // App startup and onboarding can request persistence together. One drain owns all installs;
        // a second forced install would kill the first Gateway during startup migrations.
        let launchAgent: GatewayLaunchAgentManager.LoadedGatewayState?
        do {
            launchAgent = try await GatewayLaunchAgentManager.loadedGatewayState(
                port: request.port,
                allowUnconfigured: request.allowUnconfigured)
        } catch {
            let reason = error.localizedDescription
            self.appendLog("[gateway] launchd inspection failed: \(reason); waiting for readiness\n")
            return .deferred(reason)
        }
        guard let launchAgent else {
            self.appendLog("[gateway] launchd status unavailable; deferring installation\n")
            return .skipped
        }
        // Pair one launchd snapshot with a current listener read. A PID that starts after the
        // status read cannot look reusable, so the ownership guard preserves it instead of forcing
        // an install; a reusable PID from this same snapshot receives its readiness cycle below.
        let listener = await PortGuardian.shared.describe(port: request.port)
        guard !self.hostingChangeInProgress else { return .skipped }
        // Stop waits for the admitted install before disabling; it only discards queued requests.
        guard request.allowUnconfigured == self.hostsLocalGatewayWithRemotePrimary
        else { return .skipped }
        if let listener {
            guard listener.pid == launchAgent.runningPID else {
                // A healthy manually started Gateway may be attached without becoming app-owned.
                // Persistence checks and retained repair markers must not replace it.
                return .skipped
            }
        }

        var isReadinessRepair = false
        if let pid = launchAgent.reusablePID {
            let failure = LaunchAgentReadinessFailure(port: request.port, pid: pid)
            if self.launchAgentReadinessFailure != failure {
                // A new launchd PID may still be running migrations. It must fail one complete
                // readiness cycle before a later retry is allowed to replace it.
                self.setLaunchAgentReadinessState(
                    candidate: LaunchAgentReadinessCandidate(
                        failure: failure,
                        generation: request.generation),
                    failure: nil)
                return .skipped
            }

            isReadinessRepair = true
            self.appendLog(
                "[gateway] launchd pid \(pid) failed readiness on port \(request.port); repairing\n")
            self.logger.warning(
                "gateway launchd pid=\(pid) failed readiness on port=\(request.port); repairing")
        }
        self.setLaunchAgentReadinessState(candidate: nil, failure: nil)
        self.appendLog(
            "[gateway] enabling launchd job (\(gatewayLaunchdLabel)) on port \(request.port)\n")
        if let error = await GatewayLaunchAgentManager.set(
            enabled: true,
            port: request.port,
            allowUnconfigured: request.allowUnconfigured,
            whenMissingCLI: self.retainedServiceCLI)
        {
            return .failed(error)
        }
        // Keep replacement evidence until a healthy audit refreshes the control channel. Startup
        // and persistence calls coalesce, so the later caller may not receive `installed` itself.
        self.launchAgentInstallGeneration = request.generation
        self.launchAgentFreshInstallGeneration = isReadinessRepair ? nil : request.generation
        return .installedService
    }

    private func resolveLaunchAgentReadinessFailure(
        port: Int,
        startingPID: Int32?,
        freshInstall: Bool = false) async -> GatewayReadinessFailure?
    {
        guard let state = try? await GatewayLaunchAgentManager.loadedGatewayState(
            port: port,
            allowUnconfigured: self.hostsLocalGatewayWithRemotePrimary)
        else {
            return nil
        }
        if state.runningPID == nil,
           let lastError = state.lastError,
           lastError.hasPrefix("Gateway ownership could not be verified."),
           await PortGuardian.shared.describe(port: port) == nil
        {
            // Recent logs explain a refused start; they never authorize service repair.
            return .serviceInspection("Recent Gateway log error (may be from an earlier run): \(lastError)")
        }
        guard let pid = state.reusablePID,
              pid == startingPID || (startingPID == nil && freshInstall)
        else { return nil }
        // A stable launchd PID that owns the port can still have a wedged health RPC. A listener
        // owned by anyone else is protected and surfaced through the attach path instead.
        if let listener = await PortGuardian.shared.describe(port: port), listener.pid != pid {
            return nil
        }
        return .timeoutWithRepairEvidence(LaunchAgentReadinessFailure(port: port, pid: pid))
    }

    func setLaunchAgentReadinessState(
        candidate: LaunchAgentReadinessCandidate?,
        failure: LaunchAgentReadinessFailure?)
    {
        self.launchAgentReadinessCandidate = candidate
        self.launchAgentReadinessFailure = failure
        self.launchAgentReadinessRevision &+= 1
    }

    private var reportsActiveGateway: Bool {
        switch self.status {
        case .attachedExisting, .running: true
        case .stopped, .starting, .failed: false
        }
    }

    func reconcileExternalGatewaySnapshot(_ lease: GatewayConnection.ServerLease, connection: GatewayConnection) {
        let receipt = ExternalGatewaySnapshot(lease: lease, generation: self.gatewayStartGeneration)
        guard self.pendingExternalSnapshot?.receipt != receipt else { return }
        // An in-flight absence check can still revoke the display; join it before deciding this is a replay.
        if self.gatewayStartTask == nil, self.reportsActiveGateway, self.externalRecovery?.server?.lease == lease {
            return
        }
        let port = GatewayEnvironment.gatewayPort()
        let candidate = ExternalGatewayOrigin(connection: connection, route: lease.route)
        if let recovery = self.externalRecovery, let previous = recovery.origin,
           previous.connection === connection, previous != candidate,
           !Task.isCancelled, self.isCurrentGatewayStart(recovery.generation),
           self.isLocalExternalConnection(connection), self.allowsExternalGatewayAttachment(on: port),
           connection.selectedEndpointRevision != nil, connection.serverLeaseMatchesCurrentState(lease)
        {
            // A selected hello retires the old configured client, not its no-launch restriction.
            if self.reportsActiveGateway {
                self.existingGatewayDetails = nil
                self.status = .stopped
            }
            // Only the connection that replaced its own learned pin can attest to that settings change.
            // Both a same-settings client and a renewed client must earn health and listener attribution anew.
            guard recovery.port == port, self.isLocalReadinessRoute(lease.route, port: port),
                  lease.route.hasSameEndpointSettings(as: previous.route) ||
                  connection.serverLease(lease, isLearnedPinRenewalOf: previous.route) else { return }
            self.externalRecovery = ExternalGatewayRecovery(
                port: port, generation: recovery.generation, origin: candidate, server: nil)
        }
        if self.externalRecovery?.origin == nil {
            // The admitted hello proves a responder even if this socket retires before its first health reply.
            // Leave that first read to startup or HealthStore; the hello itself cannot publish readiness.
            guard self.externalSnapshotIsCurrent(receipt, connection: connection, port: port),
                  self.admitExternalResponder(candidate, port: port)
            else { return }
            self.pendingExternalSnapshot = PendingExternalSnapshot(receipt: receipt)
            return
        }
        self.reconcileExternalGateway(receipt, connection: connection)
    }

    func reconcileExternalGatewayHealth(
        _ data: Data, lease: GatewayConnection.ServerLease, connection: GatewayConnection)
    {
        self.observeLeasedExternalHealth(ExternalGatewayHealth(data), lease: lease, connection: connection)
    }

    @discardableResult
    func invalidateExternalGatewayHealth(
        _ lease: GatewayConnection.ServerLease, connection: GatewayConnection, responded: Bool = false) -> Bool
    {
        self.observeLeasedExternalHealth(responded ? .notReady : .inconclusive, lease: lease, connection: connection)
    }

    @discardableResult
    private func observeLeasedExternalHealth(
        _ observation: ExternalGatewayHealth, lease: GatewayConnection.ServerLease, connection: GatewayConnection) -> Bool
    {
        let server = self.externalRecovery?.server
        let displayed = self.reportsActiveGateway && server?.connection === connection && server?.lease == lease
        if displayed {
            switch observation {
            case .ready where self.gatewayStartTask == nil && self.pendingExternalSnapshot == nil, .inconclusive:
                return false
            default: break
            }
        }
        let receipt = ExternalGatewaySnapshot(lease: lease, generation: self.gatewayStartGeneration)
        guard let port = lease.route.url.port,
              self.externalSnapshotIsCurrent(receipt, connection: connection, port: port)
        else { return false }
        if case .inconclusive = observation {
            // Transport uncertainty can invalidate a buffered success, but never establishes a responder or starts work.
            guard let pending = self.pendingExternalSnapshot, pending.receipt == receipt else { return false }
            pending.observeHealth(observation)
            return true
        }
        guard self.admitExternalResponder(.init(connection: connection, route: lease.route), port: port)
        else { return false }
        if displayed, case .notReady = observation {
            // The server remains the external owner. Retire the display and every older validation, even if
            // the socket subsequently disappears. Wait for real leased health; do not issue a replacement probe.
            let pending = PendingExternalSnapshot(receipt: receipt)
            pending.observeHealth(.notReady)
            self.pendingExternalSnapshot = pending
            self.setLaunchAgentReadinessState(candidate: nil, failure: nil)
            self.existingGatewayDetails = nil
            self.status = .stopped
            if pending.hasUncheckedRejection {
                self.reconcileExternalGateway(receipt, connection: connection)
            }
            return true
        }
        if self.pendingExternalSnapshot?.receipt != receipt {
            self.pendingExternalSnapshot = PendingExternalSnapshot(receipt: receipt)
        }
        guard let pending = self.pendingExternalSnapshot else { return false }
        let firstHealth = pending.health == nil
        pending.observeHealth(observation)
        if !pending.reconciling, firstHealth || observation.readyData != nil || pending.hasUncheckedRejection {
            self.reconcileExternalGateway(receipt, connection: connection)
        }
        return true
    }

    // An address that can be bound here is not necessarily a destination on this machine.
    // In particular, wildcard binds and other machines on the same LAN/tailnet are not local peers.
    nonisolated static func isLocalReadinessHost(_ host: String?, interfaceIPv4: () -> [String]) -> Bool {
        guard let host, !host.isEmpty, !host.contains("%"), !host.contains(where: \.isWhitespace) else { return false }
        let literal = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !["::", "::.", "0.0.0.0", "0.0.0.0."].contains(literal) else { return false }
        return LoopbackHost.isLoopbackHost(host) || interfaceIPv4().contains(host)
    }

    private func isLocalReadinessRoute(_ route: GatewayConnection.Route, port: Int) -> Bool {
        route.url.port == port && Self.isLocalReadinessHost(route.url.host, interfaceIPv4: self.readinessInterfaceIPv4)
    }

    private func isLocalExternalConnection(_ connection: GatewayConnection) -> Bool {
        #if DEBUG
        if let testingConnection { return testingConnection === connection }
        #endif
        return connection === GatewayConnection.shared
    }

    // App hosting excludes a retained or installed service. A cached installation owner alone
    // does not supervise the process that answered after our last child stopped.
    private func hasNoGatewaySupervisor(generation: UInt64) -> Bool {
        self.gatewayHosting == .app && !self.hasAppHostedGateway &&
            self.launchAgentEnableTask == nil && self.launchAgentInstallGeneration != generation
    }

    private func allowsExternalGatewayAttachment(on port: Int) -> Bool {
        !self.hostingChangeInProgress && self.profilePortConflict == nil &&
            self.usesLocalPrimaryForReadiness && !AppStateStore.shared.isPaused &&
            GatewayEnvironment.gatewayPort() == port && GatewayEnvironment.profileGatewayPortConflict() == nil &&
            self.hasNoGatewaySupervisor(generation: self.gatewayStartGeneration)
    }

    private func externalSnapshotIsCurrent(
        _ receipt: ExternalGatewaySnapshot, connection: GatewayConnection, port: Int) -> Bool
    {
        let origin = ExternalGatewayOrigin(connection: connection, route: receipt.lease.route)
        guard self.canObserveExternalResponder(origin, port: port, generation: receipt.generation) else { return false }
        return connection.serverLeaseMatchesCurrentState(receipt.lease)
    }

    private func externalListenerDescriptor(
        _ receipt: ExternalGatewaySnapshot, connection: GatewayConnection, port: Int,
        forProfileRejectionCheck: Bool = false) async -> PortGuardian.Descriptor?
    {
        guard let host = receipt.lease.route.url.host,
              self.externalSnapshotIsCurrent(receipt, connection: connection, port: port) else { return nil }
        let listener = await self.readinessListenerDescriptor(port, host)
        guard await connection.isCurrentServerLease(receipt.lease),
              self.externalSnapshotIsCurrent(receipt, connection: connection, port: port) else { return nil }
        if !forProfileRejectionCheck, let previous = self.externalRecovery?.server, previous.lease == receipt.lease,
           previous.listenerPID != listener?.pid
        {
            // A new listener matters for profile custody, but an old socket cannot certify its readiness.
            return nil
        }
        return listener
    }

    /// Startup may supply the idle first hello's health read; once observed or reconciling, that receipt owns publication.
    private func pendingSnapshotOwnsAttachment(port: Int, generation: UInt64) -> Bool {
        guard let origin = self.externalRecovery?.origin, let pending = self.pendingExternalSnapshot,
              pending.reconciling || pending.health != nil, pending.receipt.generation == generation else { return false }
        return self.externalSnapshotIsCurrent(pending.receipt, connection: origin.connection, port: port)
    }

    private func reconcileExternalGateway(
        _ receipt: ExternalGatewaySnapshot, connection: GatewayConnection, observedPresent: Bool = false)
    {
        let lease = receipt.lease
        guard let recovery = self.externalRecovery, recovery.origin != nil else { return }
        let port = recovery.port
        let isEligible: @MainActor @Sendable () -> Bool = {
            self.externalRecovery?.origin != nil &&
                self.externalSnapshotIsCurrent(receipt, connection: connection, port: port)
        }
        guard isEligible() else { return }
        if self.pendingExternalSnapshot?.receipt != receipt {
            self.pendingExternalSnapshot = PendingExternalSnapshot(receipt: receipt)
        }
        guard let pending = self.pendingExternalSnapshot, !pending.reconciling else { return }
        pending.reconciling = true
        let canAttach: @MainActor @Sendable () -> Bool = {
            self.pendingExternalSnapshot === pending && isEligible()
        }

        // A passive .present lookup schedules this successor and returns; never await it from its predecessor.
        let priorStart = self.gatewayStartTask
        let priorDisable = self.launchAgentDisableTask
        let observedStatus = self.status
        let observedRevision = self.launchAgentReadinessRevision
        self.beginGatewayStartTask(generation: receipt.generation) {
            defer { pending.reconciling = false }
            await priorStart?.value
            guard canAttach() else { return }
            await priorDisable?.value
            guard canAttach() else { return }
            // A joined startup/disable can change its own display. Only reuse presence from the same display.
            let status = self.status
            let revision = self.launchAgentReadinessRevision
            let evidenceIsCurrent = {
                canAttach() && self.status == status && self.launchAgentReadinessRevision == revision
            }
            guard await connection.isCurrentServerLease(lease), evidenceIsCurrent(),
                  self.admitExternalResponder(.init(connection: connection, route: lease.route), port: port)
            else { return }
            if observedPresent, observedStatus != status || observedRevision != revision { return }
            let listener: PortGuardian.Descriptor
            var useObservedPresence = observedPresent
            while true {
                let healthRevision = pending.health?.revision
                let presence = useObservedPresence ? .present : await self.recoveryListenerPresence(port)
                guard evidenceIsCurrent() else { return }
                if presence == .present,
                   let current = await self.externalListenerDescriptor(
                       receipt, connection: connection, port: port, forProfileRejectionCheck: pending.hasUncheckedRejection)
                {
                    guard evidenceIsCurrent() else { return }
                    listener = current
                    break
                }
                guard evidenceIsCurrent() else { return }
                // A negative named-profile reply can arrive during an inconclusive lookup. Retry only
                // for new evidence; a stable rejection or unknown listener must not spin.
                if pending.health?.revision != healthRevision,
                   pending.hasUncheckedRejection || (presence == .absent && pending.health?.observation.readyData != nil)
                {
                    useObservedPresence = false
                    continue
                }
                if presence == .absent {
                    self.existingGatewayDetails = nil
                    if self.status == .starting || self.reportsActiveGateway { self.status = .stopped }
                }
                return
            }
            // A responder may decline health; its verified listener still has to belong to this profile.
            guard await self.profileOwnsGateway(
                listener, port: port, startGeneration: receipt.generation,
                routeIsCurrent: { await connection.isCurrentServerLease(lease) },
                ifEligible: evidenceIsCurrent),
                evidenceIsCurrent() else { return }
            pending.needsProfileOwnershipCheck = false
            if self.status == .starting || self.reportsActiveGateway {
                // A persistent forward can keep its listener PID while the Gateway behind it restarts.
                if self.reportsActiveGateway, self.externalRecovery?.server?.lease == lease,
                   pending.health == nil
                {
                    self.pendingExternalSnapshot = nil
                    return
                }
                self.existingGatewayDetails = nil
                self.status = .stopped
            }
            let publicationStatus = self.status
            let mayPublish = {
                canAttach() && self.status == publicationStatus && self.launchAgentReadinessRevision == revision
            }
            let context = self.gatewayReadinessContext(
                purpose: .attach, port: port, generation: receipt.generation, readinessPID: listener.pid)
            if pending.health == nil {
                // Only an unobserved hello needs a probe. A real ControlChannel read can arrive while it runs.
                let method = GatewayConnection.Method.health.rawValue
                let observation: ExternalGatewayHealth?
                do {
                    let reply = try await connection.request(
                        method: method, params: nil, timeoutMs: 1500, ifCurrentServerLease: lease)
                    observation = ExternalGatewayHealth(reply)
                } catch {
                    if self.probeFailureIsCancellation(error) {
                        observation = nil
                    } else {
                        observation = (error as? GatewayResponseError)?.method == method ? .notReady : .inconclusive
                    }
                }
                guard mayPublish() else { return }
                if let observation { pending.observeHealth(observation) }
            }
            while mayPublish(), let observed = pending.health, let data = observed.observation.readyData {
                let stillCurrent = {
                    mayPublish() && pending.health?.revision == observed.revision
                }
                guard let current = await self.externalListenerDescriptor(receipt, connection: connection, port: port),
                      current.pid == listener.pid
                else { return }
                guard stillCurrent() else { continue }
                let terminal = GatewayReadinessTerminal.externalReady(
                    instance: current, startingPID: listener.pid, snapshot: decodeHealthSnapshot(from: data),
                    server: ExternalGatewayServer(connection: connection, lease: lease))
                let published = await self.publishGatewayReadinessTerminal(
                    terminal, context: context, snapshotIsEligible: stillCurrent)
                if published { return }
                // Retry publication only for evidence delivered during validation; never re-probe.
                if stillCurrent() { return }
            }
        }
    }

    private var usesLocalPrimaryForReadiness: Bool {
        AppStateStore.shared.connectionMode == .local && !CommandResolver.connectionModeIsRemote()
    }

    private func retireReadinessAfterPrimarySwitch() {
        guard !Task.isCancelled, let recovery = self.externalRecovery, recovery.origin != nil,
              self.isCurrentGatewayStart(recovery.generation), !AppStateStore.shared.isPaused else { return }
        if self.hostsLocalGatewayWithRemotePrimary {
            guard recovery.server != nil || self.pendingExternalSnapshot != nil else { return }
            // The prior responder still vetoes a child, but the primary no longer speaks for the local port.
            self.externalRecovery?.server = nil
            self.pendingExternalSnapshot = nil
        } else {
            // A companion's generic readiness cannot certify the primary after switching back either.
            guard self.usesLocalPrimaryForReadiness, recovery.server == nil, self.reportsActiveGateway else { return }
        }
        self.existingGatewayDetails = nil
        if self.status == .starting || self.reportsActiveGateway { self.status = .stopped }
    }

    /// Transport recovery must not take over an externally hosted Gateway during its restart.
    private func recheckActiveGatewayForRecovery() -> Bool {
        self.retireReadinessAfterPrimarySwitch()
        let port = GatewayEnvironment.gatewayPort()
        if let recovery = self.externalRecovery, recovery.origin != nil, recovery.port != port,
           self.gatewayHosting == .app
        {
            // The old route still prevents launch, but is no longer the displayed attachment.
            self.existingGatewayDetails = nil
            if self.status == .starting || self.reportsActiveGateway { self.status = .stopped }
            return true
        }
        if self.externalRecovery?.port != port || self.gatewayHosting != .app {
            self.externalRecovery = nil
        }
        guard self.reportsActiveGateway || self.externalRecovery?.port == port else { return false }
        guard !self.hasAppHostedGateway else { return false }
        guard self.gatewayStartTask == nil else { return true }
        let observed = self.status
        let generation = self.gatewayStartGeneration
        let revision = self.launchAgentReadinessRevision
        let origin = self.externalRecovery?.origin
        self.beginGatewayStartTask(generation: generation) { [weak self] in
            guard let self else { return }
            let presence = await self.recoveryListenerPresence(port)
            let observationIsCurrent = {
                !Task.isCancelled && self.status == observed && self.isCurrentGatewayStart(generation) &&
                    self.launchAgentReadinessRevision == revision && self.externalRecovery?.origin == origin &&
                    port == GatewayEnvironment.gatewayPort()
            }
            guard observationIsCurrent() else { return }
            switch presence {
            case .unknown:
                return
            case .present:
                if let previous = self.externalRecovery?.server {
                    let sameRoute = await previous.connection.isCurrentRoute(previous.lease.route)
                    guard observationIsCurrent(), self.externalRecovery?.server?.lease == previous.lease else { return }
                    if !sameRoute || AppStateStore.shared.connectionMode != .local ||
                        !self.isLocalExternalConnection(previous.connection) ||
                        !previous.connection.serverLeaseMatchesCurrentRoute(previous.lease)
                    {
                        // Retire the display, not the responder's no-launch authority. Do not probe its replacement.
                        if self.reportsActiveGateway {
                            self.existingGatewayDetails = nil
                            self.status = .stopped
                        }
                        return
                    }
                }
                if let origin, let pending = self.pendingExternalSnapshot,
                   self.externalSnapshotIsCurrent(pending.receipt, connection: origin.connection, port: port)
                {
                    if !pending.reconciling {
                        self.reconcileExternalGateway(
                            pending.receipt, connection: origin.connection, observedPresent: true)
                    }
                    return
                }
                guard !self.reportsActiveGateway, self.externalRecovery?.port == port else { return }
                await self.waitForPendingLaunchAgentDisable()
                guard observationIsCurrent(), self.externalRecovery?.port == port else { return }
                _ = await self.attachExistingGatewayIfAvailable(port: port, startGeneration: generation)
            case .absent:
                self.existingGatewayDetails = nil
                if self.status != .stopped { self.status = .stopped }
                guard self.externalRecovery?.port != port else { return }
                self.startIfNeeded()
            }
        }
        return true
    }

    func startIfNeeded(appRuntime: BundledRuntime? = nil) {
        guard self.desiredActive, !self.isTerminating, !self.hostingChangeInProgress else { return }
        if let recovery = self.externalRecovery {
            if self.gatewayHosting == .app, recovery.preventsAppHostedStart(on: GatewayEnvironment.gatewayPort()) {
                if !self.reportsActiveGateway { _ = self.recheckActiveGatewayForRecovery() }
                return
            }
            self.externalRecovery = nil
        }
        do {
            try self.loadRetainedServiceForResume()
        } catch {
            self.fail(error.localizedDescription)
            return
        }
        guard !CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary else {
            self.status = .stopped
            return
        }
        if BundledRuntime.isBundledApp,
           AppDefaults.standard.string(forKey: GatewayHosting.defaultsKey) == nil
        {
            AppDefaults.standard.set(self.gatewayHosting.rawValue, forKey: GatewayHosting.defaultsKey)
        }
        guard OpenClawConfigFile.migrateRetiredAppMetadataForGatewayStart() else {
            let message =
                "Could not repair retired macOS config metadata. Run `openclaw doctor --fix`, then retry."
            self.fail(message)
            self.appendLog("[gateway] \(message)\n")
            self.logger.error("gateway config metadata migration failed")
            return
        }
        // Many surfaces can call `setActive(true)` in quick succession (startup, Canvas, health checks).
        // Avoid concurrent startup tasks that can thrash launchd and flap the port.
        switch self.status {
        case .starting, .running, .attachedExisting:
            return
        case .stopped, .failed:
            break
        }
        self.status = .starting
        self.gatewayStartGeneration &+= 1
        let startGeneration = self.gatewayStartGeneration
        let startPort = GatewayEnvironment.gatewayPort()

        // First try to attach to an already-running Gateway before enabling launchd.
        self.beginGatewayStartTask(generation: startGeneration) { [weak self] in
            guard let self else { return }
            await self.attemptManagedNodeMigration(generation: startGeneration)
            if self.settleAppHostedStartAfterPortChange(generation: startGeneration, port: startPort) { return }
            let attached = await self.attachExistingGatewayAfterPendingDisable(
                port: self.gatewayHosting == .app ? startPort : nil,
                startGeneration: startGeneration)
            // Attachment also returns handled when its original port changes while suspended.
            if self.settleAppHostedStartAfterPortChange(generation: startGeneration, port: startPort) || attached {
                return
            }
            if let failure = self.nodeMigrationFailure {
                self.fail(failure)
                return
            }
            if self.gatewayHosting == .app {
                guard self.permitsAppHostedChildStart(generation: startGeneration, port: startPort) else { return }
                await self.startAppHostedGateway(startGeneration: startGeneration, port: startPort, runtime: appRuntime)
            } else {
                await self.enableLaunchdGateway(startGeneration: startGeneration)
            }
        }
    }

    func beginGatewayStartTask(
        generation: UInt64,
        operation: @escaping @MainActor @Sendable () async -> Void)
    {
        let taskID = UUID()
        self.gatewayStartTaskID = taskID
        self.gatewayStartTaskGeneration = generation
        self.gatewayStartTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.gatewayStartTaskID == taskID {
                    self.gatewayStartTask = nil
                    self.gatewayStartTaskGeneration = nil
                    self.gatewayStartTaskID = nil
                }
            }
            await operation()
        }
    }

    func waitForStartupAttempt() async {
        // Persistence/repair follows the complete attach-or-start decision. This prevents the
        // automatic ensure path from replacing a PID while startup is accepting that same PID.
        while let task = self.gatewayStartTask {
            await task.value
        }
        await self.waitForPendingLaunchAgentDisable()
    }

    func stop(
        preservingActivationIntent: Bool = false,
        expectedServiceAuthority: GatewayLaunchAgentManager.ServiceAuthority? = nil,
        mutationCheck: (@MainActor @Sendable () async throws -> Void)? = nil)
    {
        self.nodeMigrationCompleted = false
        self.nodeMigrationVersionUpdated = false
        self.externalRecovery = nil
        self.gatewayStartGeneration &+= 1
        let stopGeneration = self.gatewayStartGeneration
        if !preservingActivationIntent { self.terminalChildFailureGeneration = nil }
        do { try self.initializeGatewayHosting() } catch {
            self.lastFailureReason = error.localizedDescription
            self.status = .failed(error.localizedDescription)
            return
        }
        let hosting = self.gatewayHosting
        self.nodeMigrationFailure = nil
        self.nodeMigrationAttempted = false
        if !preservingActivationIntent { self.desiredActive = false }
        self.existingGatewayDetails = nil
        self.lastFailureReason = nil
        self.setLaunchAgentReadinessState(candidate: nil, failure: nil)
        self.launchAgentInstallGeneration = nil
        self.launchAgentFreshInstallGeneration = nil
        // Queued work belongs to the previous lifecycle. The active enable cannot be cancelled
        // safely, so the disable waits for its drain and wins unless a newer start supersedes it.
        self.launchAgentEnablePendingRequest = nil
        let enableTask = self.launchAgentEnableTask
        self.status = .stopped
        self.logger.info(
            "gateway stop requested (profile \(AppProfile.current.name ?? "default"), \(hosting.rawValue) hosting)")
        let priorDisableTask = self.launchAgentDisableTask
        let disableTask = Task { @MainActor in
            _ = await priorDisableTask?.value
            _ = await enableTask?.value
            defer {
                if self.launchAgentDisableGeneration == stopGeneration {
                    self.launchAgentDisableTask = nil
                    self.launchAgentDisableGeneration = nil
                }
            }
            if self.launchAgentDisableGeneration == stopGeneration {
                let failure: String?
                do {
                    try await mutationCheck?()
                    guard self.launchAgentDisableGeneration == stopGeneration else { return }
                    // A service can be installed while our child still runs. Pause owns both teardowns.
                    await self.childSupervisor.stop()
                    guard self.launchAgentDisableGeneration == stopGeneration else { return }
                    if hosting == .service {
                        try await mutationCheck?()
                        guard self.launchAgentDisableGeneration == stopGeneration else { return }
                        // A published paused installation has no plist or resume record. Keep
                        // its always-on intent without probing, capturing credentials, or uninstalling.
                        if try self.shouldDeferLegacyServiceWhilePaused() { return }
                        if self.installation == .external { return }
                        let custody = try await self.retainManagedServiceForResume(
                            expectedServiceAuthority: expectedServiceAuthority)
                        guard self.launchAgentDisableGeneration == stopGeneration else { return }
                        // Passive stop owns only the captured profile definition. A direct low-level
                        // disable still handles label-based ghost recovery when explicitly requested.
                        if custody.authority.definition.plist == nil {
                            failure = nil
                        } else if custody.migrationPending {
                            self.appendLog("[gateway] Pin migration pending; runtime preserved. Run openclaw doctor.\n")
                            failure = await GatewayLaunchAgentManager.runDaemonCommand(
                                ["stop"], expectedServiceAuthority: custody.authority, checkCurrent: mutationCheck)
                        } else {
                            failure = self.launchAgentDisableGeneration == stopGeneration
                                ? await GatewayLaunchAgentManager.set(
                                    enabled: false,
                                    port: GatewayEnvironment.gatewayPort(),
                                    expectedServiceAuthority: custody.authority,
                                    checkCurrent: mutationCheck)
                                : nil
                        }
                    } else {
                        failure = nil
                    }
                } catch {
                    failure = error.localizedDescription
                }
                if let failure, self.launchAgentDisableGeneration == stopGeneration {
                    self.lastFailureReason = failure
                    self.status = .failed(failure)
                }
            }
        }
        self.launchAgentDisableGeneration = stopGeneration
        self.launchAgentDisableTask = disableTask
    }

    func clearLastFailure() {
        self.lastFailureReason = nil
    }

    func fail(_ reason: String) {
        self.status = .failed(reason)
        self.lastFailureReason = reason
    }

    func refreshEnvironmentStatus(force: Bool = false) {
        let now = Date()
        if !force {
            if self.environmentRefreshTask != nil { return }
            if let last = self.lastEnvironmentRefresh,
               now.timeIntervalSince(last) < self.environmentRefreshMinInterval
            {
                return
            }
        }
        self.lastEnvironmentRefresh = now
        self.environmentRefreshTask = Task { [weak self] in
            let status = await GatewayEnvironment.check()
            guard let self else { return }
            self.environmentStatus = status
            self.environmentRefreshTask = nil
        }
    }

    func refreshLog() {
        guard self.logRefreshTask == nil else { return }
        let path = GatewayLaunchAgentManager.launchdGatewayLogPath()
        let limit = self.logLimit
        self.logRefreshTask = Task { [weak self] in
            let log = await Task.detached(priority: .utility) {
                Self.readGatewayLog(path: path, limit: limit)
            }.value
            guard let self else { return }
            if !log.isEmpty {
                self.log = log
            }
            self.logRefreshTask = nil
        }
    }

    // MARK: - Internals

    func isCurrentGatewayStart(_ generation: UInt64) -> Bool {
        !self.isTerminating && self.desiredActive && self.gatewayStartGeneration == generation
    }

    func permitsAppHostedChildStart(generation: UInt64, port: Int) -> Bool {
        !Task.isCancelled && self.isCurrentGatewayStart(generation) && !AppStateStore.shared.isPaused &&
            (!CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary) &&
            self.gatewayHosting == .app && self.profilePortConflict == nil &&
            GatewayEnvironment.gatewayPort() == port && GatewayEnvironment.profileGatewayPortConflict() == nil &&
            self.externalRecovery?.preventsAppHostedStart(on: port) != true
    }

    @discardableResult
    func settleAppHostedStartAfterPortChange(generation: UInt64, port: Int) -> Bool {
        self.gatewayHosting == .app && self.settleStartAfterPortChange(
            generation: generation, from: port, to: GatewayEnvironment.gatewayPort())
    }

    @discardableResult
    private func settleStartAfterPortChange(generation: UInt64, from port: Int, to currentPort: Int) -> Bool {
        guard currentPort != port else { return false }
        return self.settleStartAfterConfigurationChange(
            generation: generation, currentPort: currentPort,
            reason: "The Gateway port changed from \(port) to \(currentPort) during startup. " +
                "Retry to start the Gateway on the configured port.")
    }

    @discardableResult
    private func settleStartAfterConfigurationChange(generation: UInt64, currentPort: Int, reason: String) -> Bool {
        guard self.status == .starting, !Task.isCancelled, self.isCurrentGatewayStart(generation),
              !AppStateStore.shared.isPaused, !self.hostingChangeInProgress, !self.hasAppHostedGateway,
              !CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary
        else { return false }
        if self.gatewayHosting == .app, self.externalRecovery?.preventsAppHostedStart(on: currentPort) == true {
            self.status = .stopped
        } else {
            self.fail(reason)
        }
        return true
    }

    private func isCurrentGatewayReadiness(_ context: GatewayReadinessContext) -> Bool {
        if context.migrationDrain {
            // Stop waits for this drain: finish rollback verification before uninstalling,
            // even when a newer lifecycle has already withdrawn activation intent.
            return !Task.isCancelled && self.launchAgentEnableCurrentRequest?.nodeMigration != nil &&
                self.launchAgentEnableCurrentRequest?.generation == context.generation
        }
        if case .child = context.purpose,
           self.childSupervisor.processIdentifier != context.readinessPID
        { return false }
        return !Task.isCancelled &&
            self.isCurrentGatewayStart(context.generation) &&
            self.launchAgentReadinessRevision == context.readinessRevision &&
            self.launchAgentReadinessCandidate == context.readinessCandidate
    }

    private func attachExistingGatewayAfterPendingDisable(
        port requestedPort: Int? = nil,
        startGeneration: UInt64) async -> Bool
    {
        // A gateway that is still reachable during uninstall is not reusable. Let the stop finish
        // before attachment so the new lifecycle cannot latch onto a process launchd then removes.
        await self.waitForPendingLaunchAgentDisable()
        guard self.isCurrentGatewayStart(startGeneration) else { return true }
        if let requestedPort, self.gatewayHosting == .app, requestedPort != GatewayEnvironment.gatewayPort() {
            self.settleAppHostedStartAfterPortChange(generation: startGeneration, port: requestedPort)
            return true
        }
        return await self.attachExistingGatewayIfAvailable(
            port: requestedPort,
            startGeneration: startGeneration)
    }

    /// Attempt to connect to an already-running gateway on the configured port.
    /// If successful, mark status as attached and skip launchd startup.
    func attachExistingGatewayIfAvailable(
        port requestedPort: Int? = nil,
        startGeneration: UInt64) async -> Bool
    {
        let configuredPort = GatewayEnvironment.gatewayPort()
        let port = requestedPort ?? configuredPort
        let status = self.status
        let revision = self.launchAgentReadinessRevision
        let mayAttach = {
            guard self.isCurrentGatewayStart(startGeneration), self.status == status,
                  self.launchAgentReadinessRevision == revision,
                  !self.pendingSnapshotOwnsAttachment(port: port, generation: startGeneration)
            else { return false }
            let currentPort = GatewayEnvironment.gatewayPort()
            if currentPort != configuredPort, self.gatewayHosting == .service {
                self.settleStartAfterPortChange(generation: startGeneration, from: configuredPort, to: currentPort)
            }
            return currentPort == configuredPort
        }
        guard mayAttach() else { return true }
        let initial = self.gatewayReadinessContext(purpose: .attach, port: port, generation: startGeneration)
        let external = self.shouldBindExternalServer(initial)
        let taskID = self.gatewayStartTaskID
        @MainActor func routeIsCurrent(_ origin: ExternalGatewayOrigin?) async -> Bool {
            guard let origin else { return true }
            guard await origin.connection.isCurrentRoute(origin.route) else {
                if self.gatewayStartTaskID == taskID, self.shouldBindExternalServer(initial), mayAttach() {
                    self.settleStartAfterConfigurationChange(
                        generation: startGeneration, currentPort: configuredPort,
                        reason: "Gateway connection settings changed during startup. Retry to use the configured Gateway.")
                }
                return false
            }
            return true
        }
        let origin: ExternalGatewayOrigin?
        let instance: PortGuardian.Descriptor?
        if external {
            let connection = await self.connection
            let route = await connection.captureRoute()
            guard mayAttach(), self.shouldBindExternalServer(initial) else { return true }
            origin = route.map { ExternalGatewayOrigin(connection: connection, route: $0) }
            if let origin, let host = origin.route.url.host, self.isLocalReadinessRoute(origin.route, port: port) {
                guard self.externalProbeIsCurrent(origin, context: initial) else { return true }
                instance = await self.readinessListenerDescriptor(port, host)
                guard await routeIsCurrent(origin), self.externalProbeIsCurrent(origin, context: initial)
                else { return true }
            } else {
                // Without a local destination, a process on another interface cannot speak for this route.
                instance = nil
            }
        } else {
            origin = nil
            instance = await self.readinessListenerDescriptor(port, nil)
        }
        let initialIsEligible = {
            mayAttach() && self.shouldBindExternalServer(initial) == external
        }
        let mayCheckProfile = {
            initialIsEligible() && (origin.map { self.externalProbeIsCurrent($0, context: initial) } ?? true)
        }
        guard initialIsEligible() else { return true }
        let hasListener = instance != nil
        if hasListener,
           await !(self.profileOwnsGateway(
               instance,
               port: port,
               startGeneration: startGeneration,
               routeIsCurrent: { await routeIsCurrent(origin) },
               ifEligible: mayCheckProfile))
        {
            return true
        }
        guard initialIsEligible() else { return true }

        let context = self.gatewayReadinessContext(
            purpose: .attach,
            port: port,
            generation: startGeneration,
            readinessPID: instance?.pid)
        let selection = origin.map(ExternalGatewayProbeSelection.init)
        let terminal = await self.observeGatewayReadiness(
            context: context,
            deadlinePolicy: .fixed(timeout: hasListener ? 6.5 : 2),
            clock: self.readinessClock, selection: selection)
        let selectedOrigin = selection?.origin
        guard await routeIsCurrent(selectedOrigin), initialIsEligible() else { return true }
        if !hasListener, self.externalRecovery?.port != port {
            switch terminal {
            case .failed(.attachProbe, _):
                // describe() cannot distinguish an empty port from a failed lsof. Only confirmed absence
                // allows the attach-or-start decision to fall through to managed startup.
                let presence = await self.recoveryListenerPresence(port)
                guard await routeIsCurrent(selectedOrigin), mayAttach(), self.isCurrentGatewayReadiness(context),
                      self.externalRecovery?.port != port, GatewayEnvironment.gatewayPort() == port
                else { return true }
                if presence == .absent {
                    self.existingGatewayDetails = nil
                    self.gatewayOwnership = nil
                    return false
                }
                self.fail("The local Gateway listener could not be verified. Retry when its port can be inspected.")
                return true
            case .failed, .superseded:
                _ = await self.publishGatewayReadinessTerminal(terminal, context: context)
                return true
            default: break
            }
        }
        _ = await self.finishExistingGatewayAttachment(terminal, context: context, hasListener: hasListener)
        return true
    }

    func finishExistingGatewayAttachment(
        _ terminal: GatewayReadinessTerminal, context: GatewayReadinessContext, hasListener: Bool) async -> Bool
    {
        let published = await self.publishGatewayReadinessTerminal(terminal, context: context)
        if !published, case .externalReady = terminal {
            // The external server answered even if the initial listener lookup missed it. Never start a competitor.
            if self.status == .starting, self.isCurrentGatewayReadiness(context),
               !self.pendingSnapshotOwnsAttachment(port: context.port, generation: context.generation),
               !context.launchAgentInstalled, self.launchAgentInstallGeneration != context.generation,
               self.allowsExternalGatewayAttachment(on: context.port)
            {
                self.fail("The Gateway connection changed before attachment was verified. " +
                    "Retry to check the external Gateway again.")
            }
            return true
        }
        return hasListener || published || self.externalRecovery?.port == context.port ||
            !self.isCurrentGatewayStart(context.generation)
    }

    private func profileOwnsGateway(
        _ instance: PortGuardian.Descriptor?,
        port: Int,
        startGeneration: UInt64,
        routeIsCurrent: (@MainActor () async -> Bool)? = nil,
        ifEligible: () -> Bool = { true }) async -> Bool
    {
        if let pid = self.childSupervisor.processIdentifier, instance?.pid == pid {
            return self.isCurrentGatewayStart(startGeneration)
        }
        guard AppProfile.current.isActive else { return true }
        let managedPID = await GatewayLaunchAgentManager.runningGatewayPID()
        if let routeIsCurrent, !(await routeIsCurrent()) { return false }
        guard self.isCurrentGatewayStart(startGeneration), ifEligible() else { return false }
        guard Self.profileAllowsExistingGatewayAttachment(
            profile: .current,
            listenerPID: instance?.pid,
            managedServicePID: managedPID)
        else {
            await self.failProfilePortOwnership(
                port: port,
                startGeneration: startGeneration,
                ifEligible: ifEligible)
            return false
        }
        return true
    }

    private func failProfilePortOwnership(
        port: Int,
        startGeneration: UInt64,
        ifEligible: () -> Bool) async
    {
        guard self.isCurrentGatewayStart(startGeneration), ifEligible() else { return }
        let message = "Gateway port \(port) is already owned by another process or OpenClaw profile. " +
            "To use a separately started Gateway, configure this app to connect in Remote mode. " +
            "To start a local Gateway, set gateway.port to a free port for profile " +
            "\(AppProfile.current.name ?? "named")."
        self.recordProfilePortConflict(message)
        await GatewayEndpointStore.shared.setLocalUnavailableReason(message)
    }

    private func recordProfilePortConflict(_ message: String) {
        self.profilePortConflict = message
        self.fail(message)
        self.appendLog("[gateway] \(message)\n")
        self.logger.error("\(message, privacy: .public)")
    }

    private func describe(details instance: String?, port: Int, snap: HealthSnapshot?) -> String {
        let instanceText = instance ?? "pid unknown"
        if let snap {
            let order = snap.channelOrder ?? Array(snap.channels.keys)
            let linkId = order.first(where: { snap.channels[$0]?.linked == true })
                ?? order.first(where: { snap.channels[$0]?.linked != nil })
            guard let linkId else {
                return "port \(port), health probe succeeded, \(instanceText)"
            }
            let linked = snap.channels[linkId]?.linked ?? false
            let authAge = snap.channels[linkId]?.authAgeMs.flatMap(msToAge) ?? "unknown age"
            let label =
                snap.channelLabels?[linkId] ??
                linkId.capitalized
            let linkText = linked ? "linked" : "not linked"
            return "port \(port), \(label) \(linkText), auth \(authAge), \(instanceText)"
        }
        return "port \(port), health probe succeeded, \(instanceText)"
    }

    private func describe(instance: PortGuardian.Descriptor) -> String {
        let path = instance.executablePath ?? "path unknown"
        return "pid \(instance.pid) \(instance.command) @ \(path)"
    }

    private func describeAttachFailure(_ error: Error, port: Int, instance: PortGuardian.Descriptor?) -> String {
        if let issue = GatewayCompatibilityIssue(error: error) {
            return issue.message
        }
        let ns = error as NSError
        let message = ns.localizedDescription.isEmpty ? "unknown error" : ns.localizedDescription
        let lower = message.lowercased()
        if self.isGatewayTokenAuthFailure(error) {
            return Self.tokenRejectionReason(port: port)
        }
        if lower.contains("unexpected response") || lower.contains("invalid response") {
            return "Port \(port) returned non-gateway data; another process is using it."
        }
        if let instance {
            let instanceText = self.describe(instance: instance)
            return "Gateway listener found on port \(port) (\(instanceText)) but health check failed: \(message)"
        }
        return "Gateway listener found on port \(port) but health check failed: \(message)"
    }

    private func isGatewayTokenAuthFailure(_ error: Error) -> Bool {
        guard let detail = (error as? GatewayConnectAuthError)?.detail else { return false }
        return detail == .authTokenMissing ||
            detail == .authTokenMismatch ||
            detail == .authTokenNotConfigured
    }
}

extension GatewayProcessManager {
    private static func tokenRejectionReason(port: Int) -> String {
        """
        Gateway on port \(port) rejected auth. Set gateway.auth.token to match the running gateway \
        (or clear it on the gateway) and retry.
        """
    }

    static func additionalFailure(_ reason: String?, alongside message: String?) -> String? {
        guard let reason, message == ControlChannel.storedGatewayTokenMessage else { return reason }
        if reason == message || reason == self.tokenRejectionReason(port: GatewayEnvironment.gatewayPort()) {
            return nil
        }
        return reason
    }

    func gatewayReadinessContext(
        purpose: GatewayReadinessPurpose,
        port: Int,
        generation: UInt64,
        readinessPID: Int32? = nil,
        launchAgentInstalled: Bool = false,
        inspectionFailure: String? = nil,
        migrationDrain: Bool = false) -> GatewayReadinessContext
    {
        GatewayReadinessContext(
            purpose: purpose,
            port: port,
            generation: generation,
            readinessPID: readinessPID,
            readinessRevision: self.launchAgentReadinessRevision,
            readinessCandidate: self.launchAgentReadinessCandidate,
            readinessFailure: self.launchAgentReadinessFailure,
            endpointPIDBeforeProbe: self.lastObservedGatewayPID,
            launchAgentInstalled: launchAgentInstalled,
            inspectionFailure: inspectionFailure,
            migrationDrain: migrationDrain)
    }

    private func prepareLaunchdGatewayStart(startGeneration: UInt64) async -> GatewayReadinessContext? {
        guard self.isCurrentGatewayStart(startGeneration) else { return nil }
        self.existingGatewayDetails = nil
        if GatewayLaunchAgentManager.isLaunchAgentWriteDisabled() {
            let message = "Launchd disabled; start the Gateway manually or disable attach-only."
            self.status = .failed(message)
            self.lastFailureReason = "launchd disabled"
            self.appendLog("[gateway] launchd disabled; skipping auto-start\n")
            self.logger.info("gateway launchd enable skipped (disable marker set)")
            return nil
        }

        let port = GatewayEnvironment.gatewayPort()
        self.logger.info("gateway ensuring launchd port=\(port)")
        let enableResult = await self.enableLaunchAgentIfNeeded(
            port: port,
            generation: startGeneration)
        guard self.isCurrentGatewayStart(startGeneration) else { return nil }
        if let err = enableResult.error {
            self.fail(err)
            self.logger.error("gateway launchd enable failed: \(err)")
            return nil
        }

        let readinessPID = await GatewayLaunchAgentManager.reusableLoadedGatewayPID(
            port: port,
            allowUnconfigured: self.hostsLocalGatewayWithRemotePrimary)
        guard self.isCurrentGatewayStart(startGeneration) else { return nil }
        return self.gatewayReadinessContext(
            purpose: .launchd,
            port: port,
            generation: startGeneration,
            readinessPID: readinessPID,
            launchAgentInstalled: enableResult.installed,
            inspectionFailure: enableResult.inspectionFailure)
    }

    private func enableLaunchdGateway(startGeneration: UInt64) async {
        guard let context = await self.prepareLaunchdGatewayStart(startGeneration: startGeneration) else {
            return
        }
        await self.observeLaunchdGatewayReadiness(context: context)
    }

    private func observeLaunchdGatewayReadiness(
        context: GatewayReadinessContext,
        // Fresh installs keep probing through the same first-run migration budget as the CLI.
        firstInstallReadinessBudget: TimeInterval = GatewayLaunchAgentManager.startupMigrationTolerance,
        reusedLaunchdReadinessBudget: TimeInterval = GatewayLaunchAgentManager.reusedLaunchdColdStartTolerance) async
    {
        let freshInstall = self.launchAgentFreshInstallGeneration == context.generation
        let terminal = await self.observeGatewayReadiness(
            context: context,
            deadlinePolicy: .startup(
                timeout: freshInstall ? firstInstallReadinessBudget : reusedLaunchdReadinessBudget),
            clock: self.readinessClock)
        _ = await self.publishGatewayReadinessTerminal(terminal, context: context)
    }

    private func shouldBindExternalServer(_ context: GatewayReadinessContext) -> Bool {
        (context.purpose == .attach || context.purpose == .audit) &&
            !self.hostingChangeInProgress && !context.migrationDrain && !context.launchAgentInstalled &&
            AppStateStore.shared.connectionMode == .local && self.hasNoGatewaySupervisor(generation: context.generation)
    }

    func observeGatewayReadiness<C: Clock>(
        context: GatewayReadinessContext,
        deadlinePolicy: GatewayReadinessDeadlinePolicy,
        clock: C,
        selection: ExternalGatewayProbeSelection? = nil) async -> GatewayReadinessTerminal where C.Duration == Duration
    {
        let startedAt = clock.now
        let timeout: TimeInterval = switch deadlinePolicy {
        case let .startup(timeout), let .fixed(timeout): timeout
        }
        // Slow cold starts receive their whole budget. A disappearing or replaced process may
        // cost the remaining wait; ownership is still checked before publishing or repairing.
        let deadline = startedAt.advanced(by: .seconds(timeout))
        let auditedServer = self.externalServerForAudit(context)
        let primaryMode = AppStateStore.shared.connectionMode
        let isEligible = {
            self.genericReadinessIsEligible(context, auditedServer: auditedServer) &&
                (context.migrationDrain || AppStateStore.shared.connectionMode == primaryMode)
        }
        let bindExternalServer = self.shouldBindExternalServer(context)
        var latestRetryDisposition: GatewayProbeFailureDisposition?
        var responsiveStartupProgressObserved = false
        var latestProbeError: Error?
        while clock.now < deadline {
            guard isEligible() else { return .superseded }
            do {
                let remaining = clock.now.duration(to: deadline).components
                let remainingMs = max(1, Double(remaining.seconds) * 1000 + Double(remaining.attoseconds) / 1e15)
                let connection = await self.connection
                guard isEligible(), auditedServer.map({ $0.connection === connection }) ?? true,
                      primaryMode != .remote || context.migrationDrain || self.hostsLocalGatewayWithRemotePrimary
                else { return .superseded }
                let (data, server) = try await self.probeGatewayHealth(
                    connection: connection, timeoutMs: min(1500, remainingMs), clock: clock,
                    externalContext: bindExternalServer || auditedServer != nil ? context : nil,
                    auditedServer: auditedServer, selection: selection)
                guard isEligible() else { return .superseded }
                let snapshot = decodeHealthSnapshot(from: data)
                if bindExternalServer || auditedServer != nil {
                    guard let server else { return .superseded }
                    let receipt = ExternalGatewaySnapshot(lease: server.lease, generation: context.generation)
                    let instance = await self.externalListenerDescriptor(
                        receipt, connection: server.connection, port: context.port)
                    guard isEligible(),
                          self.externalSnapshotIsCurrent(receipt, connection: server.connection, port: context.port)
                    else { return .superseded }
                    if let auditedServer {
                        return .auditedReady(
                            instance: instance, startingPID: context.readinessPID, snapshot: snapshot, server: auditedServer)
                    }
                    return .externalReady(
                        instance: instance, startingPID: context.readinessPID, snapshot: snapshot, server: server)
                }
                let instance = await self.readinessListenerDescriptor(context.port, nil)
                guard isEligible() else { return .superseded }
                return .ready(instance: instance, startingPID: context.readinessPID, snapshot: snapshot)
            } catch {
                guard isEligible() else { return .superseded }
                if error is GatewayNonlocalReadinessDestination {
                    return .failed(.serviceInspection(error.localizedDescription), auditedServer: auditedServer)
                }
                if auditedServer != nil, self.probeFailureIsCancellation(error) { return .superseded }
                latestProbeError = error
                if context.purpose == .attach, self.externalRecovery?.port == context.port,
                   self.externalRecovery?.origin != nil, self.externalRecovery?.server == nil
                {
                    // A responder is known. Wait for its hello or a user retry, not another startup probe.
                    return await self.gatewayProbeFailureTerminal(error, context: context, auditedServer: auditedServer)
                }
                switch self.probeFailureDisposition(error) {
                case .fail:
                    return await self.gatewayProbeFailureTerminal(
                        error, context: context, auditedServer: auditedServer,
                        responsiveStartupProgressObserved: responsiveStartupProgressObserved)
                case .retryWithRepair:
                    latestRetryDisposition = .retryWithRepair
                case .retryWithoutRepair:
                    // A responsive transient invalidates older connection-failure evidence.
                    latestRetryDisposition = .retryWithoutRepair
                    if self.probeFailureShowsStartupProgress(error) {
                        responsiveStartupProgressObserved = true
                    }
                }
                let retryDelay = min(.milliseconds(300), max(.zero, clock.now.duration(to: deadline)))
                if retryDelay > .zero {
                    try? await clock.sleep(until: clock.now.advanced(by: retryDelay), tolerance: nil)
                }
            }
        }

        return await self.gatewayReadinessTimeout(
            context: context,
            auditedServer: auditedServer,
            policy: deadlinePolicy,
            latestDisposition: latestRetryDisposition,
            latestError: latestProbeError,
            responsiveStartupProgressObserved: responsiveStartupProgressObserved)
    }

    private func gatewayReadinessTimeout(
        context: GatewayReadinessContext,
        auditedServer: ExternalGatewayServer?,
        policy: GatewayReadinessDeadlinePolicy,
        latestDisposition: GatewayProbeFailureDisposition?,
        latestError: Error?,
        responsiveStartupProgressObserved: Bool) async -> GatewayReadinessTerminal
    {
        guard self.genericReadinessIsEligible(context, auditedServer: auditedServer) else { return .superseded }
        if case .attach = context.purpose, let latestError {
            return await self.gatewayProbeFailureTerminal(
                latestError, context: context, auditedServer: auditedServer,
                responsiveStartupProgressObserved: responsiveStartupProgressObserved)
        }
        let migration = if case .startup = policy {
            true
        } else {
            false
        }
        let fallbackFailure = if responsiveStartupProgressObserved {
            GatewayReadinessFailure.deadlineWithoutRepairEvidence
        } else {
            context.inspectionFailure.map(GatewayReadinessFailure.serviceInspection)
                ?? .deadlineWithoutRepairEvidence
        }
        guard latestDisposition == .retryWithRepair else {
            return migration ? .failed(fallbackFailure, auditedServer: auditedServer) : .superseded
        }
        let failure: GatewayReadinessFailure? = if migration || context.readinessCandidate != nil {
            await self.resolveLaunchAgentReadinessFailure(
                port: context.port,
                startingPID: context.readinessPID,
                freshInstall: self.launchAgentFreshInstallGeneration == context.generation)
        } else {
            context.readinessFailure.map(GatewayReadinessFailure.timeoutWithRepairEvidence)
        }
        guard self.genericReadinessIsEligible(context, auditedServer: auditedServer) else { return .superseded }
        guard let failure else {
            return migration ? .failed(fallbackFailure, auditedServer: auditedServer) : .superseded
        }
        return .failed(failure, auditedServer: auditedServer)
    }

    private func gatewayProbeFailureTerminal(
        _ error: Error,
        context: GatewayReadinessContext,
        auditedServer: ExternalGatewayServer?,
        responsiveStartupProgressObserved: Bool = false) async -> GatewayReadinessTerminal
    {
        guard self.genericReadinessIsEligible(context, auditedServer: auditedServer) else { return .superseded }
        let instance = await self.failureListenerDescriptor(context, auditedServer: auditedServer)
        guard self.genericReadinessIsEligible(context, auditedServer: auditedServer) else { return .superseded }
        let reason = self.describeAttachFailure(error, port: context.port, instance: instance)
        if case .attach = context.purpose {
            // Managed hosting changes do not acquire external custody, but a peer reply still vetoes a
            // competing launch, even if its listener goes away before the final port inspection.
            if self.hostingChangeInProgress,
               responsiveStartupProgressObserved || error is GatewayResponseError || error is GatewayConnectAuthError
            {
                return .failed(.responsiveProbe(reason))
            }
            return .failed(.attachProbe(reason))
        }
        return .failed(.responsiveProbe(reason), auditedServer: auditedServer)
    }

    private func failureListenerDescriptor(
        _ context: GatewayReadinessContext, auditedServer: ExternalGatewayServer?) async -> PortGuardian.Descriptor?
    {
        if let server = auditedServer {
            return await self.externalListenerDescriptor(
                .init(lease: server.lease, generation: context.generation), connection: server.connection, port: context.port)
        }
        // A failed external probe without a verified socket cannot attribute a PID or reject a profile.
        if self.shouldBindExternalServer(context) { return nil }
        return await self.readinessListenerDescriptor(context.port, nil)
    }

    private func probeFailureDisposition(_ error: Error) -> GatewayProbeFailureDisposition {
        // Startup schema custody blocks the local identity read before the handshake.
        if let stateError = error as? OpenClawNativeStateError, stateError.code == .busy {
            return .retryWithoutRepair
        }
        if self.probeFailureIsCancellation(error) { return .retryWithoutRepair }
        if self.probeFailureShowsStartupProgress(error) { return .retryWithoutRepair }
        if error is GatewayHealthProbeTimeout { return .retryWithRepair }
        let nsError = error as NSError
        guard nsError.domain == NSURLErrorDomain else { return .fail }
        switch URLError.Code(rawValue: nsError.code) {
        case .timedOut,
             .cannotFindHost,
             .cannotConnectToHost,
             .networkConnectionLost,
             .dnsLookupFailed,
             .notConnectedToInternet,
             .resourceUnavailable:
            return .retryWithRepair
        default:
            return .fail
        }
    }

    private func probeFailureShowsStartupProgress(_ error: Error) -> Bool {
        if error is GatewayHealthStartupPending { return true }
        if let response = error as? GatewayResponseError {
            return response.code.uppercased() == "UNAVAILABLE"
        }
        guard let connect = error as? GatewayConnectAuthError else { return false }
        // The connect handshake uses the same structured startup response before health is available.
        return connect.detailCodeRaw?.uppercased() == "UNAVAILABLE" &&
            connect.detailsReason == "startup-sidecars" && connect.retryableOverride == true
    }

    private func probeFailureIsCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain &&
            nsError.code == URLError.cancelled.rawValue
    }

    private static func gatewayPIDChanged(from previousPID: Int32?, to observedPID: Int32?) -> Bool {
        guard let previousPID, let observedPID else { return false }
        return previousPID != observedPID
    }

    func appendLog(_ chunk: String) {
        self.log.append(chunk)
        if self.log.count > self.logLimit {
            self.log = String(self.log.suffix(self.logLimit))
        }
    }

    private func refreshControlChannelIfNeeded(reason: String, force: Bool = false) {
        guard !CommandResolver.connectionModeIsRemote() else { return }
        #if DEBUG
        self.testingControlChannelRefreshForces.append(force)
        if self.testingSkipControlChannelRefresh {
            return
        }
        #endif
        if !force {
            switch ControlChannel.shared.state {
            case .connected, .connecting:
                return
            case .disconnected, .degraded:
                break
            }
        }
        self.appendLog("[gateway] refreshing control channel (\(reason))\n")
        Task { await ControlChannel.shared.configure() }
    }

    func waitForGatewayReady(
        timeout: TimeInterval = 6,
        launchAgentInstalled: Bool = false) async -> Bool
    {
        self.retireReadinessAfterPrimarySwitch()
        let startGeneration = self.gatewayStartGeneration
        if await self.observeCurrentGatewayStart(generation: startGeneration) == true { return true }
        guard !Task.isCancelled, self.isCurrentGatewayStart(startGeneration) else { return false }
        // Only a real launch candidate/install can recover after its owner reports failure.
        if case .failed = self.status,
           !launchAgentInstalled,
           self.launchAgentReadinessCandidate == nil,
           self.launchAgentReadinessFailure == nil,
           self.launchAgentInstallGeneration != startGeneration
        {
            return false
        }
        let readinessPort = self.launchAgentReadinessCandidate?.failure.port
            ?? GatewayEnvironment.gatewayPort()
        let context = self.gatewayReadinessContext(
            purpose: .audit,
            port: readinessPort,
            generation: startGeneration,
            readinessPID: self.launchAgentReadinessCandidate?.failure.pid,
            launchAgentInstalled: launchAgentInstalled)
        let terminal = await self.observeGatewayReadiness(
            context: context,
            deadlinePolicy: .fixed(timeout: timeout),
            clock: self.readinessClock)
        return await self.publishGatewayReadinessTerminal(terminal, context: context)
    }

    private func observeCurrentGatewayStart(generation: UInt64) async -> Bool? {
        var observedStartup = false
        // A supervised restart has no readiness task during backoff. First-run callers
        // still belong to that startup, even though its initial configuration now exists.
        while self.gatewayStartTaskGeneration == generation ||
            (self.desiredActive && self.childSupervisor.isActive && self.status == .starting)
        {
            observedStartup = true
            // Cancellation interrupts the sleep, so a waiter can leave without touching the owner.
            try? await self.readinessClock.sleep(for: .milliseconds(100))
            guard !Task.isCancelled, self.isCurrentGatewayStart(generation) else { return false }
        }
        guard observedStartup else { return nil }
        guard !Task.isCancelled, self.isCurrentGatewayStart(generation) else { return false }
        guard self.reportsActiveGateway else { return false }
        guard let recovery = self.externalRecovery else { return true }
        guard let server = recovery.server else {
            // A local companion is confirmed by its fleet connection, not a primary ControlChannel lease.
            return self.hostsLocalGatewayWithRemotePrimary
        }
        let receipt = ExternalGatewaySnapshot(lease: server.lease, generation: generation)
        return self.externalSnapshotIsCurrent(receipt, connection: server.connection, port: recovery.port)
    }

    func publishGatewayReadinessTerminal(
        _ terminal: GatewayReadinessTerminal,
        context: GatewayReadinessContext,
        snapshotIsEligible: (() -> Bool)? = nil) async -> Bool
    {
        let auditedServer: ExternalGatewayServer? = switch terminal {
        case let .auditedReady(_, _, _, server): server
        // A direct failure (e.g. from a caller with its own evidence) still has to match the current owner.
        case let .failed(_, server): server ?? self.externalServerForAudit(context)
        default: nil
        }
        let externalStatus: Status? = switch terminal {
        case .externalReady, .auditedReady: self.status
        case .failed where auditedServer != nil || self.shouldBindExternalServer(context): self.status
        default: nil
        }
        let ifEligible = {
            if let externalStatus, self.status != externalStatus { return false }
            if let snapshotIsEligible {
                return self.isCurrentGatewayReadiness(context) && snapshotIsEligible()
            }
            return self.genericReadinessIsEligible(context, auditedServer: auditedServer)
        }
        guard ifEligible() else { return false }
        // Fixed audits without fresh endpoint evidence return `.superseded`, so a terminal failure
        // from this generation is replaced only by a later result carrying endpoint evidence.
        switch terminal {
        case let .ready(instance, startingPID, snapshot), let .externalReady(instance, startingPID, snapshot, _),
             let .auditedReady(instance, startingPID, snapshot, _):
            let verified: ExternalGatewayServer? = switch terminal {
            case let .externalReady(_, _, _, server), let .auditedReady(_, _, _, server): server
            default: nil
            }
            let readyIsEligible = {
                guard ifEligible() else { return false }
                if let server = verified {
                    guard let instance, startingPID == nil || instance.pid == startingPID, !context.launchAgentInstalled,
                          self.externalSnapshotIsCurrent(
                              .init(lease: server.lease, generation: context.generation),
                              connection: server.connection, port: context.port)
                    else { return false }
                    guard let previous = self.externalRecovery?.server else { return true }
                    // An audit can establish the first lease or confirm it, not take over a replacement socket.
                    if context.purpose == .audit { return previous.lease == server.lease }
                    return server.connection.serverLeaseMatchesCurrentRoute(previous.lease)
                }
                // A generic probe started under different custody cannot turn a newly admitted hello into readiness.
                if self.externalRecovery?.origin != nil, self.shouldBindExternalServer(context) { return false }
                // An ordinary audit can confirm the existing socket, not adopt a replacement route.
                if let previous = self.externalServerForAudit(context) {
                    return self.externalRecovery?.port == context.port &&
                        self.isLocalReadinessRoute(previous.lease.route, port: context.port) &&
                        previous.connection.serverLeaseMatchesCurrentState(previous.lease)
                }
                return true
            }
            guard await self.canPublishGatewayReadiness(
                instance: instance, context: context, ifEligible: readyIsEligible),
                self.isCurrentGatewayReadiness(context), readyIsEligible()
            else {
                return false
            }
            let installed = context.launchAgentInstalled || self.launchAgentInstallGeneration == context.generation
            let replaced = installed ||
                Self.gatewayPIDChanged(from: context.endpointPIDBeforeProbe, to: instance?.pid) ||
                Self.gatewayPIDChanged(from: startingPID, to: instance?.pid)
            let details: String?
            let refreshReason: String
            switch context.purpose {
            case .attach:
                details = self.describe(
                    details: instance.map { self.describe(instance: $0) },
                    port: context.port,
                    snap: snapshot)
                refreshReason = "attach existing"
            case .launchd, .child, .audit:
                details = instance.map { "pid \($0.pid)" }
                refreshReason = "gateway readiness recovered"
            }
            self.setLaunchAgentReadinessState(candidate: nil, failure: nil)
            self.clearLastFailure()
            // Only installation evidence replaces a remembered owner. A readiness path
            // may reuse an independent listener, so its purpose does not establish ownership.
            if installed {
                self.gatewayOwnership = nil
            }
            let ownedChild = instance?.pid != nil && instance?.pid == self.childSupervisor.processIdentifier
            Task { @MainActor in
                await self.clearCompletedServiceResumeCommand(pid: instance?.pid, generation: context.generation)
            }
            self.gatewayOwnership = (
                context.port,
                ownedChild ? .managed : self.installation(
                    for: context.port, whenMissing: installed ? .managed : .external))
            // Capture authority at the same point as ownership. A later audit can change the
            // displayed status (including to failed) without making this process ours to launch.
            let previous = self.externalRecovery?.port == context.port ? self.externalRecovery : nil
            if !installed, !context.migrationDrain, self.hasNoGatewaySupervisor(generation: context.generation),
               verified != nil || self.gatewayOwnership?.installation == .external ||
               (self.hostsLocalGatewayWithRemotePrimary && previous?.origin != nil)
            {
                var retainedServer = verified
                retainedServer?.listenerPID = instance?.pid
                self.externalRecovery = ExternalGatewayRecovery(
                    port: context.port, generation: context.generation,
                    origin: previous?.origin ?? verified.map {
                        ExternalGatewayOrigin(connection: $0.connection, route: $0.lease.route)
                    },
                    server: retainedServer ?? (self.hostsLocalGatewayWithRemotePrimary ? nil : previous?.server))
            } else {
                self.externalRecovery = nil
            }
            if case .attach = context.purpose {
                self.existingGatewayDetails = details
                self.status = .attachedExisting(details: details)
                self.appendLog("[gateway] using existing instance: \(details ?? "unknown")\n")
            } else if case .attachedExisting = self.status, !replaced {
                self.status = .attachedExisting(details: details)
            } else {
                self.status = .running(details: details)
            }
            // Snapshot reconciliation already verified the current socket; a PID change must not tear it down.
            if snapshotIsEligible == nil {
                self.refreshControlChannelIfNeeded(reason: refreshReason, force: replaced)
            } else {
                // Consume this revision in the same main-actor turn as its publication.
                self.pendingExternalSnapshot = nil
            }
            self.lastObservedGatewayPID = instance?.pid ?? self.lastObservedGatewayPID
            self.clearCompletedLaunchAgentInstall(generation: context.generation)
            self.refreshLog()
            if let pid = instance?.pid { self.childSupervisor.markHealthy(pid: pid) }
            return true

        case let .failed(terminalFailure, _):
            let instance = await self.failureListenerDescriptor(context, auditedServer: auditedServer)
            guard ifEligible() else { return false }
            // Ownership only matters when something is listening. With no listener, a named
            // profile's startup failure is its own; reporting a port conflict would hide it.
            let publishable = if instance == nil {
                self.isCurrentGatewayReadiness(context)
            } else {
                await self.canPublishGatewayReadiness(instance: instance, context: context, ifEligible: ifEligible)
            }
            guard publishable, ifEligible() else {
                return false
            }
            let retainedFailure: LaunchAgentReadinessFailure? = if case let .timeoutWithRepairEvidence(failure) =
                terminalFailure
            {
                failure
            } else {
                nil
            }
            self.setLaunchAgentReadinessState(candidate: nil, failure: retainedFailure)
            self.status = .failed(terminalFailure.reason)
            switch terminalFailure {
            case .attachProbe:
                self.lastFailureReason = terminalFailure.reason
                self.appendLog("[gateway] existing listener attach failed: \(terminalFailure.reason)\n")
            case .responsiveProbe:
                self.lastFailureReason = terminalFailure.reason
                self.appendLog("[gateway] responsive health probe failed: \(terminalFailure.reason)\n")
            case .serviceInspection:
                self.lastFailureReason = terminalFailure.reason
                self.appendLog("[gateway] service inspection failed: \(terminalFailure.reason)\n")
            case .timeoutWithRepairEvidence:
                self.lastFailureReason = if case .launchd = context.purpose {
                    "launchd start timeout"
                } else {
                    "gateway readiness timeout"
                }
            case .deadlineWithoutRepairEvidence:
                // Transient responsive/cancellation outcomes never retain a PID for repair.
                self.lastFailureReason = "gateway readiness deadline elapsed"
            }
            self.logger.warning("gateway readiness failed reason=\(terminalFailure.reason)")
            return false

        case .superseded:
            return false
        }
    }

    private func clearCompletedLaunchAgentInstall(generation: UInt64) {
        if self.launchAgentInstallGeneration == generation {
            self.launchAgentInstallGeneration = nil
        }
        if self.launchAgentFreshInstallGeneration == generation {
            self.launchAgentFreshInstallGeneration = nil
        }
    }

    private func canPublishGatewayReadiness(
        instance: PortGuardian.Descriptor?,
        context: GatewayReadinessContext,
        ifEligible: () -> Bool) async -> Bool
    {
        guard self.isCurrentGatewayReadiness(context), ifEligible() else { return false }
        if case .child = context.purpose, instance?.pid != context.readinessPID { return false }
        guard await self.profileOwnsGateway(
            instance,
            port: context.port,
            startGeneration: context.generation,
            ifEligible: ifEligible)
        else { return false }
        return self.isCurrentGatewayReadiness(context) && ifEligible()
    }

    private func genericReadinessIsEligible(
        _ context: GatewayReadinessContext, auditedServer: ExternalGatewayServer?) -> Bool
    {
        guard self.isCurrentGatewayReadiness(context) else { return false }
        guard !context.migrationDrain, context.purpose == .attach || context.purpose == .audit,
              !context.launchAgentInstalled, self.launchAgentInstallGeneration != context.generation
        else { return auditedServer == nil }
        if self.pendingSnapshotOwnsAttachment(port: context.port, generation: context.generation) { return false }
        guard let auditedServer else { return true }
        guard let owner = self.externalServerForAudit(context), owner.connection === auditedServer.connection,
              owner.lease == auditedServer.lease, self.externalRecovery?.port == context.port
        else { return false }
        return self.externalSnapshotIsCurrent(
            .init(lease: owner.lease, generation: context.generation), connection: owner.connection, port: context.port)
    }

    private func externalServerForAudit(_ context: GatewayReadinessContext) -> ExternalGatewayServer? {
        guard context.purpose == .audit, self.usesLocalPrimaryForReadiness, !context.migrationDrain,
              let server = self.externalRecovery?.server, !context.launchAgentInstalled,
              self.hasNoGatewaySupervisor(generation: context.generation)
        else { return nil }
        return server
    }

    // A joining hello owns publication, not the decision to record an observation from the in-flight request.
    private func externalProbeIsCurrent(_ origin: ExternalGatewayOrigin, context: GatewayReadinessContext) -> Bool {
        self.isCurrentGatewayReadiness(context) && !context.launchAgentInstalled &&
            self.canObserveExternalResponder(origin, port: context.port, generation: context.generation)
    }

    private func canObserveExternalResponder(_ origin: ExternalGatewayOrigin, port: Int, generation: UInt64) -> Bool {
        guard !Task.isCancelled, self.isCurrentGatewayStart(generation), self.isLocalExternalConnection(origin.connection),
              self.isLocalReadinessRoute(origin.route, port: port), self.allowsExternalGatewayAttachment(on: port)
        else { return false }
        guard let recovery = self.externalRecovery else { return true }
        return recovery.port == port && recovery.accepts(origin)
    }

    // Both route-only and physical-lease witnesses take the same wait-only transition.
    // Their callers have validated the source, installation and lifecycle in this actor turn.
    private func admitExternalResponder(_ origin: ExternalGatewayOrigin, port: Int) -> Bool {
        if let recovery = self.externalRecovery {
            guard recovery.port == port, recovery.accepts(origin) else { return false }
            if recovery.origin != nil, !recovery.awaitingConfigurationRepair { return true }
        }
        self.externalRecovery = ExternalGatewayRecovery(
            port: port, generation: self.gatewayStartGeneration, origin: origin, server: self.externalRecovery?.server)
        return true
    }

    /// A route reply or a peer rejection (connect or health) forbids launching a competitor on this port.
    /// None identifies a physical socket for readiness.
    private func discoverExternalResponder(
        _ selection: ExternalGatewayProbeSelection, context: GatewayReadinessContext) async throws
    {
        var origin = selection.origin
        let connection = origin.connection
        let method = GatewayConnection.Method.health.rawValue
        guard self.externalProbeIsCurrent(origin, context: context) else { throw CancellationError() }
        guard self.externalRecovery?.origin == nil else { return }
        if connection.hasConnectedServer, let lease = await connection.captureServerLease(),
           connection.serverLeaseMatchesCurrentState(lease, on: origin.route)
        {
            // A subscriber may have received this hello before activation. Capture its no-start authority
            // before any health RPC, without acquiring a socket or promoting it to the verified server.
            guard self.externalProbeIsCurrent(origin, context: context),
                  self.admitExternalResponder(origin, port: context.port) else { throw CancellationError() }
            return
        }
        guard self.externalProbeIsCurrent(origin, context: context) else { throw CancellationError() }
        guard self.externalRecovery?.origin == nil else { return }
        let response: Result<GatewayHealthReadiness, Error>
        do {
            let data: Data
            do {
                data = try await connection.request(
                    method: method, params: nil, timeoutMs: 0, ifCurrentRoute: origin.route)
            } catch let error as GatewayTLSValidationError {
                guard self.externalProbeIsCurrent(origin, context: context) else { throw CancellationError() }
                guard self.externalRecovery?.origin == nil else { return }
                // The connection may renew a learned pin for this selection, not rediscover another one.
                // Keep both the retry and its eventual lease bound to the client returned by that repair.
                let route = try await connection.renewedReadinessRoute(after: error, ifCurrentRoute: origin.route)
                origin = ExternalGatewayOrigin(connection: connection, route: route)
                guard await connection.isCurrentRoute(route), self.externalProbeIsCurrent(origin, context: context)
                else { throw CancellationError() }
                selection.origin = origin
                guard self.externalRecovery?.origin == nil else { return }
                data = try await connection.request(method: method, params: nil, timeoutMs: 0, ifCurrentRoute: route)
            }
            guard let reply = GatewayHealthReadiness.externalResponse(data) else { throw GatewayHealthStartupPending() }
            response = .success(reply)
        } catch let error as GatewayResponseError where error.method == method {
            response = .failure(error)
        } catch let error as GatewayConnectAuthError {
            // The peer denied the connect frame before health could be dispatched.
            response = .failure(error)
        }
        guard self.externalProbeIsCurrent(origin, context: context) else { throw CancellationError() }
        guard self.admitExternalResponder(origin, port: context.port) else { throw CancellationError() }
        if let pending = self.pendingExternalSnapshot {
            if self.externalSnapshotIsCurrent(pending.receipt, connection: connection, port: context.port) {
                // Route discovery can wake this receipt, but only health bound to its lease can change readiness.
                self.reconcileExternalGateway(pending.receipt, connection: connection)
                throw GatewayHealthStartupPending()
            }
            self.pendingExternalSnapshot = nil
        }
        guard try response.get().isReady else { throw GatewayHealthStartupPending() }
    }

    private func probeExternalGatewayHealth(
        connection: GatewayConnection, context: GatewayReadinessContext, auditedServer: ExternalGatewayServer?,
        selection initialSelection: ExternalGatewayProbeSelection?) async throws -> (Data, ExternalGatewayServer?)
    {
        guard self.genericReadinessIsEligible(context, auditedServer: auditedServer) else { throw CancellationError() }
        let method = GatewayConnection.Method.health.rawValue
        if let auditedServer {
            // The lease-bound request validates the configured route and physical socket before and after dispatch.
            // Never preflight, reconnect, or capture a replacement lease for an audit.
            let data: Data
            do {
                data = try await auditedServer.connection.request(
                    method: method, params: nil, timeoutMs: 0, ifCurrentServerLease: auditedServer.lease)
            } catch OpenClawChatTransportSendError.notDispatched {
                throw CancellationError()
            } catch {
                guard self.isCurrentGatewayReadiness(context) else { throw CancellationError() }
                if (error as? GatewayResponseError)?.method == method {
                    self.invalidateExternalGatewayHealth(
                        auditedServer.lease, connection: auditedServer.connection, responded: true)
                    throw CancellationError()
                }
                // A transport error is not a negative response from this owner. Keep ordinary deadline backoff.
                if self.probeFailureDisposition(error) == .fail { throw CancellationError() }
                throw error
            }
            guard self.isCurrentGatewayReadiness(context) else { throw CancellationError() }
            let observation = ExternalGatewayHealth(data)
            if case .notReady = observation {
                self.observeLeasedExternalHealth(
                    observation, lease: auditedServer.lease, connection: auditedServer.connection)
                throw CancellationError()
            }
            guard observation.readyData != nil, self.genericReadinessIsEligible(context, auditedServer: auditedServer)
            else { throw CancellationError() }
            return (data, auditedServer)
        }
        let selection: ExternalGatewayProbeSelection
        if let initialSelection {
            guard initialSelection.origin.connection === connection else { throw CancellationError() }
            selection = initialSelection
        } else if let recovery = self.externalRecovery, !recovery.awaitingConfigurationRepair, let retained = recovery.origin {
            guard retained.connection === connection else { throw CancellationError() }
            selection = ExternalGatewayProbeSelection(retained)
        } else {
            let route = try await connection.captureRequiredRoute()
            selection = ExternalGatewayProbeSelection(.init(connection: connection, route: route))
        }
        guard self.isLocalReadinessRoute(selection.origin.route, port: context.port) else {
            throw GatewayNonlocalReadinessDestination()
        }
        if self.externalRecovery?.origin == nil {
            try await self.discoverExternalResponder(selection, context: context)
        }
        let origin = selection.origin
        let mayProbe = {
            self.externalProbeIsCurrent(origin, context: context) && self.externalRecovery?.accepts(origin) == true &&
                !self.pendingSnapshotOwnsAttachment(port: context.port, generation: context.generation)
        }
        guard mayProbe(), let lease = await connection.captureServerLease(), mayProbe(),
              connection.serverLeaseMatchesCurrentState(lease, on: origin.route)
        else { throw CancellationError() }
        let result: Result<Data, Error>
        do {
            result = try await .success(connection.request(
                method: method, params: nil, timeoutMs: 0, ifCurrentServerLease: lease))
        } catch OpenClawChatTransportSendError.notDispatched {
            throw CancellationError()
        } catch {
            if self.probeFailureIsCancellation(error) { throw error }
            result = .failure(error)
        }
        guard self.externalProbeIsCurrent(origin, context: context), self.externalRecovery?.accepts(origin) == true,
              connection.serverLeaseMatchesCurrentState(lease, on: origin.route)
        else { throw CancellationError() }
        // The lease-bound request postvalidated either outcome. Deliver it to any joining hello in this turn,
        // even when generic attachment can no longer publish. Cancellation is not a health observation.
        switch result {
        case let .success(data):
            let observation = ExternalGatewayHealth(data)
            switch observation {
            case .ready, .notReady:
                guard self.admitExternalResponder(origin, port: context.port) else { throw CancellationError() }
            case .inconclusive: break
            }
            // The original hello may predate activation. A named profile must still check the physical
            // listener on its first peer rejection; pass the observed result, never issue another health RPC.
            let needsProfileCheck = if case .notReady = observation { AppProfile.current.isActive } else { false }
            if needsProfileCheck || self.pendingExternalSnapshot?.receipt.lease == lease ||
                (self.externalRecovery?.server?.lease == lease && observation.readyData == nil)
            {
                self.observeLeasedExternalHealth(observation, lease: lease, connection: connection)
            }
            guard observation.readyData != nil else {
                throw GatewayHealthStartupPending()
            }
            return (data, ExternalGatewayServer(connection: connection, lease: lease))
        case let .failure(error):
            let responded = (error as? GatewayResponseError)?.method == method
            if responded {
                guard self.admitExternalResponder(origin, port: context.port) else { throw CancellationError() }
            }
            if (responded && AppProfile.current.isActive) || self.pendingExternalSnapshot?.receipt.lease == lease ||
                self.externalRecovery?.server?.lease == lease
            {
                self.invalidateExternalGatewayHealth(lease, connection: connection, responded: responded)
            }
            throw error
        }
    }

    private func probeGatewayHealth<C: Clock>(
        connection: GatewayConnection, timeoutMs: Double, clock: C, externalContext: GatewayReadinessContext?,
        auditedServer: ExternalGatewayServer?, selection: ExternalGatewayProbeSelection?)
        async throws -> (Data, ExternalGatewayServer?) where C.Duration == Duration
    {
        // Startup owns backoff, retry cadence and the sole RPC deadline.
        if auditedServer == nil { await connection.clearConnectFailureBackoff() }
        return try await AsyncTimeout.withTimeout(
            seconds: max(0.001, timeoutMs / 1000),
            clock: clock,
            onTimeout: { GatewayHealthProbeTimeout(timeoutMs: timeoutMs) },
            operation: {
                if let externalContext {
                    return try await self.probeExternalGatewayHealth(
                        connection: connection, context: externalContext, auditedServer: auditedServer,
                        selection: selection)
                }
                let data = try await connection.request(
                    method: GatewayConnection.Method.health.rawValue, params: nil, timeoutMs: 0,
                    retryTransportFailures: false)
                let readiness = try? JSONDecoder().decode(GatewayHealthReadiness.self, from: data)
                if readiness?.coreReady == false { throw GatewayHealthStartupPending() }
                return (data, nil)
            })
    }

    func clearLog() {
        self.log = ""
        try? FileManager().removeItem(atPath: GatewayLaunchAgentManager.launchdGatewayLogPath())
    }

    private nonisolated static func readGatewayLog(path: String, limit: Int) -> String {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else { return "" }
        let text = String(data: data, encoding: .utf8) ?? ""
        if text.count <= limit { return text }
        return String(text.suffix(limit))
    }
}

#if DEBUG
extension GatewayProcessManager {
    func _testSetLaunchAgentDisableWaitHook(_ hook: (() -> Void)?) {
        self.testingLaunchAgentDisableWaitHook = hook
    }

    func setTestingHostingIsBundled(_ bundled: Bool?) {
        self.testingHostingIsBundled = bundled
    }

    func setTestingConnection(_ connection: GatewayConnection?) {
        self.testingConnection = connection
    }

    func setTestingSkipControlChannelRefresh(_ skip: Bool) {
        self.testingSkipControlChannelRefresh = skip
    }

    func _testControlChannelRefreshForces() -> [Bool] {
        self.testingControlChannelRefreshForces
    }

    func _testClearControlChannelRefreshForces() {
        self.testingControlChannelRefreshForces.removeAll(keepingCapacity: true)
    }

    func _testClearLaunchAgentInstallEvidence() {
        self.launchAgentInstallGeneration = nil
        self.launchAgentFreshInstallGeneration = nil
    }

    func _testHasLaunchAgentFreshInstallEvidence() -> Bool {
        self.launchAgentFreshInstallGeneration != nil
    }

    func _testSetLastObservedGatewayPID(_ pid: Int32?) {
        self.lastObservedGatewayPID = pid
    }

    func _testProbeFailureMayNeedLaunchAgentRepair(_ code: URLError.Code) -> Bool {
        if case .retryWithRepair = self.probeFailureDisposition(URLError(code)) {
            return true
        }
        return false
    }

    func _testGatewayResponseRetriesWithoutRepair(_ code: String) -> Bool {
        let error = GatewayResponseError(
            method: "health",
            code: code,
            message: "test",
            details: nil)
        if case .retryWithoutRepair = self.probeFailureDisposition(error) {
            return true
        }
        return false
    }

    func setTestingStatus(_ status: Status) {
        self.gatewayOwnership = nil
        switch status {
        case .running, .attachedExisting:
            let port = GatewayEnvironment.gatewayPort()
            let whenMissing: Installation = if case .attachedExisting = status {
                .external
            } else {
                .managed
            }
            self.gatewayOwnership = (
                port, self.installation(for: port, whenMissing: whenMissing))
        case .stopped, .starting, .failed:
            break
        }
        self.status = status
    }

    func _testAttachExistingGatewayIfAvailable(port: Int) async -> Bool {
        self.desiredActive = true
        return await self.attachExistingGatewayIfAvailable(
            port: port,
            startGeneration: self.gatewayStartGeneration)
    }

    func _testAttachExistingGatewayAfterPendingDisable(port: Int) async -> Bool {
        await self.attachExistingGatewayAfterPendingDisable(
            port: port,
            startGeneration: self.gatewayStartGeneration)
    }

    func _testRecordLaunchAgentReadinessFailure(port: Int, startingPID: Int32?) async {
        let result = await self.resolveLaunchAgentReadinessFailure(
            port: port,
            startingPID: startingPID)
        let failure: LaunchAgentReadinessFailure? = if case let .timeoutWithRepairEvidence(failure)? = result {
            failure
        } else {
            nil
        }
        self.setLaunchAgentReadinessState(
            candidate: self.launchAgentReadinessCandidate,
            failure: failure)
    }

    func _testFinishLaunchAgentReadinessFailure(port: Int, startingPID: Int32?) async {
        let context = self.gatewayReadinessContext(
            purpose: .launchd,
            port: port,
            generation: self.gatewayStartGeneration,
            readinessPID: startingPID)
        let failure = await self.resolveLaunchAgentReadinessFailure(
            port: port,
            startingPID: startingPID)
        _ = await self.publishGatewayReadinessTerminal(
            .failed(failure ?? .deadlineWithoutRepairEvidence),
            context: context)
    }

    func _testClearLaunchAgentReadinessFailure() {
        self.setLaunchAgentReadinessState(candidate: nil, failure: nil)
    }

    func _testSetLaunchAgentReadinessFailure(port: Int, pid: Int32) {
        self.setLaunchAgentReadinessState(
            candidate: self.launchAgentReadinessCandidate,
            failure: LaunchAgentReadinessFailure(port: port, pid: pid))
    }

    func _testSetLaunchAgentReadinessCandidate(port: Int, pid: Int32) {
        self.setLaunchAgentReadinessState(
            candidate: LaunchAgentReadinessCandidate(
                failure: LaunchAgentReadinessFailure(port: port, pid: pid),
                generation: self.gatewayStartGeneration),
            failure: self.launchAgentReadinessFailure)
    }

    func _testHasLaunchAgentReadinessFailure() -> Bool {
        self.launchAgentReadinessFailure != nil
    }

    func _testHasLaunchAgentReadinessCandidate() -> Bool {
        self.launchAgentReadinessCandidate != nil
    }

    func _testLaunchAgentReadinessCandidatePID() -> Int32? {
        self.launchAgentReadinessCandidate?.failure.pid
    }

    func _testBeginGatewayStartGeneration() {
        self.desiredActive = true
        self.gatewayStartGeneration &+= 1
    }

    func _testPendingLaunchAgentPort() -> Int? {
        self.launchAgentEnablePendingRequest?.port
    }

    func _testResetGatewayStartTask() {
        self.desiredActive = false
        self.gatewayStartGeneration &+= 1
        self.gatewayStartTask?.cancel()
        self.gatewayStartTask = nil
        self.gatewayStartTaskGeneration = nil
    }

    func _testStartLaunchdGatewayReadiness(
        port: Int,
        pid: Int32?,
        firstInstallReadinessBudget: TimeInterval,
        reusedLaunchdReadinessBudget: TimeInterval? = nil,
        hasFreshInstallEvidence: Bool = true)
    {
        self.desiredActive = true
        self.status = .starting
        self.gatewayStartGeneration &+= 1
        let generation = self.gatewayStartGeneration
        // Without install evidence this models a PID launchd started on its own, e.g. at login.
        self.launchAgentInstallGeneration = hasFreshInstallEvidence ? generation : nil
        self.launchAgentFreshInstallGeneration = hasFreshInstallEvidence ? generation : nil
        let context = self.gatewayReadinessContext(
            purpose: .launchd,
            port: port,
            generation: generation,
            readinessPID: pid,
            launchAgentInstalled: hasFreshInstallEvidence)
        self.beginGatewayStartTask(generation: generation) { [weak self] in
            await self?.observeLaunchdGatewayReadiness(
                context: context,
                firstInstallReadinessBudget: firstInstallReadinessBudget,
                reusedLaunchdReadinessBudget: reusedLaunchdReadinessBudget ?? firstInstallReadinessBudget)
        }
    }
}
#endif
