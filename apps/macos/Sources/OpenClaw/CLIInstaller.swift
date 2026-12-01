import Foundation

extension Notification.Name {
    static let openclawCLIInstalled = Notification.Name("openclaw.cli.installed")
}

enum CLIInstallBuild {
    static var isDebug: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }

    static func isStable(appVersion: String?, isDebug: Bool) -> Bool {
        guard let appVersion, !isDebug else { return false }
        guard let separator = appVersion.firstIndex(of: "-") else { return true }
        let suffix = appVersion[appVersion.index(after: separator)...]
        return suffix.split(separator: ".").allSatisfy { Int($0) != nil }
    }
}

enum CLIInstallPolicy {
    struct ManagedUpdateSelection: Equatable, Sendable {
        let installPolicy: String?
        let gatewayUpdateChannel: String?
    }

    static func managedUpdateSelection() -> ManagedUpdateSelection {
        ManagedUpdateSelection(
            installPolicy: self.storedPolicy(),
            gatewayUpdateChannel: OpenClawConfigFile.gatewayUpdateChannel())
    }

    static func permitsManagedUpdate(_ captured: ManagedUpdateSelection) -> Bool {
        let current = self.managedUpdateSelection()
        return current == captured && CLIInstallPrompter.managedRepairGatesOpen(
            launchAgentUsesManagedCLI: true,
            gatewayUpdateChannel: current.gatewayUpdateChannel,
            installPolicy: current.installPolicy,
            launchAgentWriteDisabled: false)
    }

    static func storedPolicy(defaults: UserDefaults = AppDefaults.standard) -> String? {
        defaults.string(forKey: cliInstallPolicyKey)
    }

    static func requiredGatewayVersionString(
        appVersion: String?,
        isDebug: Bool,
        defaults: UserDefaults = AppDefaults.standard) -> String?
    {
        guard !CLIInstallBuild.isStable(appVersion: appVersion, isDebug: isDebug) else {
            return appVersion
        }
        return switch self.storedPolicy(defaults: defaults) {
        case "stable", "beta", "dev": nil
        case "exact", nil: appVersion
        default: appVersion
        }
    }
}

struct ManagedCLIUpdateSummary: Decodable, Equatable {
    enum CoreUpdate: String, Decodable {
        case completed
        case pending
    }

    struct Version: Decodable, Equatable {
        let version: String?
    }

    struct Step: Decodable, Equatable {
        let name: String
        let exitCode: Int?
        let stderrTail: String?
    }

    let status: String
    let coreUpdate: CoreUpdate?
    let reason: String?
    let before: Version?
    let after: Version?
    let steps: [Step]?
}

enum ManagedCLIUpdateOutcome: Equatable {
    case success(fromVersion: String?, toVersion: String)
    case failure(message: String, details: String?)
}

@MainActor
enum CLIInstaller {
    static let managedUpdateTimeout: TimeInterval = 7200

    enum Channel: String, CaseIterable, Equatable {
        case stable
        case beta
        case dev

        var label: String {
            switch self {
            case .stable: "Stable"
            case .beta: "Beta"
            case .dev: "Dev (Git main)"
            }
        }
    }

    enum InstallTarget: Equatable {
        case exact(String)
        case channel(Channel)

        var selector: String {
            switch self {
            case let .exact(version): version
            case .channel(.stable): "latest"
            case .channel(.beta): "beta"
            case .channel(.dev): "main"
            }
        }

        var requiresExactVersion: Bool {
            if case .exact = self { return true }
            return false
        }
    }

    enum LocalGatewayActivation: Equatable {
        case ready
        case deferred
        /// Binds the concrete failure to this activation attempt: GatewayProcessManager's
        /// lastFailureReason is mutable shared state that a later attempt can overwrite before
        /// a caller gets around to rereading it, misattributing a stale or newer reason.
        case failed(reason: String?)
    }

    enum Status: Equatable {
        case ready(location: String, version: String)
        case missing(location: String)
        case unusable(location: String)
        case incompatible(location: String, found: String, required: String)

        var isReady: Bool {
            if case .ready = self { return true }
            return false
        }

