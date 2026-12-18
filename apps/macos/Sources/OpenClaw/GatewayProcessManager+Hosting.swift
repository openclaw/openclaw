import Foundation

extension GatewayProcessManager {
    func canonicalUpdateResult(
        for receipt: PostAppUpdateReceipt?,
        generation: UInt64) -> CLIInstaller.CanonicalUpdateResult?
    {
        guard !self.isTerminating, generation == self.gatewayStartGeneration,
              let receipt, receipt.coreUpdate == .legacyCanonical,
              let stage = self.canonicalUpdateStage, stage.generation == generation,
              stage.result.receipt.fromVersion == receipt.fromVersion,
              stage.result.receipt.toVersion == receipt.toVersion,
              stage.result.receipt.recordedAt == receipt.recordedAt,
              stage.result.receipt.runtimeBuildID == receipt.runtimeBuildID
        else { return nil }
        // This operation's observed stage result is not runtime write authority.
        // Start/stop generations, termination, and completed PostUpdate retire it.
        return stage.result
    }

    func recordCanonicalUpdate(_ result: CLIInstaller.CanonicalUpdateResult, generation: UInt64) {
        guard !self.isTerminating, generation == self.gatewayStartGeneration else { return }
        self.canonicalUpdateStage = (generation, result)
        if case let .superseded(receipt, version, compatible) = result {
            self.appendLog("[gateway] canonical recovery for \(receipt.toVersion) superseded by \(version) " +
                "(compatible: \(compatible)); package and CLI recovery state preserved.\n")
        }
    }

    struct BundledRuntimeUpdateResult {
        let activation: CLIInstaller.LocalGatewayActivation
        let generation: UInt64
        let source: ActivationSource
    }

