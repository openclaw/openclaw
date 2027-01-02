import Foundation

extension GatewayProcessManager {
    struct LaunchAgentReadinessFailure: Equatable {
        let port: Int
        let pid: Int32
    }

    struct LaunchAgentReadinessCandidate: Equatable {
        let failure: LaunchAgentReadinessFailure
        let generation: UInt64
    }

    struct GatewayReadinessContext {
        let purpose: GatewayReadinessPurpose
        let port: Int
        let generation: UInt64
        let readinessPID: Int32?
        let readinessRevision: UInt64
        let readinessCandidate: LaunchAgentReadinessCandidate?
        let readinessFailure: LaunchAgentReadinessFailure?
        let endpointPIDBeforeProbe: Int32?
        let launchAgentInstalled: Bool
        let inspectionFailure: String?
        let migrationDrain: Bool
    }

    enum Installation {
        case managed, external, unreadable

        static let ownershipFailure =
            "Could not read the Gateway service ownership record. Check the Gateway LaunchAgent and retry."
    }

    func installation(for port: Int, whenMissing: Installation) -> Installation {
        if GatewayLaunchAgentManager.isLaunchAgentWriteDisabled() { return .external }
        guard let arguments = GatewayLaunchAgentManager.launchdProgramArguments() else { return .unreadable }
        if !arguments.isEmpty {
            return CLIInstallPrompter.launchAgentUsesManagedCLI(programArguments: arguments) ? .managed : .external
        }
        if let gatewayOwnership, gatewayOwnership.port == port { return gatewayOwnership.installation }
        if BundledRuntime.isBundledApp {
            do {
                let home = LaunchAgentPlist.homeDirectoryURL
                if try GatewayLaunchAgentManager.legacyNodeInstallIsExternal(homeDirectory: home) { return .external }
                if ![nil, "exact"].contains(CLIInstallPolicy.storedPolicy()),
                   try GatewayLaunchAgentManager.hasLegacyManagedNodeInstall(homeDirectory: home) { return .external }
            } catch { return .unreadable }
        }
        return whenMissing
    }

