import CryptoKit
import Darwin
import Foundation

/// An in-place app update leaves the previous build's app-managed Gateway service running.
/// That Gateway owns shared state, so this build's CLI can neither migrate client credentials
/// nor install its service while it runs, and cannot install the service before credentials are
/// migrated. Startup therefore stops the stale service, prepares credentials, then installs this
/// build's runtime. A refused replacement must not fall through to an ordinary reinstall.
@MainActor
struct StaleGatewayServiceReplacement {
    struct StopReceipt: Decodable, Sendable {
        let ok: Bool
        let unloadedByThisStop: Bool
        let wasRunning: Bool
    }

    struct ServiceFailure: LocalizedError {
        let detail: String
        var errorDescription: String? {
            "OpenClaw could not replace the Gateway service. " +
                "Check the service with openclaw gateway status, then reopen the app."
        }
    }

    let stop: () async throws -> StopReceipt
    let restore: () async -> Void
    let install: () async -> String?
    let canRestore: () async -> Bool

    struct CredentialTarget: Sendable {
        let entrypoint: String
        let registrationHome: URL
        let definition: String
    }

    let credentialTarget: CredentialTarget

    private static let shippedLaunchAgentEnvWrapperDigests: Set<String> = [
        "67d5fd3def731eb5f63bc67ddce5ea45fcb1e06d3266ad1a2cfefa8031dda8fd",
        "08abc38cdc39727ed8580697adac8004bbac7ee7647c9d3d3c96a7fe403cf75a",
    ]

