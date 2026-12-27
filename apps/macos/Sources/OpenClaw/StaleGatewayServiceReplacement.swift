import Foundation

/// An in-place app update leaves the previous build's app-managed Gateway running. This build
/// publishes its seeded runtime as the release launcher's pending release and restarts the
/// service once. The launcher owns the trial: the new build migrates state at boot, and a failed
/// trial restores the previous release with its pre-migration databases. Credentials are
/// prepared only after the trial settles, so they never migrate state an older Gateway serves.
@MainActor
struct StaleGatewayServiceReplacement {
    /// Every handoff failure, so startup reports it instead of credential recovery steps.
    struct Failure: LocalizedError {
        let message: String
        var helpURL: URL?

        var errorDescription: String? {
            self.message
        }
    }

    struct Trial: Decodable {
        let phase: String
        var target: String?

        nonisolated static func read(in releases: URL) -> Self? {
            try? JSONDecoder().decode(Self.self, from: Data(contentsOf: releases.appendingPathComponent(".trial")))
        }
    }

    let publish: () async throws -> Trial
    let restart: () async -> String?
    /// Receives the restart error, which decides only if the launcher never starts the trial:
    /// the restart's own health wait is shorter than a long migration.
    let settle: (String?) async throws -> Void

    func run() async throws {
        do {
            let trial = try await self.publish()
            if trial.phase == "kept" { return }
            let restartError = await self.restart()
            if trial.phase == "committed" {
                if let restartError { throw Failure(message: restartError) }
                return
            }
            try await self.settle(restartError)
        } catch let error as Failure {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw Failure(message: error.localizedDescription)
        }
    }

    /// Replacing the service moves the Gateway to this build's version, so it follows the same
    /// update policy as setup and post-update repair: extended-stable and channel install
    /// policies keep the operator's Gateway.
    nonisolated static func admits(
        connectionMode: AppState.ConnectionMode,
        hostsLocalGateway: Bool,
        isPaused: Bool,
        launchAgentUsesManagedCLI: Bool,
        gatewayUpdateChannel: String?,
        installPolicy: String?,
        launchAgentWriteDisabled: Bool) -> Bool
    {
        GatewayAutostartPolicy.shouldStartGateway(
            mode: connectionMode,
            paused: isPaused,
            hostsLocalGateway: hostsLocalGateway) && CLIInstallPrompter.managedRepairGatesOpen(
            launchAgentUsesManagedCLI: launchAgentUsesManagedCLI,
            gatewayUpdateChannel: gatewayUpdateChannel,
            installPolicy: installPolicy,
            launchAgentWriteDisabled: launchAgentWriteDisabled)
    }

    static func detect(
        previous: GatewayLaunchAgentManager.InstalledServiceCLI?,
        bundle: Bundle = .main,
        profile: AppProfile = .current) async -> Self?
    {
        let app = AppStateStore.shared
        let hostsLocalGateway = app.hostsLocalGatewayWithRemotePrimary
        let state = profile.stateDirectoryURL()
        guard let buildID = bundle.infoDictionary?["OpenClawRuntimeBuildID"] as? String,
              let previous
        else { return nil }
        let appManaged = previous.usesAppManagedCLI
        guard Self.admits(
            connectionMode: app.connectionMode,
            hostsLocalGateway: hostsLocalGateway,
            isPaused: app.isPaused,
            launchAgentUsesManagedCLI: appManaged,
            gatewayUpdateChannel: OpenClawConfigFile.gatewayUpdateChannel(),
            installPolicy: CLIInstallPolicy.storedPolicy(),
            launchAgentWriteDisabled: GatewayLaunchAgentManager.isLaunchAgentWriteDisabled()),
            GatewayLaunchAgentManager.bundledRuntimeReplacementError(
                appManaged: appManaged,
                installedRuntimePath: previous.prefix.first,
                stateDirectory: state) == nil,
            await self.needsHandoff(previous, buildID: buildID, state: state),
            let runtime = try? await BundledRuntime.seed(bundle: bundle, profile: profile)
        else { return nil }
        return Self.replacing(previous, with: runtime, profile: profile)
    }

    static func needsHandoff(
        _ previous: GatewayLaunchAgentManager.InstalledServiceCLI,
        buildID: String,
        state: URL) async -> Bool
    {
        let runtime = BundledRuntime(root: state.appendingPathComponent("runtime/\(buildID)"))
        guard previous.matchesBundledRuntime(runtime) else { return true }
        if !previous.selectsRelease {
            guard let trial = Trial.read(in: state.appendingPathComponent("git-install/releases")) else { return false }
            return trial.target == "releases/\(buildID)/openclaw" && trial.phase != "rolled-back"
        }
        guard let authority = previous.serviceAuthority else { return false }
        let target = "gui/\(getuid())/\(authority.plist.deletingPathExtension().lastPathComponent)"
        let job = await ShellExecutor.runDetailed(
            command: ["/bin/launchctl", "print", target], cwd: nil, env: nil, timeout: AppTimeouts.seconds(
                "macos.service.launchctl",
                default: 2))
        return job.success && GatewayLaunchAgentManager.runsDirectGateway(
            job.stdout, authority: authority, stateDirectory: state)
    }