    func clearCompletedServiceResumeCommand(pid: Int32?, generation: UInt64) async {
        guard self.isCurrentGatewayStart(generation),
              AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) != nil,
              self.installation == .managed,
              let pid,
              pid != self.childSupervisor.processIdentifier,
              let snapshot = GatewayLaunchAgentManager.launchdConfigSnapshot()
        else { return }
        let state = AppProfile.current.stateDirectoryURL()
        let artifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
            directory: state.appendingPathComponent("service-env"), profile: .current)
        guard let cli = GatewayLaunchAgentManager.installedServiceCLI(
            snapshot: snapshot, environmentFile: artifacts.environment, environmentWrapper: artifacts.wrapper),
            self.retainedServiceCLI != nil || cli.selectsRelease,
            GatewayLaunchAgentManager.bundledRuntimeReplacementError(
                appManaged: true, installedRuntimePath: cli.prefix.first, stateDirectory: state) == nil
        else { return }
        let servicePID = await GatewayLaunchAgentManager.runningGatewayPID()
        guard Self.serviceOwnsListener(listenerPID: pid, managedServicePID: servicePID),
              self.isCurrentGatewayStart(generation),
              GatewayLaunchAgentManager.launchdConfigSnapshot() == snapshot
        else { return }
        self.retainedServiceCLI = nil
        if cli.selectsRelease { PostUpdateController.shared.resumeDeferredLauncherUpdate() }
    }

    func attemptManagedNodeMigration(generation: UInt64) async {
        guard BundledRuntime.isBundledApp, !self.nodeMigrationAttempted,
              self.isCurrentGatewayStart(generation)
        else { return }
        self.nodeMigrationAttempted = true
        do {
            guard let candidate = try await ManagedNodeGatewayMigration.candidate(
                onboardingSeen: AppStateStore.shared.onboardingSeen,
                installPolicy: CLIInstallPolicy.storedPolicy(),
                gatewayUpdateChannel: OpenClawConfigFile.gatewayUpdateChannel(),
                retainedCLI: self.nodeMigrationRetainedCLI())
            else { return }
            guard self.isCurrentGatewayStart(generation) else { return }
            self.retainedServiceCLI = candidate.cli
            let result = await self.enableLaunchAgentIfNeeded(
                port: candidate.port, generation: generation, nodeMigration: candidate)
            if self.isCurrentGatewayStart(generation), let error = result.error,
               self.nodeMigrationFailure != error
            {
                self.recordNodeMigrationFailure(error)
            }
        } catch {
            if self.isCurrentGatewayStart(generation) {
                self.recordNodeMigrationFailure(error.localizedDescription)
            }
        }
        if self.isCurrentGatewayStart(generation), self.nodeMigrationFailure != nil || self.nodeMigrationCompleted {
            Task { @MainActor [weak self] in
                guard let self else { return }
                await self.waitForStartupAttempt()
                guard self.isCurrentGatewayStart(generation),
                      self.nodeMigrationFailure != nil || (self.nodeMigrationCompleted &&
                          PostAppUpdateReceiptStore
                          .pending(currentVersion: GatewayEnvironment.appVersionString()) != nil)
                else { return }
                PostUpdateController.shared.startIfNeeded()
            }
        }
    }

    private func recordNodeMigrationFailure(_ message: String) {
        self.nodeMigrationFailure = message
        guard let version = GatewayEnvironment.appVersionString() else { return }
        let receipt = PostAppUpdateReceiptStore.pending(currentVersion: version) ??
            PostAppUpdateReceipt(fromVersion: version, toVersion: version, recordedAt: Date())
        // Publish pending runtime work before startup drain waiters can resume notifications.
        PostAppUpdateReceiptStore.recordMigrationFailure(receipt: receipt)
    }

    func performManagedNodeMigration(
        _ candidate: ManagedNodeGatewayMigration.Candidate,
        generation: UInt64) async -> LaunchAgentEnableResult
    {
        do {
            guard let targetVersion = GatewayEnvironment.appVersionString() else {
                throw GatewayHostingError(message: "The bundled Gateway version could not be read.")
            }
            let operations = ManagedNodeGatewayMigration.liveOperations(
                checkCurrent: {
                    guard self.isCurrentGatewayStart(generation) else { throw CancellationError() }
                },
                resolveLegacyCLI: { try self.retainedServiceIntent() },
                verifyHealth: {
                    await (self.connection).shutdown()
                    let pid = await GatewayLaunchAgentManager.reusableLoadedGatewayPID(
                        port: candidate.port, allowUnconfigured: candidate.allowUnconfigured)
                    let context = self.gatewayReadinessContext(
                        purpose: .launchd,
                        port: candidate.port,
                        generation: generation,
                        readinessPID: pid,
                        launchAgentInstalled: true,
                        migrationDrain: true)
                    let terminal = await self.observeGatewayReadiness(
                        context: context,
                        deadlinePolicy: .fixed(timeout: GatewayLaunchAgentManager.startupMigrationTolerance),
                        clock: self.readinessClock)
                    guard case let .ready(instance, _, _) = terminal,
                          let pid, instance?.pid == pid
                    else { throw GatewayHostingError(message: "The migrated Gateway did not become healthy.") }
                },
                setServiceHosting: { current in
                    self.retainedServiceCLI = current.cli
                    self.storeHosting(.service)
                },
                canonicalUpdateCompleted: { self.recordCanonicalUpdate($0, generation: generation) },
                statusHandler: { self.appendLog("[gateway] \($0)\n") })
            let pending = PostAppUpdateReceiptStore.pending(currentVersion: targetVersion)
            let outcome = try await ManagedNodeGatewayMigration.run(
                candidate: candidate,
                targetVersion: targetVersion,
                pendingSetupRecovery: self.canonicalUpdateResult(for: pending, generation: generation)?
                    .receipt ?? pending,
                operations: operations)
            guard self.isCurrentGatewayStart(generation) else { throw CancellationError() }
            switch outcome {
            case .versionUpdated:
                self.nodeMigrationVersionUpdated = true
            case .preservedNewerRuntime:
                // Health satisfies runtime reconciliation, not outstanding core repair.
                // PostUpdate still owns update repair before it settles that receipt.
                self.nodeMigrationVersionUpdated = false
                self.nodeMigrationCompleted = PostAppUpdateReceiptStore.pending(
                    currentVersion: targetVersion)?.coreUpdatePending != true
            case .migrated:
                self.nodeMigrationVersionUpdated = false
                self.nodeMigrationCompleted = true
                self.retainedServiceCLI = nil
                do { try await BundledRuntime.garbageCollectAfterHealthy() } catch {
                    self.appendLog("[gateway] old runtime cleanup deferred: \(error.localizedDescription)\n")
                }
            }
            return .installedService
        } catch {
            if self.isCurrentGatewayStart(generation) {
                self.recordNodeMigrationFailure(error.localizedDescription)
                if error.localizedDescription.contains(GatewayLaunchAgentManager.runtimePinSelectionChanged) {
                    self.desiredActive = false
                    self.fail(error.localizedDescription)
                }
            }
            return .failed(error.localizedDescription)
        }
    }

    func refreshLegacyNodeCLI(
        afterCoreUpdate expected: GatewayLaunchAgentManager.InstalledServiceCLI) throws -> GatewayLaunchAgentManager
        .InstalledServiceCLI
    {
        let refreshed = try ManagedNodeGatewayMigration.refreshedLegacyCLI(
            after: expected, currentRetained: self.retainedServiceIntent())
        self.retainedServiceCLI = refreshed
        return refreshed
    }

    func retryManagedNodeMigration(
        coreRepairVerifiedCLI: GatewayLaunchAgentManager.InstalledServiceCLI? = nil) async throws
    {
        let retryGeneration = self.gatewayStartGeneration
        await self.waitForStartupAttempt()
        guard self.isCurrentGatewayStart(retryGeneration), !AppStateStore.shared.isPaused,
              !Task.isCancelled else { throw CancellationError() }
        let receipt = PostAppUpdateReceiptStore.pending(currentVersion: GatewayEnvironment.appVersionString())
        let failedRuntimeSwitch = self.nodeMigrationFailure != nil ||
            receipt?.hasPendingRuntimeMigration == true
        let retained = try self.nodeMigrationRetainedCLI()
        let namedServiceRetry = AppProfile.current.isActive && failedRuntimeSwitch &&
            GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty == false && retained != nil
        if namedServiceRetry || coreRepairVerifiedCLI != nil {
            let candidate = try await ManagedNodeGatewayMigration.candidate(
                onboardingSeen: AppStateStore.shared.onboardingSeen,
                installPolicy: CLIInstallPolicy.storedPolicy(),
                gatewayUpdateChannel: OpenClawConfigFile.gatewayUpdateChannel(),
                retainedCLI: retained,
                allowNamedServiceRetry: AppProfile.current.isActive,
                coreRepairVerifiedCLI: coreRepairVerifiedCLI)
            guard self.isCurrentGatewayStart(retryGeneration), !AppStateStore.shared.isPaused,
                  !Task.isCancelled else { throw CancellationError() }
            guard let candidate else {
                throw GatewayHostingError(message: "The retained Node service no longer matches this runtime retry; " +
                    "the existing service was preserved.")
            }
            self.nodeMigrationAttempted = true
            self.nodeMigrationFailure = nil
            self.nodeMigrationVersionUpdated = false
            self.nodeMigrationCompleted = false
            self.gatewayStartGeneration &+= 1
            let generation = self.gatewayStartGeneration
            self.status = .starting
            let result = await self.enableLaunchAgentIfNeeded(
                port: candidate.port, generation: generation, nodeMigration: candidate)
            if let failure = result.error, failure.contains(GatewayLaunchAgentManager.runtimePinSelectionChanged) {
                throw GatewayHostingError(message: failure)
            }
            guard self.isCurrentGatewayStart(generation) else { throw CancellationError() }
            if let failure = result.error {
                self.recordNodeMigrationFailure(failure)
                self.lastFailureReason = failure
                self.status = .failed(failure)
                throw GatewayHostingError(message: failure)
            }
            guard self.nodeMigrationCompleted || self.nodeMigrationVersionUpdated else {
                throw GatewayHostingError(
                    message: "The Gateway runtime switch did not finish; retry core repair first.")
            }
            self.status = .stopped
            self.startIfNeeded()
            await self.waitForStartupAttempt()
            return
        }
        self.nodeMigrationAttempted = false
        self.nodeMigrationFailure = nil
        self.nodeMigrationVersionUpdated = false
        self.nodeMigrationCompleted = false
        self.status = .stopped
        self.startIfNeeded()
        await self.waitForStartupAttempt()
        if let failure = self.nodeMigrationFailure { throw GatewayHostingError(message: failure) }
        if retained != nil, !self.nodeMigrationCompleted, !self.nodeMigrationVersionUpdated {
            throw GatewayHostingError(message: "The retained Gateway was not eligible for this runtime switch.")
        }
    }

    func storeHosting(_ hosting: GatewayHosting) {
        if hosting == .app { self.retainedServiceCLI = nil }
        AppDefaults.standard.set(hosting.rawValue, forKey: GatewayHosting.defaultsKey)
        self.hostingRevision &+= 1
    }

    func bundledGatewayEnvironment(
        runtime: BundledRuntime,
        hosting: GatewayHosting,
        capturedServiceEnvironment: [String: String] = [:]) throws -> [String: String]
    {
        let profile = AppProfile.current
        let retained = hosting == .service || OpenClawPaths.current.usesServicePaths(for: profile)
            ? try GatewayLaunchAgentManager.retainedServiceEnvironment(
                stateDirectory: profile.stateDirectoryURL(), profile: profile) : [:]
        return Self.bundledGatewayEnvironment(
            runtime: runtime,
            hosting: hosting,
            profile: profile,
            processEnvironment: ProcessInfo.processInfo.environment,
            retainedEnvironment: retained,
            searchPaths: CommandResolver.preferredPaths(),
            capturedServiceEnvironment: capturedServiceEnvironment)
    }

    static func bundledGatewayEnvironment(
        runtime: BundledRuntime,
        hosting: GatewayHosting,
        profile: AppProfile,
        processEnvironment: [String: String],
        retainedEnvironment: [String: String],
        searchPaths: [String],
        capturedServiceEnvironment: [String: String] = [:]) -> [String: String]
    {
        let standard = OpenClawPaths(profile: profile, environment: [:])
        let selected = hosting == .app ? OpenClawPaths(profile: profile, environment: processEnvironment) : standard
        let usesServicePaths = hosting == .service || selected.usesServicePaths(for: profile)
        let paths = usesServicePaths ? standard : selected
        var environment = processEnvironment
        // Only the standard profile paths own the service's retained settings and credentials.
        if usesServicePaths {
            environment.merge(retainedEnvironment) { _, retained in retained }
            environment.merge(capturedServiceEnvironment) { _, captured in captured }
        }
        let servicePaths = environment["PATH"]?.split(separator: ":").map(String.init) ?? []
        environment.merge(runtime.environment) { _, runtimeValue in runtimeValue }
        var seen = Set<String>()
        environment["PATH"] = ([runtime.bun.deletingLastPathComponent().path] + servicePaths + searchPaths)
            .filter { seen.insert($0).inserted }.joined(separator: ":")
        environment["OPENCLAW_PROFILE"] = profile.name ?? "default"
        environment["OPENCLAW_STATE_DIR"] = paths.childStateDirectory(for: profile).path
        environment["OPENCLAW_CONFIG_PATH"] = paths.config.path
        return environment
    }

    func currentBundledRuntime() async throws -> BundledRuntime {
        self.appendLog("[gateway] Pin migration pending; runtime preserved. Run openclaw doctor.\n")
        if self.gatewayHosting == .service,
           let cli = GatewayLaunchAgentManager.installedServiceCLI() ?? self.retainedServiceCLI,
           let runtime = cli.prefix.last.flatMap(BundledRuntime.init(serviceEntrypoint:))
        {
            if cli.matchesBundledRuntime(runtime) { return runtime }
        }
        if let runtime = try BundledRuntime.seeded() { return runtime }
        return try await BundledRuntime.seed()
    }

    func startAppHostedGateway(
        startGeneration: UInt64,
        port: Int = GatewayEnvironment.gatewayPort(),
        runtime selectedRuntime: BundledRuntime? = nil) async
    {
        // Preparation and the supervisor's stop drain can both suspend before a child starts.
        defer { self.settleAppHostedStartAfterPortChange(generation: startGeneration, port: port) }
        guard self.permitsAppHostedChildStart(generation: startGeneration, port: port) else { return }
        let installation = self.installation(for: port, whenMissing: .managed)
        guard installation == .managed else {
            let reason = installation == .unreadable
                ? Installation.ownershipFailure
                : "This Gateway is externally managed. Start it with its installation owner."
            self.fail(reason)
            return
        }
        do {
            let pin = try await GatewayLaunchAgentManager.runtimePinRecord(
                stateDirectory: AppProfile.current.stateDirectoryURL(), profile: .current)
            guard self.permitsAppHostedChildStart(generation: startGeneration, port: port) else { return }
            let runtime: BundledRuntime = if let selectedRuntime {
                selectedRuntime
            } else if pin?.status == .migrationPending {
                try await self.currentBundledRuntime()
            } else {
                try await BundledRuntime.seed()
            }
            guard self.permitsAppHostedChildStart(generation: startGeneration, port: port) else { return }
            let presence = await self.recoveryListenerPresence(port)
            if presence == .unknown, self.childSupervisor.processIdentifier != nil {
                // The supervisor retains the PID, not its launch port. Even if the configured port
                // changed during inspection, we can report uncertainty without acting on either port.
                let currentPort = GatewayEnvironment.gatewayPort()
                guard self.status == .starting, !self.hostingChangeInProgress,
                      self.permitsAppHostedChildStart(generation: startGeneration, port: currentPort) else { return }
                self.fail("Could not verify the existing app-hosted Gateway on port \(currentPort). " +
                    "No new Gateway was started. Stop the existing Gateway, then Retry.")
                return
            }
            guard self.status == .starting,
                  self.permitsAppHostedChildStart(generation: startGeneration, port: port) else { return }
            switch presence {
            case .present:
                _ = await self.attachExistingGatewayIfAvailable(port: port, startGeneration: startGeneration)
                return
            case .unknown:
                if !self.hasAppHostedGateway {
                    self.fail("Could not verify that port \(port) is clear. " +
                        "No app-hosted Gateway was started. Retry to check the port.")
                }
                return
            case .absent:
                break
            }
            guard self.isCurrentGatewayStart(startGeneration) else { return }
            let environment = try self.bundledGatewayEnvironment(runtime: runtime, hosting: .app)
            try OpenClawConfigFile.ensureAppHostedGatewayAuth(environment: environment)
            var launchedForThisPort = false
            let pid = try await self.childSupervisor.start(
                configuration: .init(
                    bun: runtime.bun,
                    packageRoot: runtime.packageRoot,
                    environment: environment,
                    logPath: GatewayLaunchAgentManager.launchdGatewayLogPath(),
                    port: port,
                    allowUnconfigured: self.hostsLocalGatewayWithRemotePrimary),
                mayLaunch: {
                    // The supervisor skips admission when returning an already-owned PID.
                    launchedForThisPort = self.permitsAppHostedChildStart(generation: startGeneration, port: port)
                    return launchedForThisPort
                })
            { [weak self] event in
                self?.handleChildEvent(event, port: port)
            }
            guard !Task.isCancelled, self.isCurrentGatewayStart(startGeneration),
                  self.childSupervisor.processIdentifier == pid, self.gatewayHosting == .app,
                  !AppStateStore.shared.isPaused,
                  !CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary
            else { return }
            let currentPort = GatewayEnvironment.gatewayPort()
            guard currentPort == port else {
                if launchedForThisPort {
                    await self.childSupervisor.stop()
                    // If the port moved again during the drain, even back to the original, Retry is still needed.
                    self.settleAppHostedStartAfterPortChange(generation: startGeneration, port: currentPort)
                } else if self.status == .starting, !self.hostingChangeInProgress {
                    self.fail("The Gateway port changed from \(port) to \(currentPort) during startup. " +
                        "Stop the existing app-hosted Gateway, then Retry on the configured port.")
                }
                return
            }
            await self.observeChildReadiness(pid: pid, port: port, generation: startGeneration)
        } catch is CancellationError {
            return
        } catch {
            guard self.permitsAppHostedChildStart(generation: startGeneration, port: port) else { return }
            self.fail(error.localizedDescription)
            self.appendLog("[gateway] \(error.localizedDescription)\n")
            self.logger.error("gateway child launch failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func handleChildEvent(_ event: GatewayChildSupervisor.Event, port: Int) {
        // A readiness retry can attach the same child. Its supervisor remains the event owner
        // until stop drains it, independently of which readiness attempt created the child.
        let generation = self.gatewayStartGeneration
        guard self.isCurrentGatewayStart(generation), self.launchAgentDisableTask == nil else { return }
        self.setLaunchAgentReadinessState(candidate: nil, failure: nil)
        self.gatewayStartTask?.cancel()
        switch event {
        case let .started(pid):
            self.status = .starting
            self.beginGatewayStartTask(generation: generation) { [weak self] in
                await self?.observeChildReadiness(pid: pid, port: port, generation: generation)
            }
        case let .restarting(delay):
            self.status = .starting
            self.appendLog("[gateway] child exited; restarting in \(delay)\n")
        case let .failed(reason):
            self.terminalChildFailureGeneration = generation
            self.desiredActive = false
            self.fail(reason)
            self.appendLog("[gateway] \(reason)\n")
        }
    }

    func prepareHostingRecoveryActivation(generation: UInt64, restoring: GatewayHosting) throws -> UInt64? {
        guard !self.isTerminating, self.gatewayStartGeneration == generation, !AppStateStore.shared.isPaused else {
            throw CancellationError()
        }
        guard !self.desiredActive else { return nil }
        guard restoring == .service, self.terminalChildFailureGeneration == generation else {
            throw CancellationError()
        }
        // The admitted switch still owns service custody. Rearm only its exhausted replacement
        // child; keep the failure fact until health or cleanup settles this recovery.
        self.desiredActive = true
        return generation
    }

    func finishHostingRecoveryActivation(
        _ failedGeneration: UInt64?, generation: UInt64, healthy: Bool, failure: String?)
    {
        guard let failedGeneration, self.terminalChildFailureGeneration == failedGeneration else { return }
        self.terminalChildFailureGeneration = nil
        if !healthy, self.gatewayStartGeneration == generation {
            self.desiredActive = false
            if let failure {
                self.fail(failure)
            }
        }
    }

    private func observeChildReadiness(pid: Int32, port: Int, generation: UInt64) async {
        let context = self.gatewayReadinessContext(
            purpose: .child, port: port, generation: generation, readinessPID: pid)
        let terminal = await self.observeGatewayReadiness(
            context: context,
            deadlinePolicy: .startup(timeout: GatewayLaunchAgentManager.startupMigrationTolerance),
            clock: self.readinessClock)
        if await self.publishGatewayReadinessTerminal(terminal, context: context) {
            do { try await BundledRuntime.garbageCollectAfterHealthy() } catch {
                self.appendLog("[gateway] old runtime cleanup deferred: \(error.localizedDescription)\n")
            }
        }
    }

    func shutdownAppHostedGateway() async {
        self.isTerminating = true
        self.canonicalUpdateStage = nil
        _ = try? await self.hostingChangeTask?.value
        // Already-admitted service writes and a pending pause settle before app exit.
        // Quitting otherwise leaves the always-on service alone.
        _ = await self.launchAgentEnableTask?.value
        await self.waitForPendingLaunchAgentDisable()
        guard self.childSupervisor.isActive || self.gatewayStartTask != nil || self.bundledUpdateTask != nil else {
            return
        }
        guard self.gatewayHosting == .app || self.childSupervisor.isActive else { return }
        let updateTask = self.bundledUpdateTask
        updateTask?.cancel()
        self.desiredActive = false
        self.gatewayStartGeneration &+= 1
        self.gatewayStartTask?.cancel()
        await self.childSupervisor.stop()
        await self.gatewayStartTask?.value
        _ = try? await updateTask?.value
        self.status = .stopped
    }

    func prepareBundledRuntimeAfterUpdate(source: ActivationSource = .recovery) async throws -> CLIInstaller
    .LocalGatewayActivation {
        var activationGeneration = self.gatewayStartGeneration
        while true {
            guard !self.isTerminating, !Task.isCancelled else { throw CancellationError() }
            if let task = self.bundledUpdateTask {
                let id = self.bundledUpdateTaskID
                let result = try await task.value
                let activation = try self.currentBundledRuntimeActivation(result)
                if source == .request, result.source == .recovery,
                   activation != .ready, !AppStateStore.shared.isPaused
                {
                    activationGeneration = result.generation
                    // An explicit Retry joins existing work, then gets one explicit attempt.
                    // Another requester may already own that attempt; its task must survive this cleanup.
                    if self.bundledUpdateTaskID == id {
                        self.bundledUpdateTask = nil
                        self.bundledUpdateTaskID = nil
                    }
                    continue
                }
                return activation
            }
            _ = try? await self.hostingChangeTask?.value
            if let activation = try self.validateBundledRuntimeArrival(generation: activationGeneration) {
                return activation
            }
            if self.bundledUpdateTask != nil { continue }
            let id = UUID()
            let generation = activationGeneration
            let paused = AppStateStore.shared.isPaused
            let task = Task { @MainActor in
                try await self.performBundledRuntimeUpdate(source: source, generation: generation, paused: paused)
            }
            self.bundledUpdateTask = task
            self.bundledUpdateTaskID = id
            defer {
                if self.bundledUpdateTaskID == id {
                    self.bundledUpdateTask = nil
                    self.bundledUpdateTaskID = nil
                }
            }
            return try await self.currentBundledRuntimeActivation(task.value)
        }
    }

    private func validateBundledRuntimeArrival(generation: UInt64) throws -> CLIInstaller.LocalGatewayActivation? {
        guard !self.isTerminating, !Task.isCancelled else { throw CancellationError() }
        guard self.gatewayStartGeneration == generation else {
            if AppStateStore.shared.isPaused { return .deferred }
            throw CancellationError()
        }
        return nil
    }

    private func bundledRuntimeUpdateIsPaused(generation: UInt64) throws -> Bool {
        guard !self.isTerminating, !Task.isCancelled else { throw CancellationError() }
        if AppStateStore.shared.isPaused { return true }
        guard self.gatewayStartGeneration == generation else { throw CancellationError() }
        return false
    }

    private func inactiveBundledRuntimeActivation() -> CLIInstaller.LocalGatewayActivation {
        if case let .failed(reason) = self.status { return .failed(reason: reason) }
        return .deferred
    }

    private func currentBundledRuntimeActivation(_ result: BundledRuntimeUpdateResult) throws -> CLIInstaller
    .LocalGatewayActivation {
        if result.activation == .deferred { return .deferred }
        if try self.bundledRuntimeUpdateIsPaused(generation: result.generation) { return .deferred }
        if result.activation == .ready {
            guard self.desiredActive else { return self.inactiveBundledRuntimeActivation() }
            if case let .failed(reason) = self.status { return .failed(reason: reason) }
        }
        return result.activation
    }

    func activatePreparedBundledRuntime(
        source: ActivationSource,
        generation: UInt64,
        selection: (hosting: GatewayHosting, port: Int, allowUnconfigured: Bool),
        expectedService: ManagedNodeGatewayMigration.ServiceCustody) async throws -> CLIInstaller
        .LocalGatewayActivation?
    {
        let current = try await ManagedNodeGatewayMigration.captureServiceCustody(requireService: false)
        if try self.bundledRuntimeUpdateIsPaused(generation: generation) { return .deferred }
        guard current == expectedService, self.installation == .managed,
              self.gatewayHosting == selection.hosting, GatewayEnvironment.gatewayPort() == selection.port,
              self.hostsLocalGatewayWithRemotePrimary == selection.allowUnconfigured,
              !CommandResolver.connectionModeIsRemote() || self.hostsLocalGatewayWithRemotePrimary
        else { throw GatewayHostingError(message: "Gateway ownership changed while preparing its runtime; retry.") }
        if source == .recovery, !self.desiredActive { return self.inactiveBundledRuntimeActivation() }
        // Preparation owns startup until the old host is drained. Explicit Retry restores
        // intent here, after seeding, without launching the previous broken runtime first.
        let wasChangingHosting = self.hostingChangeInProgress
        self.hostingChangeInProgress = true
        defer { self.hostingChangeInProgress = wasChangingHosting }
        self.setActive(true, source: source)
        return self.desiredActive ? nil : .failed(reason: self.lastFailureReason)
    }

    private func performBundledRuntimeUpdate(
        source: ActivationSource,
        generation updateGeneration: UInt64,
        paused: Bool) async throws -> BundledRuntimeUpdateResult
    {
        await self.waitForStartupAttempt()
        if let activation = try self.validateBundledRuntimeArrival(generation: updateGeneration) {
            return .init(activation: activation, generation: updateGeneration, source: source)
        }
        let ownedGeneration = updateGeneration
        func completion(_ activation: CLIInstaller.LocalGatewayActivation) -> BundledRuntimeUpdateResult {
            .init(activation: activation, generation: ownedGeneration, source: source)
        }
        try self.loadRetainedServiceForResume()
        guard self.usesSeededGateway else {
            throw GatewayHostingError(
                message: "This Gateway is no longer hosted by OpenClaw.app. Update it with its installation owner.")
        }
        let hosting = self.gatewayHosting
        let port = GatewayEnvironment.gatewayPort()
        let allowUnconfigured = self.hostsLocalGatewayWithRemotePrimary
        let custody = try await ManagedNodeGatewayMigration.captureServiceCustody(requireService: false)
        let preservedRuntime = custody.runtimePin?.status == .migrationPending ? try await self
            .currentBundledRuntime() : nil
        if preservedRuntime != nil, paused { return completion(.deferred) }
        let pausedUpdate = paused ? try self.preparePausedServiceUpdate() : nil
        self.hostingChangeInProgress = true
        defer { self.hostingChangeInProgress = false }
        let runtime = try await BundledRuntime.seed()
        if try self.bundledRuntimeUpdateIsPaused(generation: updateGeneration) || pausedUpdate != nil {
            if self.gatewayStartGeneration == updateGeneration {
                try await self.completePausedServiceUpdate(pausedUpdate, runtime: runtime) {
                    guard !self.isTerminating, !Task.isCancelled,
                          self.gatewayStartGeneration == updateGeneration
                    else { throw CancellationError() }
                }
            }
            return completion(.deferred)
        }
        guard self.gatewayHosting == hosting, GatewayEnvironment.gatewayPort() == port,
              self.hostsLocalGatewayWithRemotePrimary == allowUnconfigured
        else { throw GatewayHostingError(message: "Gateway selection changed while preparing its runtime; retry.") }
        if let activation = try await self.activatePreparedBundledRuntime(
            source: source,
            generation: updateGeneration,
            selection: (hosting, port, allowUnconfigured),
            expectedService: custody) { return completion(activation) }
        if let cli = GatewayLaunchAgentManager.installedServiceCLI(), cli.selectsRelease {
            guard preservedRuntime == nil,
                  cli.usesBundledPackage(stateDirectory: AppProfile.current.stateDirectoryURL()),
                  let replacement = StaleGatewayServiceReplacement.replacing(cli, with: runtime)
            else { throw GatewayHostingError(message: Installation.ownershipFailure) }
            try await replacement.run()
            let ready = await self.waitForGatewayReady(launchAgentInstalled: true)
            return completion(ready ? .ready : .failed(reason: self.lastFailureReason))
        }
        return try await self.repairPreparedBundledRuntime(
            runtime: runtime, source: source, expectedService: custody, preservedRuntime: preservedRuntime)
    }
}