        var location: String {
            switch self {
            case let .ready(location, _),
                 let .missing(location),
                 let .unusable(location),
                 let .incompatible(location, _, _):
                location
            }
        }

        var message: String {
            switch self {
            case let .ready(_, version):
                "OpenClaw Gateway \(version) is ready."
            case .missing:
                "OpenClaw Gateway is not installed yet."
            case .unusable:
                "The OpenClaw Gateway could not be verified. Setup will repair it."
            case let .incompatible(_, found, required):
                "Gateway \(found) does not match app \(required). Setup will update it."
            }
        }
    }

    static func installedLocation(
        searchPaths: [String] = CommandResolver.preferredPaths(),
        fileManager: FileManager = .default) -> String?
    {
        self.installedLocations(searchPaths: searchPaths, fileManager: fileManager).first
    }

    static func installedLocations(
        searchPaths: [String],
        fileManager: FileManager) -> [String]
    {
        searchPaths.compactMap { basePath in
            let candidate = URL(fileURLWithPath: basePath).appendingPathComponent("openclaw").path
            var isDirectory: ObjCBool = false
            guard fileManager.fileExists(atPath: candidate, isDirectory: &isDirectory),
                  !isDirectory.boolValue,
                  fileManager.isExecutableFile(atPath: candidate)
            else { return nil }
            return candidate
        }
    }

    static func managedExecutableLocation(
        homeDirectory: URL = FileManager().homeDirectoryForCurrentUser,
        profile: AppProfile = .current) -> String
    {
        URL(fileURLWithPath: self.installPrefix(homeDirectory: homeDirectory, profile: profile))
            .appendingPathComponent("bin/openclaw")
            .path
    }

    static func status() async -> Status {
        if BundledRuntime.isBundledApp { return self.bundledStatus() }
        let preferredPaths = await CommandResolver.preferredPathsAsync()
        let locations = self.installedLocations(
            searchPaths: preferredPaths,
            fileManager: .default)
        guard !locations.isEmpty else {
            return .missing(location: self.managedExecutableLocation())
        }

        var fallbackStatus: Status?
        for location in locations {
            let status = await self.status(
                location: location,
                expectedVersion: GatewayEnvironment.expectedGatewayVersionString(),
                preferredPaths: preferredPaths)
            if status.isReady {
                self.rememberValidated(status, defaults: AppDefaults.standard)
                return status
            }
            fallbackStatus = fallbackStatus ?? status
        }
        return fallbackStatus ?? .missing(location: self.managedExecutableLocation())
    }

    static func managedStatus(
        expectedVersion: String? = GatewayEnvironment.expectedGatewayVersionString(),
        installedCLI: GatewayLaunchAgentManager.InstalledServiceCLI? = nil,
        serviceProfile: AppProfile = .current,
        usesBundledRuntime: Bool = true) async -> Status
    {
        let location = self.managedExecutableLocation()
        if let installedCLI {
            let environment = GatewayLaunchAgentManager.daemonEnvironment(
                installedCLI: installedCLI,
                profile: serviceProfile)
            return await self.probeStatus(
                location: location,
                prefix: installedCLI.prefix,
                environment: environment,
                expectedVersion: expectedVersion,
                timeout: 15)
        }
        if usesBundledRuntime, BundledRuntime.isBundledApp { return self.bundledStatus() }
        guard FileManager.default.isExecutableFile(atPath: location) else {
            if !FileManager.default.fileExists(atPath: location),
               let authority = try? self.captureCanonicalUpdateAuthority(executable: location),
               authority.file == nil
            {
                return await self.managedStatus(
                    expectedVersion: expectedVersion, installedCLI: authority.cli, usesBundledRuntime: false)
            }
            return .missing(location: location)
        }

        let preferredPaths = await CommandResolver.preferredPathsAsync()
        let status = await self.status(
            location: location,
            expectedVersion: expectedVersion,
            preferredPaths: preferredPaths)
        if status.isReady {
            self.rememberValidated(status, defaults: AppDefaults.standard)
        }
        return status
    }