    func run(prepareCredentials: (CredentialTarget) async throws -> Void) async throws {
        let receipt = try await self.stop()
        do {
            try await prepareCredentials(self.credentialTarget)
        } catch {
            if receipt.unloadedByThisStop, receipt.wasRunning,
               !(error is ServiceFailure), !(error is CLIInstaller.DoctorProcessesUnsettled),
               !(error is CancellationError), !Task.isCancelled, await self.canRestore(), !Task.isCancelled
            {
                await self.restore()
            }
            throw error
        }
        if let error = await self.install() { throw ServiceFailure(detail: error) }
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

    static func detect(bundle: Bundle = .main, profile: AppProfile = .current) async throws -> Self? {
        let app = AppStateStore.shared
        let hostsLocalGateway = app.hostsLocalGatewayWithRemotePrimary
        let allowUnconfigured = app.connectionMode == .remote && hostsLocalGateway
        let home = LaunchAgentPlist.homeDirectoryURL
        let runtimes = profile.stateDirectoryURL(homeDirectory: home).appendingPathComponent("runtime")
        guard let buildID = bundle.infoDictionary?["OpenClawRuntimeBuildID"] as? String else { return nil }
        guard Self.admits(
            connectionMode: app.connectionMode,
            hostsLocalGateway: hostsLocalGateway,
            isPaused: app.isPaused,
            launchAgentUsesManagedCLI: true,
            gatewayUpdateChannel: OpenClawConfigFile.gatewayUpdateChannel(),
            installPolicy: CLIInstallPolicy.storedPolicy(),
            launchAgentWriteDisabled: GatewayLaunchAgentManager.isLaunchAgentWriteDisabled())
        else { return nil }
        let previous: GatewayLaunchAgentManager.InstalledServiceCLI
        do {
            guard let service = try GatewayLaunchAgentManager.startupServiceCLI(runtimes: runtimes, profile: profile)
            else { return nil }
            previous = service
        } catch {
            throw ServiceFailure(detail: "The existing Gateway service registration could not be verified.")
        }
        if let error = Self.previousInstallationError(for: previous, home: home, profile: profile) {
            throw ServiceFailure(detail: error)
        }
        guard !previous.matchesBundledRuntime(BundledRuntime(root: runtimes.appendingPathComponent(buildID)))
        else { return nil }
        let runtime: BundledRuntime
        do {
            runtime = try await BundledRuntime.seed(bundle: bundle, profile: profile)
        } catch let error as CancellationError {
            throw error
        } catch {
            throw ServiceFailure(detail: error.localizedDescription)
        }
        guard let replacement = Self.replacing(previous, with: runtime, allowUnconfigured: allowUnconfigured) else {
            throw ServiceFailure(detail: "The stale Gateway service registration could not be verified.")
        }
        return replacement
    }

    /// Every lifecycle call keeps the service custody captured at detection, so a service the
    /// operator reassigns while this build seeds or migrates is refused before dispatch.
    static func replacing(
        _ previous: GatewayLaunchAgentManager.InstalledServiceCLI,
        with runtime: BundledRuntime,
        allowUnconfigured: Bool) -> Self?
    {
        guard let authority = replacementAuthority(for: previous),
              let replacementDigest = authority.definition.replacementDigest,
              let activationDigest = authority.definition.activationDigest(
                  usesGeneratedEnvironment: previous.usesGeneratedEnvironment),
              let home = authority.registrationHome(for: .current),
              let entrypoint = previous.prefix.last,
              let doctorEntrypoint = physicalPath(entrypoint) else { return nil }
        let checkCurrent: @MainActor @Sendable () async throws -> Void = {
            if let error = GatewayLaunchAgentManager.serviceUpdateAuthorityError(for: previous) {
                throw GatewayHostingError(message: error)
            }
        }
        let checkPrevious: @MainActor @Sendable () async throws -> Void = {
            try await checkCurrent()
            if let error = Self.previousInstallationError(for: previous, home: home) {
                throw GatewayHostingError(message: error)
            }
        }
        return Self(
            stop: {
                // The app owns this service; --force only answers the CLI's non-interactive guard.
                try await GatewayLaunchAgentManager.stopForReplacement(
                    runtime: runtime, authority: authority, definition: replacementDigest, checkCurrent: checkPrevious)
            },
            restore: {
                let error = await GatewayLaunchAgentManager.runDaemonCommand(
                    ["start", "--expected-launchd-definition", activationDigest],
                    runtime: runtime,
                    legacyAuthority: previous,
                    expectedServiceAuthority: authority,
                    checkCurrent: checkPrevious)
                if error != nil {
                    Logger(subsystem: "ai.openclaw", category: "gateway.launchd").error(
                        "Could not safely restore the unloaded Gateway; no further service action was taken.")
                }
            },
            install: {
                let environment: [String: String]
                do {
                    environment = try GatewayProcessManager.shared.appHostedEnvironment(
                        runtime: runtime, capturedServiceEnvironment: previous.environment)
                } catch { return error.localizedDescription }
                return await GatewayLaunchAgentManager.reinstallBundledRuntime(
                    runtime: runtime,
                    port: GatewayEnvironment.gatewayPort(),
                    allowUnconfigured: allowUnconfigured,
                    environment: environment,
                    expectedServiceAuthority: authority,
                    replacingStoppedService: previous,
                    checkCurrent: checkCurrent)
            },
            canRestore: { await Self.previousServiceAcceptsState(previous, entrypoint: entrypoint) },
            credentialTarget: CredentialTarget(
                entrypoint: doctorEntrypoint, registrationHome: home, definition: replacementDigest))
    }

    static func replacementAuthority(for service: GatewayLaunchAgentManager.InstalledServiceCLI)
        -> GatewayLaunchAgentManager.ServiceAuthority?
    {
        self.replacementSource(for: service)?.authority
    }

    static func replacementSource(for service: GatewayLaunchAgentManager.InstalledServiceCLI)
        -> (authority: GatewayLaunchAgentManager.ServiceAuthority, installation: BundledRuntime)?
    {
        guard service.launchAgentLabel == AppProfile.current.gatewayLaunchAgentLabel,
              service.programMatchesArguments, let authority = service.serviceAuthority,
              let home = authority.registrationHome(for: .current),
              let installed = previousInstallation(for: service, home: home)
        else { return nil }
        if let serviceHome = service.environment["HOME"], serviceHome != home.path { return nil }
        guard service.usesGeneratedEnvironment else { return (authority, installed) }
        guard let exports = try? String(contentsOf: authority.environment, encoding: .utf8),
              let generated = try? LaunchAgentPlist.parseGeneratedEnvironment(exports),
              generated["HOME"] == nil || generated["HOME"] == home.path,
              let wrapper = try? GatewayLaunchAgentManager.captureServiceFile(at: authority.wrapper),
              GatewayLaunchAgentManager.ServiceDefinitionDigest(
                  plist: nil, environment: nil, wrapper: wrapper.digestData).wrapper == authority.definition.wrapper
        else { return nil }
        let digest = SHA256.hash(data: wrapper.contents).map { String(format: "%02x", $0) }.joined()
        return Self.shippedLaunchAgentEnvWrapperDigests.contains(digest) ? (authority, installed) : nil
    }

    nonisolated static func previousInstallationError(
        for service: GatewayLaunchAgentManager.InstalledServiceCLI, home: URL, profile: AppProfile = .current)
        -> String?
    {
        self.previousInstallation(for: service, home: home, profile: profile) == nil
            ? "The installed Gateway command does not match its app runtime." : nil
    }

    private nonisolated static func previousInstallation(
        for service: GatewayLaunchAgentManager.InstalledServiceCLI, home: URL, profile: AppProfile = .current)
        -> BundledRuntime?
    {
        guard let source = service.sourcePrefix, let bun = source.first, let cli = source.last,
              let declared = BundledRuntime(serviceEntrypoint: cli),
              GatewayLaunchAgentManager.serviceCommandPathError(for: service) == nil,
              let physicalHome = self.physicalPath(home.path)
        else { return nil }
        let builds = profile.stateDirectoryURL(homeDirectory: home).appendingPathComponent("runtime")
        let build = declared.root.lastPathComponent
        guard declared.root.deletingLastPathComponent().path == builds.path,
              ![".", "..", "current", "previous", "service"].contains(build), !build.contains(".partial-"),
              let entry = ["openclaw.mjs", "dist/entry.js", "dist/entry.mjs", "dist/index.js", "dist/index.mjs"]
                  .first(where: { declared.packageRoot.appendingPathComponent($0).path == cli })
        else { return nil }
        let state = profile.stateDirectoryURL(homeDirectory: URL(fileURLWithPath: physicalHome))
        let installed = BundledRuntime(root: state.appendingPathComponent("runtime").appendingPathComponent(build))
        guard self.isPhysicalFile(cli, at: installed.packageRoot.appendingPathComponent(entry)),
              self.isPhysicalFile(declared.bun.path, at: installed.bun),
              FileManager.default.isExecutableFile(atPath: bun)
        else { return nil }
        if bun == declared.bun.path { return installed }
        guard bun == declared.serviceBun.path, self.isPhysicalFile(bun, at: installed.serviceBun),
              FileManager.default.contentsEqual(atPath: bun, andPath: installed.bun.path)
        else { return nil }
        return installed
    }

    private nonisolated static func isPhysicalFile(_ path: String, at expected: URL) -> Bool {
        var info = stat()
        return self.physicalPath(path) == expected.path && stat(path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFREG
    }

    private nonisolated static func physicalPath(_ path: String) -> String? {
        guard !path.utf8.contains(0), let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }
}