    struct ServiceRestoration: Sendable, Equatable {
        let retained: GatewayLaunchAgentManager.InstalledServiceCLI
        let installer: BundledRuntime

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.retained == rhs.retained && lhs.installer.root == rhs.installer.root
        }
    }

    struct LaunchAgentEnableRequest: Sendable {
        let port: Int
        let allowUnconfigured: Bool
        let generation: UInt64
        let runtimeForUpdate: BundledRuntime?
        let runtimeEnvironment: [String: String]?
        let nodeMigration: ManagedNodeGatewayMigration.Candidate?
        let serviceForRestoration: ServiceRestoration?
        let expectedServiceAuthority: GatewayLaunchAgentManager.ServiceAuthority?
        let mutationCheck: (@MainActor @Sendable () async throws -> Void)?
        var invocationIDs: [UInt64]

        func hasSameConfiguration(as other: LaunchAgentEnableRequest) -> Bool {
            self.port == other.port &&
                self.allowUnconfigured == other.allowUnconfigured &&
                self.generation == other.generation &&
                self.runtimeForUpdate?.root == other.runtimeForUpdate?.root &&
                self.runtimeEnvironment == other.runtimeEnvironment &&
                self.nodeMigration == other.nodeMigration &&
                self.serviceForRestoration == other.serviceForRestoration &&
                self.expectedServiceAuthority == other.expectedServiceAuthority &&
                (self.mutationCheck == nil) == (other.mutationCheck == nil)
        }
    }

    enum LaunchAgentEnableResult: Sendable {
        case skipped
        case installedService
        case failed(String)
        case deferred(String)

        var error: String? {
            if case let .failed(message) = self {
                message
            } else { nil }
        }

        var installed: Bool {
            if case .installedService = self {
                true
            } else {
                false
            }
        }

        var inspectionFailure: String? {
            if case let .deferred(message) = self {
                message
            } else { nil }
        }
    }

    /// Older app releases removed the plist on pause without retaining a command.
    /// Only file evidence is consulted here: paused startup must not wake the CLI.
    func initializeGatewayHosting() throws {
        guard self.canInferLegacyServiceHosting,
              AppDefaults.standard.object(forKey: GatewayHosting.defaultsKey) == nil,
              let arguments = GatewayLaunchAgentManager.launchdProgramArguments() else { return }
        let managed: Bool
        if arguments.isEmpty {
            managed = try GatewayLaunchAgentManager.hasLegacyManagedNodeInstall(
                homeDirectory: LaunchAgentPlist.homeDirectoryURL)
        } else {
            let state = AppProfile.current.stateDirectoryURL(homeDirectory: LaunchAgentPlist.homeDirectoryURL)
            let artifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
                directory: state.appendingPathComponent("service-env"), profile: .current)
            let command = GatewayLaunchAgentManager.installedGatewayCommand(
                programArguments: arguments,
                environmentFile: artifacts.environment,
                environmentWrapper: artifacts.wrapper)
            managed = CLIInstallPrompter.launchAgentUsesManagedCLI(
                programArguments: arguments, homeDirectory: LaunchAgentPlist.homeDirectoryURL) &&
                command?.first.map { GatewayLaunchAgentManager.isManagedNode($0, stateDirectory: state) } == true
        }
        if managed {
            AppDefaults.standard.set(GatewayHosting.service.rawValue, forKey: GatewayHosting.defaultsKey)
        }
    }

    func shouldDeferLegacyServiceWhilePaused() throws -> Bool {
        guard AppDefaults.standard.bool(forKey: pauseDefaultsKey) else { return false }
        return try self.hasUnrecordedLegacyManagedService()
    }

    private var canInferLegacyServiceHosting: Bool {
        BundledRuntime.isBundledApp && self.retainedServiceCLI == nil &&
            AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) == nil &&
            AppDefaults.standard.string(forKey: GatewayHosting.defaultsKey) != GatewayHosting.app.rawValue &&
            AppDefaults.standard.bool(forKey: onboardingSeenKey) &&
            CommandResolver.connectionSettings().mode == .local &&
            !GatewayLaunchAgentManager.isLaunchAgentWriteDisabled() &&
            [nil, "exact"].contains(CLIInstallPolicy.storedPolicy())
    }

    private func hasUnrecordedLegacyManagedService() throws -> Bool {
        guard self.canInferLegacyServiceHosting,
              GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty == true else { return false }
        return try GatewayLaunchAgentManager.hasLegacyManagedNodeInstall(
            homeDirectory: LaunchAgentPlist.homeDirectoryURL)
    }

    private var cachedResumeCLI: GatewayLaunchAgentManager.InstalledServiceCLI? {
        self.retainedServiceCLI?.selectsRelease == true ? nil : self.retainedServiceCLI
    }

    func retainedServiceIntent() throws -> GatewayLaunchAgentManager.InstalledServiceCLI? {
        if let cachedResumeCLI { return cachedResumeCLI }
        guard let stored = AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) else {
            return nil
        }
        guard let data = stored as? Data else {
            throw GatewayHostingError(message: "The retained Gateway command could not be read.")
        }
        var cli = try GatewayLaunchAgentManager.retainedServiceIntent(
            from: data, stateDirectory: AppProfile.current.stateDirectoryURL())
        if let retainedServiceCLI, retainedServiceCLI.sourcePrefix == cli.sourcePrefix {
            cli.environment = retainedServiceCLI.environment.merging(cli.environment) { _, current in current }
        }
        return cli
    }

    func nodeMigrationRetainedCLI() throws -> GatewayLaunchAgentManager.InstalledServiceCLI? {
        // A restored service needs the saved command only to identify its rollback target.
        // The migration owner captures execution authority from the actual installed service.
        if GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty == true {
            return try self.serviceCLIForResume()
        }
        if GatewayLaunchAgentManager.installedServiceCLI()?.selectsRelease == true { return nil }
        return try? self.retainedServiceIntent()
    }

    func serviceCLIForResume() throws -> GatewayLaunchAgentManager.InstalledServiceCLI? {
        guard let cli = try self.retainedServiceIntent() else {
            guard !AppDefaults.standard.bool(forKey: pauseDefaultsKey),
                  try self.hasUnrecordedLegacyManagedService() else { return nil }
            return try GatewayLaunchAgentManager.legacyManagedNodeCLI(homeDirectory: LaunchAgentPlist.homeDirectoryURL)
        }
        return try GatewayLaunchAgentManager.resumedServiceCLI(
            cli, stateDirectory: AppProfile.current.stateDirectoryURL())
    }

    func loadRetainedServiceForResume() throws {
        guard self.cachedResumeCLI == nil else { return }
        try self.initializeGatewayHosting()
        // An installed service has its own current command; a saved pause record does not supersede it.
        guard GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty == true else { return }
        if let cli = try self.serviceCLIForResume() { self.retainedServiceCLI = cli }
    }

    func retainManagedServiceForResume(
        expectedServiceAuthority: GatewayLaunchAgentManager.ServiceAuthority? = nil) async throws
        -> (authority: GatewayLaunchAgentManager.ServiceAuthority, migrationPending: Bool)
    {
        let custody = try expectedServiceAuthority ?? GatewayLaunchAgentManager.gatewayServiceAuthority()
        // A missing plist is a known state; a present record that cannot be captured must survive Pause.
        if custody.definition.plist == nil {
            if let error = custody.currentError() { throw GatewayHostingError(message: error) }
            return (custody, false)
        }
        guard self.installation == .managed,
              let snapshot = GatewayLaunchAgentManager.launchdConfigSnapshot(),
              var cli = GatewayLaunchAgentManager.installedServiceCLI()
        else {
            throw GatewayHostingError(
                message: "The Gateway service command could not be retained. " +
                    "The service was preserved; repair its LaunchAgent before pausing.")
        }
        let state = AppProfile.current.stateDirectoryURL()
        let pin = try await GatewayLaunchAgentManager.runtimePinRecord(stateDirectory: state, profile: .current)
        guard try await GatewayLaunchAgentManager.runtimePinRecord(stateDirectory: state, profile: .current) == pin,
              GatewayLaunchAgentManager.launchdConfigSnapshot() == snapshot,
              custody.currentError() == nil
        else { throw GatewayHostingError(message: "The Gateway service changed before pausing; retry.") }
        cli.hadRuntimePin = pin != nil
        _ = try GatewayLaunchAgentManager.retainedServiceIntent(
            from: GatewayLaunchAgentManager.resumeData(for: cli), stateDirectory: state)
        self.retainedServiceCLI = cli
        return (custody, pin?.status == .migrationPending)
    }

    struct PausedServiceUpdate {
        let cli: GatewayLaunchAgentManager.InstalledServiceCLI?
        let record: Data?
    }

    func preparePausedServiceUpdate() throws -> PausedServiceUpdate? {
        guard self.gatewayHosting == .service else { return nil }
        try self.loadRetainedServiceForResume()
        guard GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty == true else {
            let olderApp = GatewayLaunchAgentManager.appOlderThanConfig
            throw GatewayHostingError(
                message: self.lastFailureReason == olderApp ? olderApp :
                    "The Gateway service did not finish pausing. Pause it before retrying the update.")
        }
        return PausedServiceUpdate(
            cli: self.retainedServiceCLI,
            record: AppDefaults.standard.data(forKey: GatewayLaunchAgentManager.resumeCommandKey))
    }

    func completePausedServiceUpdate(
        _ update: PausedServiceUpdate?,
        runtime: BundledRuntime,
        checkCurrent: () throws -> Void) async throws
    {
        guard let update else { return }
        let pin = try await GatewayLaunchAgentManager.runtimePinRecord(
            stateDirectory: AppProfile.current.stateDirectoryURL(), profile: .current)
        try checkCurrent()
        guard GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty == true, pin == nil,
              AppDefaults.standard.data(forKey: GatewayLaunchAgentManager.resumeCommandKey) == update.record
        else {
            throw GatewayHostingError(message: "Gateway service or runtime selection changed while updating; retry.")
        }
        guard let cli = update.cli else { return }
        let state = AppProfile.current.stateDirectoryURL()
        let resume = try GatewayLaunchAgentManager.updatedBundledResumeCLI(
            cli, runtime: runtime, stateDirectory: state)
        if resume.selectsRelease {
            guard !resume.matchesBundledRuntime(runtime) else { return }
            let previous = try GatewayLaunchAgentManager.resumedServiceCLI(resume)
            guard previous.usesBundledPackage(stateDirectory: state),
                  let replacement = StaleGatewayServiceReplacement.replacing(previous, with: runtime)
            else { throw GatewayHostingError(message: Installation.ownershipFailure) }
            _ = try await replacement.publish()
            return
        }
        self.retainedServiceCLI = resume
    }
}