    static func status(location: String) async -> Status {
        let preferredPaths = await CommandResolver.preferredPathsAsync()
        return await self.status(
            location: location,
            expectedVersion: GatewayEnvironment.expectedGatewayVersionString(),
            preferredPaths: preferredPaths)
    }

    private static func bundledStatus() -> Status {
        let location = self.managedExecutableLocation()
        do {
            guard let runtime = try BundledRuntime.seeded() else { return .missing(location: location) }
            _ = try BundledRuntime.resolve(root: runtime.root, bundle: .main)
            let version = GatewayEnvironment.appVersionString() ?? "unknown"
            return .ready(location: runtime.packageRoot.appendingPathComponent("openclaw.mjs").path, version: version)
        } catch {
            return .unusable(location: location)
        }
    }

    static func status(
        location: String,
        node: String? = nil,
        expectedVersion: String?,
        preferredPaths: [String],
        versionTimeout: TimeInterval = 5) async -> Status
    {
        let environment = self.probeEnvironment(
            location: node ?? location,
            preferredPaths: preferredPaths)
        return await self.probeStatus(
            location: location,
            prefix: node.map { [$0, location] } ?? [location],
            environment: environment,
            expectedVersion: expectedVersion,
            timeout: CommandResolver.versionProbeTimeout,
            versionTimeout: versionTimeout)
    }

    static func installedServiceVersion(
        _ cli: GatewayLaunchAgentManager.InstalledServiceCLI, profile: AppProfile = .current) async -> String?
    {
        await self.installedVersion(
            prefix: cli.prefix,
            environment: GatewayLaunchAgentManager.daemonEnvironment(installedCLI: cli, profile: profile),
            timeout: 15)
    }

    static func installedVersion(
        prefix: [String], environment: [String: String], timeout: TimeInterval) async -> String?
    {
        let response = await ShellExecutor.runDetailed(
            command: prefix + ["--version"], cwd: nil, env: environment, timeout: timeout)
        guard response.success, let version = GatewayEnvironment.normalizeGatewayVersionOutput(response.stdout),
              Semver.parse(version) != nil else { return nil }
        return version
    }

    static func probeStatus(
        location: String,
        prefix: [String],
        environment: [String: String],
        expectedVersion: String?,
        timeout: TimeInterval,
        versionTimeout: TimeInterval? = nil,
        exactPackage: Bool = false) async -> Status
    {
        let version = await self.installedVersion(
            prefix: prefix, environment: environment, timeout: versionTimeout ?? timeout)
        if exactPackage, let expectedVersion, let version, version != expectedVersion {
            return .incompatible(location: location, found: version, required: expectedVersion)
        }
        let versionStatus = self.classifyVersion(
            location: location, output: version, expectedVersion: expectedVersion)
        guard versionStatus.isReady else { return versionStatus }

        // A diagnostic --version can succeed even when the selected CLI cannot run the Gateway.
        struct Projection: Decodable {
            struct CLI: Decodable {
                struct Runtime: Decodable {
                    let kind: String?
                    let execPath: String?
                    let supported: Bool
                    let sqliteVersion: String?
                }

                let version: String
                let runtime: Runtime
            }

            let cli: CLI
        }
        let response = await ShellExecutor.runDetailed(
            command: prefix + ["gateway", "status", "--runtime-intent-only", "--json"],
            cwd: nil,
            env: environment,
            timeout: timeout)
        guard response.success,
              let cli = try? JSONDecoder().decode(Projection.self, from: Data(response.stdout.utf8)).cli,
              cli.version == version, cli.runtime.supported
        else { return .unusable(location: location) }
        if let sqliteVersion = cli.runtime.sqliteVersion {
            return sqliteVersion.isEmpty ? .unusable(location: location) : versionStatus
        }

        // A published CLI can report supported on an unsafe SQLite. Only a concrete Node command
        // lets the app check its own policy under the selected interpreter, flags, and environment.
        guard prefix.count >= 2, cli.runtime.kind == "node", let executable = cli.runtime.execPath,
              URL(fileURLWithPath: executable).resolvingSymlinksInPath().path ==
              URL(fileURLWithPath: prefix[0]).resolvingSymlinksInPath().path,
              let runtime = try? BundledRuntime.resolve(bundle: .main)
        else { return .unusable(location: location) }
        let policy = runtime.packageRoot.appendingPathComponent("node-sqlite.mjs")
        let probe = """
        const { detectCurrentSqliteCapabilities, nodeRuntimeFailure } = await import(process.argv[1]);
        const failure = nodeRuntimeFailure(process.versions.node, await detectCurrentSqliteCapabilities());
        if (failure === null) process.stdout.write("supported");
        else { console.error(failure); process.exitCode = 1; }
        """
        let checked = await ShellExecutor.runDetailed(
            command: prefix.dropLast() + ["--input-type=module", "--eval", probe, policy.absoluteString],
            cwd: nil,
            env: environment,
            timeout: timeout)
        return checked.success && checked.stdout == "supported" ? versionStatus : .unusable(location: location)
    }

