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
        case superseded
        case failed(GatewayReadinessFailure)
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
        return GatewayHosting.resolve(
            stored: AppDefaults.standard.string(forKey: GatewayHosting.defaultsKey),
            bundled: BundledRuntime.isBundledApp,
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

    private struct ExternalGatewaySnapshot: Equatable {
        let lease: GatewayConnection.ServerLease
        let generation: UInt64
    }

    private struct PendingExternalSnapshot {
        let receipt: ExternalGatewaySnapshot
        var reconciling = false
        var health: (revision: UInt64, readyData: Data?)?

        mutating func observeHealth(_ data: Data?) {
            let readiness = data.flatMap { try? JSONDecoder().decode(GatewayHealthReadiness.self, from: $0) }
            self.health = ((self.health?.revision ?? 0) &+ 1, readiness?.isReady == true ? data : nil)
        }
    }

    private struct ExternalGatewayRecovery {
        let port: Int
        // Only a verified attachment grants snapshot authority. The port alone retains passive waiting intent.
        let server: ExternalGatewayServer?
    }

    @ObservationIgnored private var pendingExternalSnapshot: PendingExternalSnapshot?
    @ObservationIgnored private var externalRecovery: ExternalGatewayRecovery? {
        didSet {
            if self.externalRecovery?.port != oldValue?.port { self.pendingExternalSnapshot = nil }
        }
    }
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

    func setActive(_ active: Bool, source: ActivationSource = .request) {
        guard !self.isTerminating else { return }
        if source == .request {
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
                    self.externalRecovery = attachment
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
        self.reconcileExternalGateway(receipt, connection: connection, health: nil)
    }

    func reconcileExternalGatewayHealth(
        _ data: Data, lease: GatewayConnection.ServerLease, connection: GatewayConnection)
    {
        guard let receipt = self.pendingExternalSnapshot?.receipt, receipt.lease == lease else { return }
        self.reconcileExternalGateway(receipt, connection: connection, health: data)
    }

    func invalidateExternalGatewayHealth(_ lease: GatewayConnection.ServerLease, connection: GatewayConnection) {
        guard let receipt = self.pendingExternalSnapshot?.receipt, receipt.lease == lease,
              self.isCurrentGatewayStart(receipt.generation), connection.serverLeaseMatchesCurrentState(lease)
        else { return }
        self.pendingExternalSnapshot?.observeHealth(nil)
    }

    private func allowsExternalGatewayAttachment(on port: Int) -> Bool {
        !self.hostingChangeInProgress && self.profilePortConflict == nil && !self.hasAppHostedGateway &&
            AppStateStore.shared.connectionMode == .local && !AppStateStore.shared.isPaused &&
            GatewayEnvironment.gatewayPort() == port && GatewayEnvironment.profileGatewayPortConflict() == nil &&
            self.gatewayHosting == .app
    }

    private func reconcileExternalGateway(
        _ receipt: ExternalGatewaySnapshot, connection: GatewayConnection, health: Data?)
    {
        let lease = receipt.lease
        guard let port = self.externalRecovery?.port, lease.route.url.port == port,
              let previous = self.externalRecovery?.server
        else { return }
        let isEligible: @MainActor @Sendable () -> Bool = {
            self.externalRecovery?.port == port && self.isCurrentGatewayStart(receipt.generation) &&
                self.allowsExternalGatewayAttachment(on: port) &&
                connection.serverLeaseMatchesCurrentRoute(previous.lease) &&
                connection.serverLeaseMatchesCurrentState(lease)
        }
        guard isEligible() else { return }
        if let health {
            // Both sources record responses in main-actor arrival order, including a newer not-ready reply.
            self.pendingExternalSnapshot?.observeHealth(health)
            guard self.pendingExternalSnapshot?.reconciling == false,
                  self.pendingExternalSnapshot?.health?.readyData != nil else { return }
        } else {
            self.pendingExternalSnapshot = PendingExternalSnapshot(receipt: receipt)
        }
        self.pendingExternalSnapshot?.reconciling = true
        let canAttach: @MainActor @Sendable () -> Bool = {
            self.pendingExternalSnapshot?.receipt == receipt && isEligible()
        }

        // The absence check may still be publishing .stopped. Join the prior work, never our own task.
        let priorStart = self.gatewayStartTask
        let priorDisable = self.launchAgentDisableTask
        self.beginGatewayStartTask(generation: receipt.generation) {
            defer {
                if self.pendingExternalSnapshot?.receipt == receipt {
                    self.pendingExternalSnapshot?.reconciling = false
                }
            }
            await priorStart?.value
            await priorDisable?.value
            guard canAttach(), await self.recoveryListenerPresence(port) == .present, canAttach(),
                  let listener = await PortGuardian.shared.describe(port: port), canAttach()
            else { return }
            if self.reportsActiveGateway {
                // A persistent forward can keep its listener PID while the Gateway behind it restarts.
                guard self.externalRecovery?.server?.lease != lease else {
                    self.pendingExternalSnapshot = nil
                    return
                }
                self.existingGatewayDetails = nil
                self.status = .stopped
            }
            let context = self.gatewayReadinessContext(
                purpose: .attach, port: port, generation: receipt.generation, readinessPID: listener.pid)
            if self.pendingExternalSnapshot?.health == nil {
                // Only an unobserved hello needs a probe. A real ControlChannel read can arrive while it runs.
                let reply: Data
                do {
                    reply = try await connection.request(
                        method: GatewayConnection.Method.health.rawValue, params: nil, timeoutMs: 1500,
                        ifCurrentServerLease: lease)
                } catch {
                    // A later error is unknown, not confirmation of an earlier buffered ready reply.
                    if self.pendingExternalSnapshot?.receipt == receipt {
                        self.invalidateExternalGatewayHealth(lease, connection: connection)
                    }
                    return
                }
                guard canAttach() else { return }
                self.pendingExternalSnapshot?.observeHealth(reply)
            }
            while canAttach(), let observed = self.pendingExternalSnapshot?.health, let data = observed.readyData {
                let stillCurrent = {
                    canAttach() && self.pendingExternalSnapshot?.health?.revision == observed.revision
                }
                guard let current = await PortGuardian.shared.describe(port: port), current.pid == listener.pid
                else { return }
                guard stillCurrent() else { continue }
                let terminal = GatewayReadinessTerminal.externalReady(
                    instance: current, startingPID: listener.pid, snapshot: decodeHealthSnapshot(from: data),
                    server: ExternalGatewayServer(connection: connection, lease: lease))
                if await self.publishGatewayReadinessTerminal(
                    terminal, context: context, snapshotIsEligible: stillCurrent)
                {
                    if self.pendingExternalSnapshot?.receipt == receipt { self.pendingExternalSnapshot = nil }
                    return
                }
                // Retry publication only for evidence delivered during validation; never re-probe.
                if stillCurrent() { return }
            }
        }
    }

    /// Transport recovery must not take over an externally hosted Gateway during its restart.
    private func recheckActiveGatewayForRecovery() -> Bool {
        let port = GatewayEnvironment.gatewayPort()
        if self.externalRecovery?.port != port || self.gatewayHosting != .app {
            self.externalRecovery = nil
        }
        guard self.reportsActiveGateway || self.externalRecovery?.port == port else { return false }
        guard !self.hasAppHostedGateway else { return false }
        guard self.gatewayStartTask == nil else { return true }
        let observed = self.status
        let generation = self.gatewayStartGeneration
        self.beginGatewayStartTask(generation: generation) { [weak self] in
            guard let self else { return }
            let presence = await self.recoveryListenerPresence(port)
            guard self.status == observed, self.isCurrentGatewayStart(generation),
                  port == GatewayEnvironment.gatewayPort()
            else { return }
            switch presence {
            case .unknown:
                return
            case .present:
                guard !self.reportsActiveGateway, self.externalRecovery?.port == port else { return }
                _ = await self.attachExistingGatewayAfterPendingDisable(port: port, startGeneration: generation)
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
        if let port = self.externalRecovery?.port {
            if self.gatewayHosting == .app, port == GatewayEnvironment.gatewayPort() {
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

        // First try to attach to an already-running Gateway before enabling launchd.
        self.beginGatewayStartTask(generation: startGeneration) { [weak self] in
            guard let self else { return }
            await self.attemptManagedNodeMigration(generation: startGeneration)
            if await self.attachExistingGatewayAfterPendingDisable(startGeneration: startGeneration) {
                return
            }
            if let failure = self.nodeMigrationFailure {
                self.fail(failure)
                return
            }
            if self.gatewayHosting == .app {
                await self.startAppHostedGateway(startGeneration: startGeneration, runtime: appRuntime)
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
        let port = requestedPort ?? GatewayEnvironment.gatewayPort()
        let instance = await PortGuardian.shared.describe(port: port)
        guard self.isCurrentGatewayStart(startGeneration) else { return true }
        let hasListener = instance != nil
        if hasListener,
           await !(self.profileOwnsGateway(
               instance,
               port: port,
               startGeneration: startGeneration))
        {
            return true
        }

        let context = self.gatewayReadinessContext(
            purpose: .attach,
            port: port,
            generation: startGeneration,
            readinessPID: instance?.pid)
        let terminal = await self.observeGatewayReadiness(
            context: context,
            deadlinePolicy: .fixed(timeout: hasListener ? 6.5 : 2),
            clock: self.readinessClock)
        if !hasListener, case .failed = terminal {
            guard self.isCurrentGatewayReadiness(context) else { return true }
            self.existingGatewayDetails = nil
            // A listener that disappeared during passive reattachment is still its external owner's to restart.
            if self.externalRecovery?.port != port { self.gatewayOwnership = nil }
            return false
        }
        return await self.finishExistingGatewayAttachment(terminal, context: context, hasListener: hasListener)
    }

    func finishExistingGatewayAttachment(
        _ terminal: GatewayReadinessTerminal, context: GatewayReadinessContext, hasListener: Bool) async -> Bool
    {
        let published = await self.publishGatewayReadinessTerminal(terminal, context: context)
        if !published, case .externalReady = terminal {
            // The external server answered even if the initial listener lookup missed it. Never start a competitor.
            if self.status == .starting, self.isCurrentGatewayReadiness(context),
               !context.launchAgentInstalled, self.launchAgentInstallGeneration != context.generation,
               self.allowsExternalGatewayAttachment(on: context.port)
            {
                self.fail("The Gateway connection changed before attachment was verified. " +
                    "Retry to check the external Gateway again.")
            }
            return true
        }
        return hasListener || published || !self.isCurrentGatewayStart(context.generation)
    }

    private func profileOwnsGateway(
        _ instance: PortGuardian.Descriptor?,
        port: Int,
        startGeneration: UInt64,
        ifEligible: () -> Bool = { true }) async -> Bool
    {
        if let pid = self.childSupervisor.processIdentifier, instance?.pid == pid {
            return self.isCurrentGatewayStart(startGeneration)
        }
        guard AppProfile.current.isActive else { return true }
        let managedPID = await GatewayLaunchAgentManager.runningGatewayPID()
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
            "Set gateway.port to a free port for profile \(AppProfile.current.name ?? "named")."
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
            return """
            Gateway on port \(port) rejected auth. Set gateway.auth.token to match the running gateway \
            (or clear it on the gateway) and retry.
            """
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

    func observeGatewayReadiness<C: Clock>(
        context: GatewayReadinessContext,
        deadlinePolicy: GatewayReadinessDeadlinePolicy,
        clock: C) async -> GatewayReadinessTerminal where C.Duration == Duration
    {
        let startedAt = clock.now
        let timeout: TimeInterval = switch deadlinePolicy {
        case let .startup(timeout), let .fixed(timeout): timeout
        }
        // Slow cold starts receive their whole budget. A disappearing or replaced process may
        // cost the remaining wait; ownership is still checked before publishing or repairing.
        let deadline = startedAt.advanced(by: .seconds(timeout))
        let bindExternalServer = (context.purpose == .attach || context.purpose == .audit) &&
            !context.migrationDrain && !context.launchAgentInstalled &&
            self.launchAgentInstallGeneration != context.generation && !self.hasAppHostedGateway &&
            self.gatewayHosting == .app && AppStateStore.shared.connectionMode == .local &&
            self.installation(for: context.port, whenMissing: .external) == .external
        var latestRetryDisposition: GatewayProbeFailureDisposition?
        var responsiveStartupProgressObserved = false
        var latestProbeError: Error?
        while clock.now < deadline {
            guard self.isCurrentGatewayReadiness(context) else { return .superseded }
            do {
                let remaining = clock.now.duration(to: deadline).components
                let remainingMs = max(1, Double(remaining.seconds) * 1000 + Double(remaining.attoseconds) / 1e15)
                let connection = await self.connection
                let (data, server) = try await self.probeGatewayHealth(
                    connection: connection, timeoutMs: min(1500, remainingMs), clock: clock,
                    bindExternalServer: bindExternalServer)
                if let previous = self.externalServerForAudit(context), previous.connection !== connection {
                    return .superseded
                }
                guard self.isCurrentGatewayReadiness(context) else { return .superseded }
                let instance = await PortGuardian.shared.describe(port: context.port)
                guard self.isCurrentGatewayReadiness(context) else { return .superseded }
                let snapshot = decodeHealthSnapshot(from: data)
                if let server {
                    return .externalReady(
                        instance: instance, startingPID: context.readinessPID, snapshot: snapshot, server: server)
                }
                return .ready(instance: instance, startingPID: context.readinessPID, snapshot: snapshot)
            } catch {
                guard self.isCurrentGatewayReadiness(context) else { return .superseded }
                latestProbeError = error
                switch self.probeFailureDisposition(error) {
                case .fail:
                    return await self.gatewayProbeFailureTerminal(error, context: context)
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
            policy: deadlinePolicy,
            latestDisposition: latestRetryDisposition,
            latestError: latestProbeError,
            responsiveStartupProgressObserved: responsiveStartupProgressObserved)
    }

    private func gatewayReadinessTimeout(
        context: GatewayReadinessContext,
        policy: GatewayReadinessDeadlinePolicy,
        latestDisposition: GatewayProbeFailureDisposition?,
        latestError: Error?,
        responsiveStartupProgressObserved: Bool) async -> GatewayReadinessTerminal
    {
        guard self.isCurrentGatewayReadiness(context) else { return .superseded }
        if case .attach = context.purpose, let latestError {
            return await self.gatewayProbeFailureTerminal(latestError, context: context)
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
            return migration ? .failed(fallbackFailure) : .superseded
        }
        let failure: GatewayReadinessFailure? = if migration || context.readinessCandidate != nil {
            await self.resolveLaunchAgentReadinessFailure(
                port: context.port,
                startingPID: context.readinessPID,
                freshInstall: self.launchAgentFreshInstallGeneration == context.generation)
        } else {
            context.readinessFailure.map(GatewayReadinessFailure.timeoutWithRepairEvidence)
        }
        guard self.isCurrentGatewayReadiness(context) else { return .superseded }
        guard let failure else {
            return migration ? .failed(fallbackFailure) : .superseded
        }
        return .failed(failure)
    }

    private func gatewayProbeFailureTerminal(
        _ error: Error,
        context: GatewayReadinessContext) async -> GatewayReadinessTerminal
    {
        let instance = await PortGuardian.shared.describe(port: context.port)
        guard self.isCurrentGatewayReadiness(context) else { return .superseded }
        let reason = self.describeAttachFailure(error, port: context.port, instance: instance)
        if case .attach = context.purpose { return .failed(.attachProbe(reason)) }
        return .failed(.responsiveProbe(reason))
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
        return switch self.status {
        case .running, .attachedExisting: true
        case .stopped, .starting, .failed: false
        }
    }

    func publishGatewayReadinessTerminal(
        _ terminal: GatewayReadinessTerminal,
        context: GatewayReadinessContext,
        snapshotIsEligible: (() -> Bool)? = nil) async -> Bool
    {
        let ifEligible = snapshotIsEligible ?? { true }
        // Fixed audits without fresh endpoint evidence return `.superseded`, so a terminal failure
        // from this generation is replaced only by a later result carrying endpoint evidence.
        switch terminal {
        case let .ready(instance, startingPID, snapshot), let .externalReady(instance, startingPID, snapshot, _):
            let verified: ExternalGatewayServer? = if case let .externalReady(_, _, _, server) = terminal {
                server
            } else { nil }
            let readyIsEligible = {
                guard ifEligible() else { return false }
                if let server = verified {
                    guard self.allowsExternalGatewayAttachment(on: context.port),
                          server.lease.route.url.port == context.port,
                          server.connection.serverLeaseMatchesCurrentState(server.lease)
                    else { return false }
                    guard !context.launchAgentInstalled, self.launchAgentInstallGeneration != context.generation
                    else { return false }
                    guard let previous = self.externalRecovery?.server else { return true }
                    // An audit can establish the first lease or confirm it, not take over a replacement socket.
                    if context.purpose == .audit { return previous.lease == server.lease }
                    return server.connection.serverLeaseMatchesCurrentRoute(previous.lease)
                }
                // An ordinary audit can confirm the existing socket, not adopt a replacement route.
                if let previous = self.externalServerForAudit(context) {
                    return self.externalRecovery?.port == context.port &&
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
            if self.gatewayHosting == .app, !self.hasAppHostedGateway, self.gatewayOwnership?.installation == .external
            {
                let previous = self.externalRecovery?.port == context.port ? self.externalRecovery?.server : nil
                self.externalRecovery = ExternalGatewayRecovery(port: context.port, server: verified ?? previous)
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
            }
            self.lastObservedGatewayPID = instance?.pid ?? self.lastObservedGatewayPID
            self.clearCompletedLaunchAgentInstall(generation: context.generation)
            self.refreshLog()
            if let pid = instance?.pid { self.childSupervisor.markHealthy(pid: pid) }
            return true

        case let .failed(terminalFailure):
            let instance = await PortGuardian.shared.describe(port: context.port)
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
        return self.isCurrentGatewayReadiness(context)
    }

    private func externalServerForAudit(_ context: GatewayReadinessContext) -> ExternalGatewayServer? {
        guard context.purpose == .audit, let server = self.externalRecovery?.server,
              !context.launchAgentInstalled, self.launchAgentInstallGeneration != context.generation,
              self.gatewayHosting == .app, !self.hasAppHostedGateway
        else { return nil }
        return server
    }

    private func probeGatewayHealth<C: Clock>(
        connection: GatewayConnection, timeoutMs: Double, clock: C, bindExternalServer: Bool)
        async throws -> (Data, ExternalGatewayServer?) where C.Duration == Duration
    {
        // Startup readiness owns retry cadence and deadline; boot-time refusals must not delay a ready Gateway.
        await connection.clearConnectFailureBackoff()
        // Startup owns recovery and its monotonic deadline. A normal request can recursively
        // start the Gateway and spend several 30-second connect retries before its RPC timer begins.
        // Disable the inner RPC timer so it cannot race the owner's typed probe timeout.
        let (data, server): (Data, ExternalGatewayServer?) = try await AsyncTimeout.withTimeout(
            seconds: max(0.001, timeoutMs / 1000),
            clock: clock,
            onTimeout: { GatewayHealthProbeTimeout(timeoutMs: timeoutMs) },
            operation: {
                let method = GatewayConnection.Method.health.rawValue
                func probe() async throws -> Data {
                    try await connection.request(
                        method: method, params: nil, timeoutMs: 0, retryTransportFailures: false)
                }
                guard bindExternalServer else { return (try await probe(), nil) }
                let lease: GatewayConnection.ServerLease
                if let connected = await connection.captureServerLease() {
                    lease = connected
                } else {
                    // Connect with ordinary startup/TLS failure handling, never recursive transport recovery.
                    // The preflight cannot attest a socket; only the subsequent lease-bound read can.
                    let preflight = try await probe()
                    guard (try? JSONDecoder().decode(GatewayHealthReadiness.self, from: preflight))?.isReady == true
                    else {
                        throw GatewayHealthStartupPending()
                    }
                    guard let connected = await connection.captureServerLease() else { throw CancellationError() }
                    lease = connected
                }
                do {
                    let data = try await connection.request(
                        method: method, params: nil, timeoutMs: 0, ifCurrentServerLease: lease)
                    return (data, ExternalGatewayServer(connection: connection, lease: lease))
                } catch OpenClawChatTransportSendError.notDispatched {
                    // A socket replaced before dispatch is stale work, not a permanent attach failure.
                    throw CancellationError()
                }
            })
        // Keep older payloads compatible. An explicitly unsuccessful reply cannot attest an external server.
        let readiness = try? JSONDecoder().decode(GatewayHealthReadiness.self, from: data)
        if readiness?.coreReady == false || (server != nil && readiness?.isReady != true) {
            throw GatewayHealthStartupPending()
        }
        return (data, server)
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