    static func replacing(
        _ previous: GatewayLaunchAgentManager.InstalledServiceCLI,
        with runtime: BundledRuntime,
        profile: AppProfile = .current) -> Self?
    {
        guard let authority = previous.serviceAuthority else { return nil }
        let releases = profile.stateDirectoryURL().appendingPathComponent("git-install/releases")
        return Self(
            publish: {
                if let error = GatewayLaunchAgentManager.serviceUpdateAuthorityError(for: previous) {
                    throw GatewayHostingError(message: error)
                }
                try await runtime.publishServiceBun()
                func run(_ arguments: [String]) async throws -> String {
                    try Task.checkCancellation()
                    let result = await ShellExecutor.runDetailed(
                        command: profile.localCLICommand(prefix: runtime.cliCommand, arguments: arguments + ["--json"]),
                        cwd: runtime.packageRoot.path,
                        env: GatewayLaunchAgentManager.daemonEnvironment(runtime: runtime, profile: profile),
                        timeout: CLIInstaller.managedUpdateTimeout,
                        beforeSpawn: {
                            arguments.first == "update"
                                ? GatewayLaunchAgentManager.serviceUpdateAuthorityError(for: previous) : nil
                        })
                    guard result.success, !result.timedOut, result.exitCode == 0 else {
                        let detail = [result.preflightError, result.stderr, result.errorMessage]
                            .compactMap { $0?.nonEmpty }.first ?? "The updated Gateway could not be published."
                        throw GatewayHostingError(message: String(detail.suffix(4000)))
                    }
                    return result.stdout
                }
                func staged() -> Bool {
                    guard let saved = GatewayLaunchAgentManager.installedServiceCLI() else { return false }
                    return saved.selectsRelease &&
                        saved.prefix.first == runtime.serviceBun.resolvingSymlinksInPath().path
                }
                let bun = runtime.serviceBun.path
                let output = try await run(["update", "publish-app", "--service-runtime", bun])
                let trial = try JSONDecoder().decode(Trial.self, from: Data(output.utf8))
                if trial.phase == "kept" || authority.definition.plist == nil { return trial }
                if !staged(), let error = GatewayLaunchAgentManager.serviceUpdateAuthorityError(for: previous) {
                    throw GatewayHostingError(message: error)
                }
                let repairFailure = Failure(
                    message: String(localized: "OpenClaw couldn’t repair your saved startup settings."),
                    helpURL: URL(string: "https://docs.openclaw.ai/platforms/mac/bundled-gateway#manual-recovery"))
                do {
                    _ = try await run([
                        "gateway", "install", "--stage-only", "--force", "--runtime", "bun", "--runtime-path", bun,
                    ])
                } catch is GatewayHostingError {
                    try Task.checkCancellation()
                    throw repairFailure
                }
                guard staged() else { throw repairFailure }
                return trial
            },
            // The CLI reloads the staged launchd definition; a bare kickstart reuses the loaded one.
            restart: { await GatewayLaunchAgentManager.runDaemonCommand(["restart"], runtime: runtime) },
            settle: { try await Self.awaitTrial(releases: releases, restartError: $0) })
    }

    /// The launcher records the trial outcome; reading it never opens state.
    nonisolated static func awaitTrial(
        releases: URL,
        restartError: String? = nil,
        deadline: Date = Date().addingTimeInterval(AppTimeouts.seconds("macos.service.replacement", default: 21 * 60)),
        startGrace: TimeInterval = 15,
        waitForNextPoll: @Sendable () async throws -> Void = { try await Task.sleep(for: .seconds(2)) }) async throws
    {
        let started = Date()
        while Date() < deadline {
            try Task.checkCancellation()
            let trial = Trial.read(in: releases)
            switch trial?.phase {
            case "committed": return
            case "rolled-back":
                throw Failure(message: String(localized: """
                The updated Gateway couldn’t start, so OpenClaw switched back to the previous version. \
                Quit and reopen OpenClaw to try again.
                """))
            case "pending" where restartError != nil && Date().timeIntervalSince(started) > startGrace:
                throw Failure(message: restartError ?? "")
            default: try await waitForNextPoll()
            }
        }
        throw Failure(message: "The updated Gateway did not report a result in time. Reopen OpenClaw to check again.")
    }
}