    static func classifyVersion(
        location: String,
        output: String?,
        expectedVersion: String?) -> Status
    {
        let normalized = GatewayEnvironment.normalizeGatewayVersionOutput(output)
        guard let normalized, Semver.parse(normalized) != nil else {
            return .unusable(location: location)
        }
        guard Semver.satisfiesExpectedGatewayVersion(installed: normalized, expected: expectedVersion) else {
            return .incompatible(
                location: location,
                found: normalized,
                required: expectedVersion ?? "unknown")
        }
        return .ready(location: location, version: normalized)
    }

    static func probeEnvironment(
        location: String,
        processEnvironment: [String: String] = ProcessInfo.processInfo.environment,
        preferredPaths: [String] = CommandResolver.preferredPaths(),
        managedExecutable: String? = nil,
        managedRuntimeDirectory: String? = nil) -> [String: String]
    {
        var environment = processEnvironment
        let executableDirectory = URL(fileURLWithPath: location).deletingLastPathComponent().path
        let effectiveManagedExecutable = managedExecutable ?? self.managedExecutableLocation()
        let effectiveManagedRuntimeDirectory = managedRuntimeDirectory ?? URL(fileURLWithPath: self.installPrefix())
            .appendingPathComponent("tools/node/bin")
            .path
        let initialPaths = location == effectiveManagedExecutable
            ? [executableDirectory, effectiveManagedRuntimeDirectory]
            : [executableDirectory]
        var seen = Set<String>()
        let paths = (initialPaths + preferredPaths).filter { seen.insert($0).inserted }
        environment["PATH"] = paths.joined(separator: ":")
        return environment
    }

    static func rememberValidated(_ status: Status, defaults: UserDefaults) {
        guard case let .ready(location, version) = status else { return }
        if defaults.string(forKey: cliValidatedExecutableKey) != location {
            defaults.set(location, forKey: cliValidatedExecutableKey)
        }
        if defaults.string(forKey: cliValidatedVersionKey) != version {
            defaults.set(version, forKey: cliValidatedVersionKey)
        }
    }

    @discardableResult
    static func install(
        target: InstallTarget,
        statusHandler: @escaping @MainActor @Sendable (String) async -> Void) async -> Bool
    {
        if BundledRuntime.isBundledApp {
            await statusHandler("Preparing OpenClaw…")
            do {
                _ = try await self.prepareBundledGateway(statusHandler: statusHandler)
                NotificationCenter.default.post(name: .openclawCLIInstalled, object: nil)
                await statusHandler("OpenClaw is ready.")
                return true
            } catch {
                await statusHandler("Preparation failed: \(error.localizedDescription)")
                return false
            }
        }
        let prefix = Self.installPrefix()
        await statusHandler("Installing OpenClaw CLI (\(target.selector))…")
        guard let installerURL = Bundle.main.url(forResource: "install-cli", withExtension: "sh") else {
            await statusHandler("Install failed: installer resource is missing. Reinstall OpenClaw.")
            return false
        }
        let appVersion = GatewayEnvironment.appVersionString()
        let cmd = self.installScriptCommand(
            target: target,
            prefix: prefix,
            scriptPath: installerURL.path,
            compatibleWith: target.requiresExactVersion ? nil : appVersion)
        let response = await ShellExecutor.runStreamingDetailed(
            command: cmd,
            cwd: nil,
            env: nil,
            timeout: self.installWatchdogTimeout(for: target))
        { line in
            guard let status = self.installStatus(forEventLine: line) else { return }
            await statusHandler(status)
        }

        if response.success {
            let expectedVersion = target.requiresExactVersion ? GatewayEnvironment.appVersionString() : nil
            let managedStatus = await self.managedStatus(expectedVersion: expectedVersion)
            guard case let .ready(_, verifiedVersion) = managedStatus else {
                await statusHandler("Install failed: \(managedStatus.message)")
                return false
            }
            if case let .channel(channel) = target,
               let appVersion,
               !self.channelInstallIsCompatible(
                   installedVersion: verifiedVersion,
                   appVersion: appVersion)
            {
                await statusHandler(
                    "Install failed: \(channel.label) resolved to Gateway \(verifiedVersion), " +
                        "which is older than this app (\(appVersion)). Choose a newer CLI channel " +
                        "or retry after the channel is updated.")
                return false
            }
            do {
                try self.installBundledMacCLI(prefix: prefix)
            } catch {
                await statusHandler("Install failed: \(error.localizedDescription)")
                return false
            }
            let parsed = self.parseInstallEvents(response.stdout)
            let installedVersion = parsed.last { $0.event == "done" }?.version
            let summary = installedVersion.map { "Installed openclaw \($0)." } ?? "Installed openclaw."
            self.rememberInstallPolicy(target)
            await statusHandler(summary)
            NotificationCenter.default.post(name: .openclawCLIInstalled, object: nil)
            return true
        }

        if let error = self.installErrorMessage(from: response.stdout) {
            await statusHandler("Install failed: \(error)")
            return false
        }

        let detail = response.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = response.errorMessage ?? "install failed"
        await statusHandler("Install failed: \(detail.isEmpty ? fallback : detail)")
        return false
    }

    private static func installBundledMacCLI(prefix: String) throws {
        let fileManager = FileManager.default
        let source = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/openclaw-mac")
        guard fileManager.isExecutableFile(atPath: source.path) else {
            throw CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: source.path])
        }
        let destination = URL(fileURLWithPath: prefix).appendingPathComponent("bin/openclaw-mac")
        if let existing = try? fileManager.destinationOfSymbolicLink(atPath: destination.path) {
            if existing == source.path { return }
            try fileManager.removeItem(at: destination)
        }
        // Creation fails on an existing non-link so installation preserves operator-owned files.
        try fileManager.createSymbolicLink(at: destination, withDestinationURL: source)
    }

    static func channelInstallIsCompatible(
        installedVersion: String,
        appVersion: String) -> Bool
    {
        guard let installed = Semver.parse(installedVersion),
              let app = Semver.parse(appVersion)
        else {
            return false
        }
        if installed != app { return installed > app }

        // The CLI's future-config guard permits all same-base stable/correction families.
        // For prerelease app builds, only an older prerelease would block the service write.
        guard let appPrerelease = self.prereleaseTail(appVersion),
              !self.isCorrectionPrerelease(appPrerelease)
        else {
            return true
        }
        guard let installedPrerelease = self.prereleaseTail(installedVersion),
              !self.isCorrectionPrerelease(installedPrerelease)
        else {
            return true
        }
        return installedPrerelease.compare(appPrerelease, options: .numeric) != .orderedAscending
    }

    private static func prereleaseTail(_ version: String) -> String? {
        let withoutBuild = version
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false)[0]
        guard let separator = withoutBuild.firstIndex(of: "-") else { return nil }
        let tail = String(withoutBuild[withoutBuild.index(after: separator)...])
        return tail.isEmpty ? nil : tail
    }

    private static func isCorrectionPrerelease(_ prerelease: String) -> Bool {
        !prerelease.isEmpty && prerelease.allSatisfy(\.isNumber)
    }

    static func installWatchdogTimeout(for target: InstallTarget) -> TimeInterval {
        // Dev installs clone/fetch source, install dependencies, and build the UI
        // plus CLI. Keep that workflow bounded without killing healthy cold builds.
        target == .channel(.dev) ? 7200 : 900
    }

    static func installPrefix(
        homeDirectory: URL = FileManager().homeDirectoryForCurrentUser,
        profile: AppProfile = .current) -> String
    {
        // Managed install identity follows only the profile; a state override must not split
        // the install used by its LaunchAgent.
        profile.stateDirectoryURL(homeDirectory: homeDirectory).path
    }

    static func installScriptCommand(
        target: InstallTarget,
        prefix: String,
        scriptPath: String,
        compatibleWith appVersion: String? = nil) -> [String]
    {
        var command = [
            "/bin/bash",
            scriptPath,
            "--json",
            "--no-onboard",
            "--prefix",
            prefix,
            "--version",
            target.selector,
        ]
        if let appVersion, !target.requiresExactVersion {
            command.append(contentsOf: ["--compatible-with", appVersion])
        }
        if target == .channel(.dev) {
            command.append(contentsOf: [
                "--install-method",
                "git",
                "--git-dir",
                self.devCheckoutLocation(prefix: prefix),
            ])
        }
        return command
    }

    static func managedUpdateCommand(
        executable: String,
        targetVersion: String,
        restartGateway: Bool = true,
        repair: Bool = false,
        profile: AppProfile = .current) -> [String]
    {
        let arguments = repair
            ? ["update", "repair", "--json", "--timeout", "900", "--yes"]
            : ["update", "--tag", targetVersion, "--json", "--timeout", "900"]
        var command = profile.localCLICommand(prefix: [executable], arguments: arguments)
        if !restartGateway {
            command.append("--no-restart")
        }
        return command
    }

    static func updateManaged(
        targetVersion: String,
        restartGateway: Bool = true,
        repair: Bool = false,
        installedCLI: GatewayLaunchAgentManager.InstalledServiceCLI? = nil,
        canonicalRecovery: CanonicalUpdateAuthority? = nil,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)? = nil,
        onDispatch: (@MainActor @Sendable () throws -> Void)? = nil,
        statusHandler: @escaping @MainActor @Sendable (String) async -> Void) async
        -> ManagedCLIUpdateOutcome
    {
        let executable = self.managedExecutableLocation()
        // A CLI update may have advanced the runtime after the app selected its receipt.
        // Reconcile at the update owner; an unreadable version keeps the existing repair path.
        func newerInstalledVersion() async -> String? {
            let version: String? = if let installedCLI {
                await self.installedServiceVersion(installedCLI)
            } else if case let .ready(_, installed) = await self.managedStatus(
                expectedVersion: nil, usesBundledRuntime: false)
            {
                installed
            } else {
                nil
            }
            guard let version, CLIInstallPrompter.isManagedUpgrade(found: targetVersion, required: version) else {
                return nil
            }
            return version
        }
        if !repair, let installedVersion = await newerInstalledVersion() {
            do { try await checkCurrent?() } catch {
                return .failure(
                    message: String(localized: "Gateway update failed."),
                    details: error.localizedDescription)
            }
            await statusHandler(String(
                format: String(localized: "OpenClaw Gateway %@ is installed."), installedVersion))
            return .success(fromVersion: installedVersion, toVersion: installedVersion)
        }
        await statusHandler(repair
            ? String(localized: "Repairing the OpenClaw Gateway update…")
            : String(format: String(localized: "Updating the OpenClaw Gateway to %@…"), targetVersion))
        var command = self.managedUpdateCommand(
            executable: executable,
            targetVersion: targetVersion,
            restartGateway: restartGateway,
            repair: repair)
        if let installedCLI { command = installedCLI.prefix + command.dropFirst() }
        let environment = canonicalRecovery?.environment ?? installedCLI.map {
            GatewayLaunchAgentManager.daemonEnvironment(installedCLI: $0)
        } ?? self.probeEnvironment(location: executable)
        let canonicalAuthority: CanonicalUpdateAuthority?
        do {
            canonicalAuthority = try canonicalRecovery ?? (installedCLI == nil
                ? self.captureCanonicalUpdateAuthority(executable: executable) : nil)
        } catch {
            return .failure(message: String(localized: "Gateway update failed."), details: error.localizedDescription)
        }
        if let canonicalAuthority, canonicalAuthority.file == nil {
            command = canonicalAuthority.cli.prefix + command.dropFirst()
        }
        let beforeSpawn: @Sendable () -> String? = {
            if let installedCLI { return GatewayLaunchAgentManager.serviceUpdateAuthorityError(for: installedCLI) }
            return canonicalAuthority?.currentError()
        }
        do {
            try await checkCurrent?()
            if let error = beforeSpawn() { throw GatewayHostingError(message: error) }
            try onDispatch?()
        } catch {
            let message = String(localized: "Gateway update failed.")
            await statusHandler(message)
            return .failure(message: message, details: error.localizedDescription)
        }
        let response = await ShellExecutor.runDetailed(
            command: command,
            cwd: nil,
            env: environment,
            // The CLI timeout is per step. Keep the aggregate watchdog above
            // the full package, plugin, doctor, and restart sequence.
            timeout: self.managedUpdateTimeout,
            beforeSpawn: beforeSpawn)
        let summary = self.parseManagedUpdateSummary(response.stdout)

        let reportedStatus = summary?.status
        let acceptableStatus = repair
            ? reportedStatus == "ok" || reportedStatus == "warning"
            : reportedStatus != "error" && reportedStatus != "warning"
        guard response.success, acceptableStatus, !repair || summary?.coreUpdate == .completed else {
            let reason = summary?.reason?.trimmingCharacters(in: .whitespacesAndNewlines)
            // Another updater can win between the version probe and CLI dispatch.
            // The CLI's downgrade refusal preserves that newer installation; verify it
            // rather than retrying the obsolete receipt or granting downgrade consent.
            if !repair, reason == "downgrade-confirmation-required",
               let installedVersion = await newerInstalledVersion()
            {
                do { try await checkCurrent?() } catch {
                    return .failure(
                        message: String(localized: "Gateway update failed."), details: error.localizedDescription)
                }
                await statusHandler(String(
                    format: String(localized: "OpenClaw Gateway %@ is installed."), installedVersion))
                return .success(fromVersion: summary?.before?.version, toVersion: installedVersion)
            }
            let failedStep = summary?.steps?.last(where: { ($0.exitCode ?? 0) != 0 })
            let message = if reportedStatus == "warning" {
                String(localized: "Gateway update needs attention.")
            } else {
                String(localized: "Gateway update failed.")
            }
            let details = [
                failedStep.map { "\($0.name): \($0.stderrTail?.nonEmpty ?? "exit \($0.exitCode ?? -1)")" },
                reason,
                response.stderr,
                response.errorMessage,
                response.stdout,
            ].compactMap { $0?.nonEmpty }.first
            await statusHandler(message)
            return .failure(message: message, details: details.map { String($0.suffix(4000)) })
        }

        let managedStatus = if let canonicalRecovery {
            await canonicalRecovery.packageStatus(targetVersion: targetVersion)
        } else {
            await self.managedStatus(expectedVersion: nil, installedCLI: installedCLI, usesBundledRuntime: false)
        }
        guard case let .ready(_, installedVersion) = managedStatus,
              canonicalRecovery != nil ? installedVersion == targetVersion :
              self.satisfiesUpdateTarget(installedVersion: installedVersion, targetVersion: targetVersion)
        else {
            let message = String(localized: "Gateway update finished, but verification failed.")
            await statusHandler(message)
            return .failure(message: message, details: managedStatus.message)
        }

        self.rememberInstallPolicy(.exact(targetVersion))
        NotificationCenter.default.post(name: .openclawCLIInstalled, object: nil)
        await statusHandler(String(
            format: String(localized: "OpenClaw Gateway %@ is installed."), installedVersion))
        return .success(
            fromVersion: summary?.before?.version,
            toVersion: installedVersion)
    }

    static func satisfiesUpdateTarget(installedVersion: String, targetVersion: String) -> Bool {
        Semver.satisfiesExpectedGatewayVersion(installed: installedVersion, expected: targetVersion) ||
            CLIInstallPrompter.isManagedUpgrade(found: targetVersion, required: installedVersion)
    }

    static func automaticInstallTarget(appVersion: String?, isDebug: Bool) -> InstallTarget? {
        guard let appVersion else { return .channel(.stable) }
        guard CLIInstallBuild.isStable(appVersion: appVersion, isDebug: isDebug) else { return nil }
        return .exact(appVersion)
    }

    static func suggestedChannel(appVersion: String?, isDebug: Bool) -> Channel {
        if isDebug { return .dev }
        if appVersion?.localizedCaseInsensitiveContains("beta") == true { return .beta }
        return .dev
    }

    private static func rememberInstallPolicy(_ target: InstallTarget) {
        let policy = switch target {
        case .exact: "exact"
        case let .channel(channel): channel.rawValue
        }
        AppDefaults.standard.set(policy, forKey: cliInstallPolicyKey)
    }

    private static func devCheckoutLocation(prefix: String) -> String {
        URL(fileURLWithPath: prefix)
            .appendingPathComponent("dev/openclaw")
            .path
    }

    static func activateLocalGateway(
        mode: @autoclosure () -> AppState.ConnectionMode = AppStateStore.shared.connectionMode,
        paused: @autoclosure () -> Bool = AppStateStore.shared.isPaused,
        start: @MainActor () -> Void = { GatewayProcessManager.shared.setActive(true) },
        waitUntilReady: @MainActor () async -> Bool = {
            await GatewayProcessManager.shared.waitForGatewayReady(
                timeout: GatewayLaunchAgentManager.startupMigrationTolerance)
        },
        failureReason: @MainActor () -> String? = { GatewayProcessManager.shared.lastFailureReason }) async
        -> LocalGatewayActivation
    {
        guard mode() == .local, !paused() else { return .deferred }
        start()
        let ready = await waitUntilReady()
        guard mode() == .local, !paused() else { return .deferred }
        return ready ? .ready : .failed(reason: failureReason())
    }

    private static func parseInstallEvents(_ output: String) -> [InstallEvent] {
        let decoder = JSONDecoder()
        return output.split(whereSeparator: \.isNewline).compactMap {
            try? decoder.decode(InstallEvent.self, from: Data($0.utf8))
        }
    }

    nonisolated static func installStatus(forEventLine line: String) -> String? {
        guard let event = try? JSONDecoder().decode(InstallEvent.self, from: Data(line.utf8)),
              event.event == "step",
              let name = event.name,
              let status = event.status
        else {
            return nil
        }

        return switch (name, status) {
        case ("disk-space", "start"): "Checking available disk space…"
        case ("node", "start"): "Installing Node.js runtime…"
        case ("git-tools", "start"): "Preparing Git and pnpm…"
        case ("git-clone", "start"): "Downloading OpenClaw source…"
        case ("git-update", "start"): "Updating OpenClaw source…"
        case ("dependencies", "start"): "Installing dependencies…"
        case ("control-ui", "start"): "Building interface…"
        case ("cli-build", "start"): "Building OpenClaw CLI…"
        case ("openclaw", "retry"): "Retrying OpenClaw CLI install…"
        case ("disk-space", "warn"): "Couldn’t verify free disk space; continuing…"
        case ("git-update", "warn"): "Using the existing modified OpenClaw source…"
        case ("control-ui", "warn"): "Interface build did not finish; continuing…"
        default: nil
        }
    }

    static func installErrorMessage(from output: String) -> String? {
        self.parseInstallEvents(output).last(where: { $0.event == "error" })?.message
    }

    static func parseManagedUpdateSummary(_ output: String) -> ManagedCLIUpdateSummary? {
        let trimmed = output.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let decoder = JSONDecoder()
        if let result = try? decoder.decode(ManagedCLIUpdateSummary.self, from: Data(trimmed.utf8)) {
            return result
        }
        for line in trimmed.split(whereSeparator: \.isNewline).reversed() {
            guard let result = try? decoder.decode(ManagedCLIUpdateSummary.self, from: Data(line.utf8))
            else { continue }
            return result
        }
        return nil
    }
}

private struct InstallEvent: Decodable {
    let event: String
    let name: String?
    let status: String?
    let version: String?
    let message: String?
}
