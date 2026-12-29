import Foundation
import Synchronization

enum GatewayLaunchAgentManager {
    struct LoadedGatewayState: Equatable, Sendable {
        let runningPID: Int32?
        let reusablePID: Int32?
        let lastError: String?
    }

    struct InstalledServiceCLI: Sendable, Equatable {
        let prefix: [String]
        let sqliteLibrary: String?
        var environment: [String: String] = [:]
        var usesGeneratedEnvironment = false
        var hadRuntimePin = false
        var isInferredLegacyInstall = false
        var sourcePrefix: [String]?
        var serviceAuthority: ServiceAuthority?
        /// The resident launcher selects the release; its SQLite library stays fixed across releases.
        var selectsRelease = false

        @MainActor var usesAppManagedCLI: Bool {
            CLIInstallPrompter.launchAgentUsesManagedCLI(programArguments: self.prefix + ["gateway"])
        }

        func usesBundledPackage(stateDirectory: URL) -> Bool {
            guard let entry = self.prefix.last else { return false }
            if GatewayLaunchAgentManager.bundledRuntimeReplacementError(
                appManaged: true, installedRuntimePath: entry, stateDirectory: stateDirectory) == nil
            { return true }

            guard self.selectsRelease, let executable = self.prefix.first,
                  URL(fileURLWithPath: executable).lastPathComponent == "bun",
                  GatewayLaunchAgentManager.bundledRuntimeReplacementError(
                      appManaged: true, installedRuntimePath: executable, stateDirectory: stateDirectory) == nil
            else { return false }
            guard let package = GatewayLaunchAgentManager.selectedReleasePackage(stateDirectory: stateDirectory),
                  entry == package.appendingPathComponent("openclaw.mjs").path
            else { return false }

            struct InstallOwner: Decodable {
                let schemaVersion: Int
                let owner: String
                let displayName: String
                let updateHint: String
            }
            let marker = package.appendingPathComponent("openclaw-install-owner.json")
            guard (try? marker.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true,
                  let file = try? FileHandle(forReadingFrom: marker) else { return false }
            defer { try? file.close() }
            guard let data = try? file.read(upToCount: 16385), data.count <= 16384,
                  let owner = try? JSONDecoder().decode(InstallOwner.self, from: data) else { return false }
            return owner.schemaVersion == 1 && owner.owner == "macos-app" &&
                owner.displayName.nonEmpty != nil && owner.updateHint.nonEmpty != nil
        }

        /// Flags remain exact invocation custody; bundle identity uses its concrete packaged files.
        func matchesBundledRuntime(_ runtime: BundledRuntime) -> Bool {
            let concrete = GatewayLaunchAgentManager.concreteServicePrefix(self.prefix)
            // Services installed before the stable service path still name the per-build Bun.
            guard concrete.first == runtime.bun.resolvingSymlinksInPath().path ||
                (concrete.first == runtime.serviceBun.resolvingSymlinksInPath().path &&
                    FileManager.default.contentsEqual(atPath: runtime.serviceBun.path, andPath: runtime.bun.path)),
                let entry = GatewayLaunchAgentManager.serviceCLIEntrypoint(concrete)
            else { return false }
            // The launcher serves a clone of a seeded package at releases/<build ID>/openclaw.
            if self.selectsRelease {
                return entry.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent ==
                    runtime.root.lastPathComponent
            }
            guard let sqliteLibrary, URL(fileURLWithPath: sqliteLibrary).resolvingSymlinksInPath() ==
                runtime.sqliteLibrary.resolvingSymlinksInPath()
            else { return false }
            return GatewayLaunchAgentManager.serviceCLIEntrypoints.contains {
                runtime.packageRoot.appendingPathComponent($0).resolvingSymlinksInPath() == entry
            }
        }
    }

    private static let serviceCLIEntrypoints = [
        "openclaw.mjs", "dist/index.js", "dist/index.mjs", "dist/entry.js", "dist/entry.mjs",
    ]

    private static let logger = Logger(subsystem: "ai.openclaw", category: "gateway.launchd")
    private static let disableLaunchAgentMarker = "disable-launchagent"
    /// A first-run daemon command may wait behind state integrity checks and the shared startup-
    /// migration lease. Keep the app from killing healthy migration work before it can finish.
    static let startupMigrationTolerance: TimeInterval = 120
    /// A launchd PID started at login has no install evidence, and a cold start after reboot can
    /// outlast the first-run budget (a real reboot measured about 139s on Apple silicon).
    static let reusedLaunchdColdStartTolerance: TimeInterval = 300

    private static var disableLaunchAgentMarkerURL: URL {
        #if DEBUG
        if let testingDisableLaunchAgentMarkerURL = self.testingState.withLock({ $0.disableLaunchAgentMarkerURL }) {
            return testingDisableLaunchAgentMarkerURL
        }
        #endif
        return self.disableLaunchAgentMarkerURL(in: OpenClawPaths.stateDirURL)
    }

    static func disableLaunchAgentMarkerURL(in stateDirectoryURL: URL) -> URL {
        stateDirectoryURL.appendingPathComponent(self.disableLaunchAgentMarker)
    }

    private static var plistURL: URL {
        self.plistURL(
            homeDirectory: LaunchAgentPlist.homeDirectoryURL,
            profile: .current)
    }

    static func plistURL(homeDirectory: URL, profile: AppProfile) -> URL {
        homeDirectory.appendingPathComponent(
            "Library/LaunchAgents/\(profile.gatewayLaunchAgentLabel).plist")
    }

    static func conflictingProfileClaimOwner(
        port: Int,
        excludingLabel: String,
        homeDirectory: URL) -> String?
    {
        let directory = homeDirectory.appendingPathComponent("Library/LaunchAgents", isDirectory: true)
        guard FileManager.default.fileExists(atPath: directory.path) else { return nil }
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil)
        else {
            return "installed profile Gateway claims cannot be inspected"
        }
        for url in entries {
            guard url.pathExtension == "plist" else { continue }
            let label = url.deletingPathExtension().lastPathComponent
            guard label != excludingLabel,
                  let profile = self.profile(forLaunchAgentLabel: label)
            else { continue }
            let owner = profile.name ?? "default"
            let artifacts = self.generatedEnvironmentArtifacts(
                directory: profile.stateDirectoryURL(homeDirectory: homeDirectory)
                    .appendingPathComponent("service-env", isDirectory: true),
                profile: profile)
            guard let snapshot = LaunchAgentPlist.snapshot(
                url: url,
                generatedEnvironmentFileURL: artifacts.environment,
                generatedEnvironmentWrapperURL: artifacts.wrapper),
                self.isCanonicalGatewayClaim(snapshot)
            else { continue }
            guard let claimedPort = snapshot.port else {
                return "profile \"\(owner)\" has an unreadable Gateway reservation"
            }
            if claimedPort == port { return "profile \"\(owner)\" already reserves it" }
        }
        return nil
    }

    private static func profile(forLaunchAgentLabel label: String) -> AppProfile? {
        let base = AppProfile(environment: [:])
        if label == base.gatewayLaunchAgentLabel { return base }
        let prefix = "ai.openclaw."
        guard label.hasPrefix(prefix) else { return nil }
        let name = String(label.dropFirst(prefix.count))
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": name])
        return profile.name == name && profile.gatewayLaunchAgentLabel == label ? profile : nil
    }

    private static func isCanonicalGatewayClaim(_ snapshot: LaunchAgentPlistSnapshot) -> Bool {
        snapshot.environment["OPENCLAW_SERVICE_MARKER"] == "openclaw" &&
            snapshot.environment["OPENCLAW_SERVICE_KIND"] == "gateway" &&
            snapshot.programArguments.contains("gateway")
    }

    private static var generatedEnvironmentDirectoryURL: URL {
        OpenClawPaths.stateDirURL.appendingPathComponent("service-env", isDirectory: true)
    }

    static func isLaunchAgentWriteDisabled() -> Bool {
        FileManager().fileExists(atPath: self.disableLaunchAgentMarkerURL.path)
    }

    static func applyAttachOnlyRuntimeOverride() -> String? {
        self.setLaunchAgentWriteDisabled(true)
    }

    static func setLaunchAgentWriteDisabled(_ disabled: Bool) -> String? {
        let marker = self.disableLaunchAgentMarkerURL
        do {
            if disabled {
                try FileManager().createDirectory(
                    at: marker.deletingLastPathComponent(),
                    withIntermediateDirectories: true)
                if !FileManager().fileExists(atPath: marker.path) {
                    try Data().write(to: marker)
                }
            } else if FileManager().fileExists(atPath: marker.path) {
                try FileManager().removeItem(at: marker)
            }
        } catch {
            return error.localizedDescription
        }
        return nil
    }

    static func reusableLoadedGatewayPID(port: Int, allowUnconfigured: Bool = false) async -> Int32? {
        try? await self.loadedGatewayState(port: port, allowUnconfigured: allowUnconfigured)?.reusablePID
    }

    static func loadedGatewayState(port: Int, allowUnconfigured: Bool = false) async throws -> LoadedGatewayState? {
        guard let status = try await self.readDaemonStatus() else { return nil }
        let service = status.service
        let runningPID = self.runningGatewayPID(from: service)
        let runtime = service["runtime"] as? [String: Any]
        guard let loaded = service["loaded"] as? Bool,
              !loaded || runtime?["status"] as? String == "stopped" || runningPID != nil
        else {
            for state in [service["loadState"] as? [String: Any], runtime] {
                if let detail = state?["detail"] as? String,
                   !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                {
                    throw ServiceInspectionError(message: detail)
                }
            }
            return nil
        }
        let configAudit = service["configAudit"] as? [String: Any]
        let command = service["command"] as? [String: Any]
        let arguments = command?["programArguments"] as? [String] ?? []
        let reusablePID: Int32? = if self.configAuditAllowsReuse(configAudit),
                                     self.gatewayPort(from: service) == port,
                                     arguments.contains("--allow-unconfigured") == allowUnconfigured
        {
            runningPID
        } else {
            nil
        }
        return LoadedGatewayState(runningPID: runningPID, reusablePID: reusablePID, lastError: status.lastError)
    }

    private static func configAuditAllowsReuse(_ audit: [String: Any]?) -> Bool {
        if audit?["ok"] as? Bool == true {
            return true
        }
        guard let issues = audit?["issues"] as? [[String: Any]], !issues.isEmpty else { return false }
        // The installer may require an explicit Node bin directory. Its PATH hygiene advisory
        // must not make a healthy Gateway restart into the same advisory on every app launch.
        return issues.allSatisfy { $0["code"] as? String == "gateway-path-nonminimal" }
    }

    static func runningGatewayPID() async -> Int32? {
        guard let status = try? await self.readDaemonStatus() else { return nil }
        return self.runningGatewayPID(from: status.service)
    }

    static func set(
        enabled: Bool,
        port: Int,
        allowUnconfigured: Bool = false,
        whenMissingCLI: InstalledServiceCLI? = nil,
        expectedServiceAuthority: ServiceAuthority? = nil,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)? = nil) async -> GatewayHostingError?
    {
        if enabled, CommandResolver.connectionModeIsRemote(), !allowUnconfigured {
            self.logger.info("launchd change skipped (remote mode)")
            return nil
        }
        if self.isLaunchAgentWriteDisabled() {
            self.logger.info("launchd change skipped (disable marker set)")
            return nil
        }

        let custody: ServiceAuthority
        do { custody = try expectedServiceAuthority ?? self.gatewayServiceAuthority() } catch {
            return GatewayHostingError(error)
        }
        if enabled {
            let label = AppProfile.current.gatewayLaunchAgentLabel
            self.logger.info("launchd enable requested via CLI for \(label) port=\(port)")
            let existing = self.launchdConfigSnapshot()
            let existed = FileManager.default.fileExists(atPath: self.plistURL.path)
            var installedCLI: InstalledServiceCLI?
            do {
                installedCLI = try self.serviceCLIForEnable(
                    snapshot: existing, serviceExists: existed, whenMissingCLI: whenMissingCLI)
            } catch { return GatewayHostingError(error) }
            let runtime: BundledRuntime?
            do {
                runtime = BundledRuntime.isBundledApp && !existed && installedCLI == nil
                    ? try await BundledRuntime.seed() : nil
                if let runtime {
                    installedCLI = try InstalledServiceCLI(
                        prefix: runtime.cliCommand,
                        sqliteLibrary: runtime.sqliteLibrary.path,
                        environment: self
                            .retainedServiceEnvironment(stateDirectory: AppProfile.current.stateDirectoryURL()))
                }
            } catch {
                return GatewayHostingError(error)
            }
            guard !Task.isCancelled else { return GatewayHostingError(message: "Gateway service change was cancelled") }
            guard !self.isLaunchAgentWriteDisabled(),
                  !CommandResolver.connectionModeIsRemote() || allowUnconfigured
            else { return nil }
            if BundledRuntime.isBundledApp {
                guard FileManager.default.fileExists(atPath: self.plistURL.path) == existed,
                      self.launchdConfigSnapshot() == existing
                else { return GatewayHostingError(message: "Gateway service changed during setup; retry") }
            }
            do { try await checkCurrent?() } catch { return GatewayHostingError(error) }
            if let error = custody.currentError() { return GatewayHostingError(message: error) }
            var arguments = self.installArguments(
                port: port,
                allowUnconfigured: allowUnconfigured,
                runtime: runtime,
                launchAgentExists: existed)
            var resumedRuntime: BundledRuntime?
            if !existed, let preserved = whenMissingCLI {
                guard let executable = preserved.prefix.first, executable.hasPrefix("/"),
                      ["node", "bun"].contains(URL(fileURLWithPath: executable).lastPathComponent)
                else { return GatewayHostingError(message: "The retained Gateway runtime could not be inspected.") }
                arguments += ["--runtime", URL(fileURLWithPath: executable).lastPathComponent]
                // The historical app-tools Node install remains unpinned so it can migrate later.
                if preserved.hadRuntimePin ||
                    !self.isManagedNode(executable, stateDirectory: AppProfile.current.stateDirectoryURL())
                {
                    let runtimePath = preserved.sourcePrefix?.first ?? executable
                    arguments += ["--runtime-path", runtimePath]
                    // A resume onto the stable service Bun needs its build staged there first.
                    resumedRuntime = preserved.prefix.last.flatMap(BundledRuntime.init(serviceEntrypoint:))
                        .flatMap { $0.serviceBun.path == runtimePath ? $0 : nil }
                }
            }
            return await self.runDaemonCommandFailure(
                arguments,
                runtime: runtime,
                serviceRuntime: runtime ?? resumedRuntime,
                installedCLI: installedCLI,
                expectedServiceAuthority: custody,
                checkCurrent: checkCurrent)
        }

        do { try await checkCurrent?() } catch { return GatewayHostingError(error) }
        if let error = custody.currentError() { return GatewayHostingError(message: error) }
        guard !self.isLaunchAgentWriteDisabled()
        else { return GatewayHostingError(message: "Gateway service changes are disabled") }
        let label = custody.plist.deletingPathExtension().lastPathComponent
        self.logger.info("launchd disable requested via CLI for \(label)")
        return await self.runDaemonCommandFailure(
            ["uninstall"], expectedServiceAuthority: custody, checkCurrent: checkCurrent)
    }

    private static func serviceCLIForEnable(
        snapshot: LaunchAgentPlistSnapshot?,
        serviceExists: Bool,
        whenMissingCLI: InstalledServiceCLI?) throws -> InstalledServiceCLI?
    {
        guard BundledRuntime.isBundledApp, serviceExists else {
            // Pause removes the plist. Resume retains the existing Node version owner.
            return try serviceExists ? nil : whenMissingCLI.map { try self.resumedServiceCLI($0) }
        }
        let artifacts = self.generatedEnvironmentArtifacts(
            directory: self.generatedEnvironmentDirectoryURL, profile: .current)
        guard let snapshot, let cli = self.installedServiceCLI(
            snapshot: snapshot, environmentFile: artifacts.environment, environmentWrapper: artifacts.wrapper)
        else {
            throw GatewayHostingError(
                message: "Gateway service CLI could not be inspected; repair the existing service first")
        }
        if cli.usesGeneratedEnvironment {
            guard FileManager.default.isReadableFile(atPath: artifacts.environment.path),
                  FileManager.default.isReadableFile(atPath: artifacts.wrapper.path)
            else {
                throw GatewayHostingError(
                    message: "Gateway service environment could not be read; repair the existing service first")
            }
        }
        return cli
    }

    static func installArguments(
        port: Int,
        allowUnconfigured: Bool,
        runtime: BundledRuntime?,
        launchAgentExists: Bool,
        replaceRuntime: Bool = false) -> [String]
    {
        var arguments = ["install", "--force", "--port", "\(port)"]
        if allowUnconfigured { arguments.append("--allow-unconfigured") }
        // Existing services retain core's saved runtime intent unless the app update or migration owns replacement.
        if let runtime, !launchAgentExists || replaceRuntime {
            arguments += ["--runtime", "bun", "--runtime-path", runtime.serviceBun.path]
        }
        return arguments
    }

    static func bundledRuntimeReplacementError(
        appManaged: Bool,
        installedRuntimePath: String?,
        stateDirectory: URL) -> String?
    {
        guard appManaged else { return "Gateway service is not managed by OpenClaw.app" }
        guard let installedRuntimePath else { return "Gateway service runtime could not be inspected" }
        let directory = stateDirectory.appendingPathComponent("runtime", isDirectory: true)
        let pin = URL(fileURLWithPath: installedRuntimePath)
        // Preserve external executables, including unpinned ones. Match directory boundaries
        // before and after symlink resolution: an app-looking link to an operator runtime
        // does not confer ownership of that runtime.
        guard installedRuntimePath.hasPrefix("/"),
              pin.standardizedFileURL.path.hasPrefix(directory.standardizedFileURL.path + "/"),
              pin.resolvingSymlinksInPath().path.hasPrefix(directory.resolvingSymlinksInPath().path + "/")
        else { return "Gateway service uses an operator-pinned runtime; update it yourself" }
        return nil
    }

    static func retainedServiceEnvironment(
        stateDirectory: URL,
        profile: AppProfile = .current) throws -> [String: String]
    {
        let artifacts = self.generatedEnvironmentArtifacts(
            directory: stateDirectory.appendingPathComponent("service-env"), profile: profile)
        func exists(_ url: URL) throws -> Bool {
            do {
                _ = try FileManager.default.attributesOfItem(atPath: url.path)
                return true
            } catch let error as NSError where error.domain == NSCocoaErrorDomain &&
                (error.code == NSFileReadNoSuchFileError || error.code == NSFileNoSuchFileError)
            {
                return false
            }
        }
        guard try exists(artifacts.environment) || exists(artifacts.wrapper) else { return [:] }
        guard FileManager.default.isReadableFile(atPath: artifacts.environment.path),
              FileManager.default.isReadableFile(atPath: artifacts.wrapper.path)
        else {
            throw GatewayHostingError(message: "The retained Gateway environment is unavailable; repair its service.")
        }
        return try LaunchAgentPlist.parseGeneratedEnvironment(
            String(contentsOf: artifacts.environment, encoding: .utf8))
    }

    static func reinstallBundledRuntime(
        runtime: BundledRuntime,
        port: Int,
        allowUnconfigured: Bool = false,
        environment: [String: String]? = nil,
        expectedServiceAuthority: ServiceAuthority? = nil,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)? = nil) async -> GatewayHostingError?
    {
        guard !self.isLaunchAgentWriteDisabled()
        else { return GatewayHostingError(message: "Gateway service changes are disabled") }
        let custody: ServiceAuthority
        do { custody = try expectedServiceAuthority ?? self.gatewayServiceAuthority() } catch {
            return GatewayHostingError(error)
        }
        let snapshot = self.launchdConfigSnapshot()
        let exists = FileManager.default.fileExists(atPath: self.plistURL.path)
        if let snapshot {
            let artifacts = self.generatedEnvironmentArtifacts(
                directory: self.generatedEnvironmentDirectoryURL, profile: .current)
            let command = self.installedGatewayCommand(
                programArguments: snapshot.programArguments,
                environmentFile: artifacts.environment,
                environmentWrapper: artifacts.wrapper)
            let appManaged: Bool = if let command, command.contains("gateway") {
                await CLIInstallPrompter.launchAgentUsesManagedCLI(programArguments: command)
            } else {
                false
            }
            if let error = self.bundledRuntimeReplacementError(
                appManaged: appManaged,
                installedRuntimePath: command?.first,
                stateDirectory: AppProfile.current.stateDirectoryURL())
            {
                return GatewayHostingError(message: error)
            }
        } else {
            guard !exists
            else { return GatewayHostingError(message: "Gateway service ownership could not be inspected") }
            do {
                // A missing plist is not proof that launchd has no loaded, externally managed job.
                guard let status = try await self.readDaemonStatus(), status.service["loaded"] as? Bool == false,
                      (status.service["command"] as? [String: Any]) == nil
                else { return GatewayHostingError(message: "Gateway service ownership could not be inspected") }
            } catch {
                return GatewayHostingError(error)
            }
        }
        do { try await checkCurrent?() } catch { return GatewayHostingError(error) }
        guard !Task.isCancelled else { return GatewayHostingError(message: "Gateway service update was cancelled") }
        if let error = custody.currentError() { return GatewayHostingError(message: error) }
        guard !self.isLaunchAgentWriteDisabled(),
              FileManager.default.fileExists(atPath: self.plistURL.path) == exists,
              self.launchdConfigSnapshot() == snapshot
        else { return GatewayHostingError(message: "Gateway service changed during update; retry the app update") }
        return await self.runDaemonCommandFailure(
            self.installArguments(
                port: port,
                allowUnconfigured: allowUnconfigured,
                runtime: runtime,
                launchAgentExists: exists,
                replaceRuntime: true),
            runtime: runtime,
            serviceRuntime: runtime,
            installedCLI: environment.map {
                InstalledServiceCLI(
                    prefix: runtime.cliCommand,
                    sqliteLibrary: runtime.sqliteLibrary.path,
                    environment: $0)
            },
            expectedServiceAuthority: custody,
            checkCurrent: checkCurrent)
    }

    static func installedGatewayCommand(
        programArguments: [String],
        environmentFile: URL,
        environmentWrapper: URL) -> [String]?
    {
        var command = programArguments[...]
        if command.first == "/bin/sh" { command = command.dropFirst() }
        if command.first == environmentWrapper.path {
            command = command.dropFirst()
            guard command.first == environmentFile.path else { return nil }
            command = command.dropFirst()
        } else if programArguments.first == "/bin/sh" {
            return nil
        }
        guard let executable = command.first, executable.hasPrefix("/") else { return nil }
        return Array(command)
    }

    static func runsDirectGateway(_ job: String, authority: ServiceAuthority, stateDirectory: URL) -> Bool {
        let lines = job.components(separatedBy: "\n")
        guard let start = lines.firstIndex(of: "\targuments = {"),
              let end = lines[start...].firstIndex(of: "\t}"),
              lines[..<start].contains("\tpath = \(authority.plist.path)"),
              lines[..<start].contains("\tstate = running")
        else { return false }
        let block = lines[(start + 1)..<end]
        guard block.allSatisfy({ $0.hasPrefix("\t\t") }) else { return false }
        let arguments = block.map { String($0.dropFirst(2)) }
        guard let program = arguments.first, lines[..<start].contains("\tprogram = \(program)"),
              let command = self.installedGatewayCommand(
                  programArguments: arguments,
                  environmentFile: authority.environment,
                  environmentWrapper: authority.wrapper),
              let gateway = command.firstIndex(of: "gateway"),
              let entry = self.serviceCLIEntrypoint(Array(command[..<gateway]))?.resolvingSymlinksInPath()
        else { return false }
        let managed = ["runtime", "git-install/releases"].contains {
            let root = stateDirectory.appendingPathComponent($0).resolvingSymlinksInPath()
            return entry.path.hasPrefix(root.path + "/")
        }
        return self.bundledRuntimeReplacementError(
            appManaged: managed, installedRuntimePath: command.first, stateDirectory: stateDirectory) == nil
    }

    static func installedServiceCLI() -> InstalledServiceCLI? {
        let artifacts = self.generatedEnvironmentArtifacts(
            directory: self.generatedEnvironmentDirectoryURL, profile: .current)
        return self.captureServiceCLI(
            plist: self.plistURL,
            environmentFile: artifacts.environment,
            environmentWrapper: artifacts.wrapper)
    }

    static func installedServiceCLI(
        snapshot: LaunchAgentPlistSnapshot,
        environmentFile: URL,
        environmentWrapper: URL,
        subcommand: String = "gateway") -> InstalledServiceCLI?
    {
        guard let command = self.installedGatewayCommand(
            programArguments: snapshot.programArguments,
            environmentFile: environmentFile,
            environmentWrapper: environmentWrapper),
            let service = command.firstIndex(of: subcommand), service >= 2
        else { return nil }
        let source = Array(command[..<service])
        let prefix = self.launcherSelectedPrefix(source)
        guard self.serviceCLIEntrypoint(prefix) != nil else { return nil }
        return InstalledServiceCLI(
            prefix: self.concreteServicePrefix(prefix),
            sqliteLibrary: snapshot.environment["OPENCLAW_SQLITE_LIBRARY"],
            environment: snapshot.environment,
            usesGeneratedEnvironment: snapshot.programArguments.first == "/bin/sh" ||
                snapshot.programArguments.first == environmentWrapper.path,
            sourcePrefix: prefix,
            selectsRelease: prefix != source)
    }

    /// A launcher service runs its selected release; name that release through the launcher's slot.
    static func launcherSelectedPrefix(_ prefix: [String], profile: AppProfile = .current) -> [String] {
        let launcher = profile.stateDirectoryURL().appendingPathComponent("git-install/openclaw-launcher.mjs")
        guard let entry = prefix.last, URL(fileURLWithPath: entry).standardizedFileURL == launcher.standardizedFileURL
        else { return prefix }
        let slot = launcher.deletingLastPathComponent().appendingPathComponent("openclaw/openclaw.mjs")
        return prefix.dropLast() + [slot.path]
    }

    static func selectedReleasePackage(stateDirectory: URL) -> URL? {
        let package = stateDirectory.appendingPathComponent("git-install/openclaw").resolvingSymlinksInPath()
        let build = package.deletingLastPathComponent().lastPathComponent
        let releases = stateDirectory.resolvingSymlinksInPath().appendingPathComponent("git-install/releases")
        guard !build.hasPrefix("."), package.path == releases.appendingPathComponent("\(build)/openclaw").path
        else { return nil }
        return package
    }

    static func serviceCLIEntrypoint(_ prefix: [String]) -> URL? {
        guard let executable = prefix.first,
              ["node", "bun"].contains(URL(fileURLWithPath: executable).lastPathComponent)
        else { return nil }
        let entry = prefix.dropFirst().drop(while: {
            ($0 == "--no-install" && URL(fileURLWithPath: executable).lastPathComponent == "bun") ||
                $0.hasPrefix("--max-old-space-size=") ||
                $0.hasPrefix("--max-old-space-size-percentage=") || $0.hasPrefix("--max-heap-size=")
        })
        guard entry.count == 1, let script = entry.first, script.hasPrefix("/") else { return nil }
        let url = URL(fileURLWithPath: script)
        return self.serviceCLIEntrypoints.contains { url.path.hasSuffix("/" + $0) } ? url : nil
    }

    static func kickstart() async -> String? {
        if self.isLaunchAgentWriteDisabled() {
            self.logger.info("launchd restart skipped (disable marker set)")
            return nil
        }
        return await self.runDaemonCommand(["restart"])
    }

    static func launchdConfigSnapshot() -> LaunchAgentPlistSnapshot? {
        let directory = self.generatedEnvironmentDirectoryURL
        let artifacts = self.generatedEnvironmentArtifacts(directory: directory, profile: .current)
        return LaunchAgentPlist.snapshot(
            url: self.plistURL,
            generatedEnvironmentFileURL: artifacts.environment,
            generatedEnvironmentWrapperURL: artifacts.wrapper)
    }

    static func generatedEnvironmentArtifacts(
        directory: URL,
        profile: AppProfile) -> (environment: URL, wrapper: URL)
    {
        (
            directory.appendingPathComponent("\(profile.gatewayLaunchAgentLabel).env"),
            directory.appendingPathComponent("\(profile.gatewayLaunchAgentLabel)-env-wrapper.sh"))
    }

    /// Empty means no Gateway LaunchAgent. Nil preserves an unreadable
    /// ownership record so update callers fail closed instead of consuming it.
    static func launchdProgramArguments() -> [String]? {
        guard FileManager.default.fileExists(atPath: self.plistURL.path) else { return [] }
        guard let arguments = self.launchdConfigSnapshot()?.programArguments, !arguments.isEmpty else { return nil }
        return arguments
    }

    static func launchdGatewayLogPath() -> String {
        let snapshot = self.launchdConfigSnapshot()
        return snapshot?.stdoutPath?.nonEmpty ?? snapshot?.stderrPath?.nonEmpty ?? LogLocator.launchdGatewayLogPath
    }
}

extension GatewayLaunchAgentManager {
    private struct ServiceInspectionError: LocalizedError, Sendable {
        let message: String
        var errorDescription: String? {
            self.message
        }
    }

    static func serviceIsConfirmedAbsent(installedCLI: InstalledServiceCLI?) async throws -> Bool {
        guard let status = try await self.readDaemonStatus(installedCLI: installedCLI) else { return false }
        let service = status.service
        return service["loaded"] as? Bool == false && (service["command"] == nil || service["command"] is NSNull)
    }

    private static func readDaemonStatus(installedCLI: InstalledServiceCLI? = nil) async throws
        -> (service: [String: Any], lastError: String?)?
    {
        let result = await self.runDaemonCommandResult(
            ["status", "--json", "--no-probe"],
            timeout: 15,
            quiet: true,
            installedCLI: installedCLI)
        let payload: Data?
        switch result {
        case let .success(data): payload = data
        case let .failure(failure):
            throw ServiceInspectionError(message: failure?.message ?? "Gateway service inspection failed")
        }
        guard let payload else { return nil }
        guard
            let json = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
            let service = json["service"] as? [String: Any]
        else {
            return nil
        }
        return (service, json["lastError"] as? String)
    }

    private static func gatewayPort(from service: [String: Any]) -> Int? {
        guard let command = service["command"] as? [String: Any] else { return nil }
        if let arguments = command["programArguments"] as? [String] {
            for (index, argument) in arguments.enumerated() {
                if argument == "--port" {
                    guard arguments.indices.contains(index + 1) else { return nil }
                    return self.validGatewayPort(arguments[index + 1])
                }
                if argument.hasPrefix("--port=") {
                    return self.validGatewayPort(String(argument.dropFirst("--port=".count)))
                }
            }
        }
        let environment = command["environment"] as? [String: Any]
        return self.validGatewayPort(environment?["OPENCLAW_GATEWAY_PORT"] as? String)
    }

    private static func validGatewayPort(_ raw: String?) -> Int? {
        guard let raw,
              let port = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              (1...65535).contains(port)
        else {
            return nil
        }
        return port
    }

    private static func runningGatewayPID(from service: [String: Any]) -> Int32? {
        guard service["loaded"] as? Bool == true,
              let runtime = service["runtime"] as? [String: Any],
              runtime["status"] as? String == "running",
              let pid = runtime["pid"] as? Int,
              pid > 0,
              pid <= Int(Int32.max)
        else {
            return nil
        }
        return Int32(pid)
    }

    private enum CommandResult {
        case success(Data?)
        case failure(GatewayHostingError?)
    }

    static let runtimePinSelectionChanged = "Gateway service or runtime pin changed before installation. " +
        "The newer selection was preserved; inspect it before retrying."

    struct RuntimeIntent: Decodable, Equatable, Sendable {
        enum Status: String, Decodable, Sendable { case known, migrationPending }

        struct Pin: Decodable, Equatable, Sendable {
            let runtime: String
            let path: String
        }

        let status: Status
        let revision: String?
        let stored: Bool?
        let definition: String?
        let pin: Pin?
        let nextStep: String?
    }

    private struct RuntimeIntentStatus: Decodable {
        struct Service: Decodable {
            let runtimeIntent: RuntimeIntent
        }

        let service: Service
    }

    private static func inspectRuntimeIntent(
        invocation: DaemonInvocation,
        timeout: Double = Self.startupMigrationTolerance) async throws -> RuntimeIntent
    {
        let observation = await self.executeDaemonCommand(
            ["status", "--runtime-intent-only", "--json"], invocation: invocation, timeout: timeout, quiet: true)
        guard case let .success(payload?) = observation else {
            throw GatewayHostingError(message: Self.runtimePinSelectionChanged, reason: .runtimeSelectionChanged)
        }
        switch try? JSONDecoder().decode(RuntimeIntentStatus.self, from: payload).service.runtimeIntent {
        case let intent? where intent.status == .known && intent.revision != nil && intent.stored != nil: return intent
        case let intent? where intent.status == .migrationPending: return intent
        default: throw GatewayHostingError(message: self.runtimePinSelectionChanged, reason: .runtimeSelectionChanged)
        }
    }

    static func hasRuntimePin(stateDirectory: URL, profile: AppProfile) async throws -> Bool {
        try await self.runtimePinRecord(stateDirectory: stateDirectory, profile: profile) != nil
    }

    static func runtimePinRecord(stateDirectory: URL, profile: AppProfile) async throws -> RuntimeIntent? {
        let runtime = BundledRuntime.isBundledApp ? try BundledRuntime.resolve(bundle: .main) : nil
        let invocation = await self.daemonInvocation(
            runtime: runtime, profile: profile, stateDirectory: stateDirectory)
        let intent = try await self.inspectRuntimeIntent(invocation: invocation)
        return intent.status == .migrationPending || intent.stored == true ? intent : nil
    }

    private struct DaemonInvocation {
        let prefix: [String]
        let environment: [String: String]
        let supportsExpectedRuntimePin: Bool
    }

    static func runDaemonCommand(
        _ args: [String],
        timeout: Double = Self.startupMigrationTolerance,
        quiet: Bool = false,
        runtime: BundledRuntime? = nil,
        serviceRuntime: BundledRuntime? = nil,
        installedCLI: InstalledServiceCLI? = nil,
        restoring: InstalledServiceCLI? = nil,
        legacyAuthority: InstalledServiceCLI? = nil,
        expectedServiceAuthority: ServiceAuthority? = nil,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)? = nil) async -> String?
    {
        let failure = await self.runDaemonCommandFailure(
            args,
            timeout: timeout,
            quiet: quiet,
            runtime: runtime,
            serviceRuntime: serviceRuntime,
            installedCLI: installedCLI,
            restoring: restoring,
            legacyAuthority: legacyAuthority,
            expectedServiceAuthority: expectedServiceAuthority,
            checkCurrent: checkCurrent)
        return failure?.message
    }

    static func runDaemonCommandFailure(
        _ args: [String],
        timeout: Double = Self.startupMigrationTolerance,
        quiet: Bool = false,
        runtime: BundledRuntime? = nil,
        serviceRuntime: BundledRuntime? = nil,
        installedCLI: InstalledServiceCLI? = nil,
        restoring: InstalledServiceCLI? = nil,
        legacyAuthority: InstalledServiceCLI? = nil,
        expectedServiceAuthority: ServiceAuthority? = nil,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)? = nil) async -> GatewayHostingError?
    {
        let result = await self.runDaemonCommandResult(
            args,
            timeout: timeout,
            quiet: quiet,
            runtime: runtime,
            serviceRuntime: serviceRuntime,
            installedCLI: installedCLI,
            restoring: restoring,
            legacyAuthority: legacyAuthority,
            expectedServiceAuthority: expectedServiceAuthority,
            checkCurrent: checkCurrent)
        if case let .failure(failure) = result {
            return failure ?? GatewayHostingError(message: "Gateway daemon command failed")
        }
        return nil
    }

    private static func runDaemonCommandResult(
        _ args: [String],
        timeout: Double,
        quiet: Bool,
        runtime: BundledRuntime? = nil,
        serviceRuntime: BundledRuntime? = nil,
        installedCLI: InstalledServiceCLI? = nil,
        restoring: InstalledServiceCLI? = nil,
        legacyAuthority: InstalledServiceCLI? = nil,
        expectedServiceAuthority: ServiceAuthority? = nil,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)? = nil) async -> CommandResult
    {
        var arguments = args
        let selectedCLI: InstalledServiceCLI?
        if let restoring {
            guard let runtime, installedCLI == nil,
                  let executable = restoring.prefix.first, let entrypoint = restoring.prefix.last,
                  let data = try? JSONSerialization.data(withJSONObject: [
                      "entrypoint": entrypoint,
                      "executable": executable,
                      "sqliteLibrary": restoring.sqliteLibrary as Any? ?? NSNull(),
                  ], options: [.sortedKeys, .withoutEscapingSlashes]),
                  let restoration = String(bytes: data, encoding: .utf8)
            else {
                return .failure(
                    GatewayHostingError(
                        message: "Gateway recovery requires this app's bundled installer. Reinstall OpenClaw.app."))
            }
            selectedCLI = InstalledServiceCLI(
                prefix: runtime.cliCommand,
                sqliteLibrary: runtime.sqliteLibrary.path,
                environment: restoring.environment)
            if args.first == "install" { arguments += ["--restore-service-cli", restoration] }
        } else {
            selectedCLI = installedCLI
        }
        let beforeSpawn: (@Sendable () -> String?)?
        if args.first.map(["install", "uninstall", "start", "stop", "restart"].contains) == true {
            let custody: ServiceAuthority
            do { custody = try expectedServiceAuthority ?? self.gatewayServiceAuthority() } catch {
                return .failure(GatewayHostingError(error))
            }
            let authority = legacyAuthority ?? restoring ?? selectedCLI
            beforeSpawn = {
                guard !self.isLaunchAgentWriteDisabled() else { return "Gateway service changes are disabled" }
                if let error = custody.currentError() { return error }
                if let selectedCLI, let error = self.serviceCommandPathError(for: selectedCLI) { return error }
                guard let authority else { return nil }
                return self.serviceCommandPathError(for: authority) ?? self.legacyServiceAuthorityError(for: authority)
            }
        } else {
            beforeSpawn = nil
        }
        let prepared: BundledRuntime.PreparedServiceBun?
        do {
            prepared = if let serviceRuntime, args.first == "install" {
                try await serviceRuntime.prepareServiceBun()
            } else {
                nil
            }
        } catch {
            return .failure(
                GatewayHostingError(
                    message: "The Gateway service runtime could not be prepared (\(error.localizedDescription)). " +
                        "Retry, or reinstall OpenClaw.app if it keeps failing."))
        }
        defer { prepared?.discard() }
        let invocation = await self.daemonInvocation(runtime: runtime, installedCLI: selectedCLI)
        if args.first == "install", invocation.supportsExpectedRuntimePin {
            let intent: RuntimeIntent
            do { intent = try await self.inspectRuntimeIntent(invocation: invocation, timeout: timeout) } catch {
                return .failure(GatewayHostingError(error))
            }
            if intent.status == .known {
                guard let revision = intent.revision,
                      let expected = try? JSONSerialization.data(withJSONObject: [
                          "revision": revision,
                          "definition": intent.definition as Any? ?? NSNull(),
                      ], options: [.sortedKeys, .withoutEscapingSlashes]),
                      let expectation = String(bytes: expected, encoding: .utf8)
                else { return .failure(GatewayHostingError(
                    message: self.runtimePinSelectionChanged,
                    reason: .runtimeSelectionChanged)) }
                arguments += ["--expected-runtime-pin", expectation]
            }
        }
        let finishStaging: (@Sendable (Bool) -> Void)?
        do {
            // Preparation and runtime-intent inspection can suspend. No live executable changes
            // until cancellation, update selection, and the originally captured custody agree.
            if let prepared {
                try await checkCurrent?()
                try Task.checkCancellation()
                if let error = beforeSpawn?() { return .failure(GatewayHostingError(message: error)) }
                finishStaging = try prepared.publish()
            } else {
                finishStaging = nil
            }
        } catch {
            return .failure(GatewayHostingError(error))
        }
        let result = await self.executeDaemonCommand(
            arguments,
            invocation: invocation,
            timeout: timeout,
            quiet: quiet,
            beforeSpawn: beforeSpawn,
            checkCurrent: checkCurrent)
        if case .failure = result {
            // The installer can publish the service and then fail, so settle on what is installed.
            let installedRoot = self.installedServiceCLI()?.prefix.last
                .flatMap(BundledRuntime.init(serviceEntrypoint:))?.root.resolvingSymlinksInPath()
            finishStaging?(installedRoot != nil && installedRoot == serviceRuntime?.root.resolvingSymlinksInPath())
        } else {
            finishStaging?(true)
        }
        return result
    }

    private static func daemonCommandFailure(
        object: [String: Any]?,
        detail: String?,
        args: [String],
        supportsExpectedRuntimePin: Bool) -> GatewayHostingError?
    {
        guard let detail else { return nil }
        let expectedInstall = supportsExpectedRuntimePin && args.first == "install" &&
            args.contains("--expected-runtime-pin")
        let isInstallFailure = object?["ok"] as? Bool == false && object?["action"] as? String == "install"
        let result = object?["result"] as? String
        let selectionChanged = expectedInstall && isInstallFailure &&
            (result == "runtime-selection-changed" ||
                (object?["result"] == nil && object?["error"] as? String == self.runtimePinSelectionChanged))
        return GatewayHostingError(message: detail, reason: selectionChanged ? .runtimeSelectionChanged : nil)
    }

    private static func executeDaemonCommand(
        _ args: [String],
        invocation: DaemonInvocation,
        timeout: Double,
        quiet: Bool,
        beforeSpawn: (@Sendable () -> String?)? = nil,
        checkCurrent: (@MainActor @Sendable () async throws -> Void)? = nil) async -> CommandResult
    {
        let command = invocation.prefix + (args.contains("--json") ? args : args + ["--json"])
        #if DEBUG
        if self.testingState.withLock({ $0.resolveCLI != nil }) {
            do { try await checkCurrent?() } catch {
                return .failure(GatewayHostingError(error))
            }
            if let error = beforeSpawn?() { return .failure(GatewayHostingError(message: error)) }
            // Snapshot each response and remove it from the queue before a hook can suspend
            // or reenter. Commands run off-actor while tests read their call snapshots.
            let (hook, payload) = self.testingState.withLock { state in
                state.commandCalls.append((arguments: args, command: command))
                let payload = if args.first == "status", !state.statusPayloads.isEmpty {
                    state.statusPayloads.removeFirst()
                } else {
                    state.statusPayload ?? "{\"ok\":true}"
                }
                return (state.commandHook, payload)
            }
            await hook?(args)
            let parsed = JSONObjectExtractionSupport.extract(from: payload)
            return (parsed?.object["ok"] as? Bool) ?? true
                ? .success(Data(payload.utf8)) :
                .failure(self.daemonCommandFailure(
                    object: parsed?.object,
                    detail: parsed?.message,
                    args: args,
                    supportsExpectedRuntimePin: invocation.supportsExpectedRuntimePin))
        }
        if ProcessInfo.processInfo.isRunningTests {
            return .failure(
                GatewayHostingError(message: "Gateway daemon commands require explicit interception during tests"))
        }
        #endif
        do { try await checkCurrent?() } catch {
            return .failure(GatewayHostingError(error))
        }
        let response = await ShellExecutor.runDetailed(
            command: command, cwd: nil, env: invocation.environment, timeout: timeout, beforeSpawn: beforeSpawn)
        if let error = response.preflightError { return .failure(GatewayHostingError(message: error)) }
        let parsed = JSONObjectExtractionSupport.extract(from: response.stdout)
            ?? JSONObjectExtractionSupport.extract(from: response.stderr)
        let ok = parsed?.object["ok"] as? Bool
        let message = parsed?.message
        let payload = parsed?.text.data(using: .utf8)
            ?? (response.stdout.isEmpty ? response.stderr : response.stdout).data(using: .utf8)
        if response.success, ok ?? true { return .success(payload) }

        let detail = message ?? TextSummarySupport.summarizeLastLine(response.stderr)
            ?? TextSummarySupport.summarizeLastLine(response.stdout)
        if !quiet {
            let exit = response.exitCode.map { "exit \($0)" } ?? (response.errorMessage ?? "failed")
            let fullMessage = detail.map { "Gateway daemon command failed (\(exit)): \($0)" }
                ?? "Gateway daemon command failed (\(exit))"
            self.logger.error("\(fullMessage, privacy: .public)")
        }
        return .failure(self.daemonCommandFailure(
            object: parsed?.object,
            detail: detail,
            args: args,
            supportsExpectedRuntimePin: invocation.supportsExpectedRuntimePin))
    }

    private static func daemonInvocation(
        runtime: BundledRuntime? = nil,
        installedCLI: InstalledServiceCLI? = nil,
        profile: AppProfile = .current,
        stateDirectory: URL? = nil) async -> DaemonInvocation
    {
        let runtime = runtime ??
            (BundledRuntime.isBundledApp && installedCLI == nil ? try? BundledRuntime.seeded() : nil)
        var resolveCLI: CommandResolver.LocalCLIResolver = CommandResolver.resolveLocalCLI
        #if DEBUG
        resolveCLI = self.testingState.withLock { $0.resolveCLI } ?? resolveCLI
        #endif
        let prefix: [String] = if let cli = installedCLI?.prefix ?? runtime?.cliCommand {
            profile.localCLICommand(prefix: cli, arguments: ["gateway"])
        } else {
            await CommandResolver.localOpenclawCommand(subcommand: "gateway", profile: profile, resolveCLI: resolveCLI)
        }
        var environment = self.daemonEnvironment(runtime: runtime, installedCLI: installedCLI, profile: profile)
        if let stateDirectory {
            environment["OPENCLAW_STATE_DIR"] = stateDirectory.path
            environment["OPENCLAW_CONFIG_PATH"] = stateDirectory.appendingPathComponent("openclaw.json").path
        }
        return DaemonInvocation(
            prefix: prefix,
            environment: environment,
            // Only an explicitly selected bundled CLI carries this interop contract.
            supportsExpectedRuntimePin: runtime.map {
                installedCLI == nil || installedCLI?.matchesBundledRuntime($0) == true
            } ?? false)
    }

    static func daemonEnvironment(
        runtime: BundledRuntime? = nil,
        installedCLI: InstalledServiceCLI? = nil,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        profile: AppProfile = .current,
        searchPaths: [String] = CommandResolver.preferredPaths()) -> [String: String]
    {
        var result = environment.merging(installedCLI?.environment ?? [:]) { _, installed in installed }
        let installedPaths = installedCLI?.environment["PATH"]?.split(separator: ":").map(String.init) ?? []
        var paths = installedPaths + searchPaths
        if let runtime {
            paths.insert(runtime.bun.deletingLastPathComponent().path, at: 0)
            result["OPENCLAW_SQLITE_LIBRARY"] = runtime.sqliteLibrary.path
        }
        if let installedCLI {
            if let executable = installedCLI.prefix.first {
                paths.insert(URL(fileURLWithPath: executable).deletingLastPathComponent().path, at: 0)
            }
            result["OPENCLAW_SQLITE_LIBRARY"] = installedCLI.sqliteLibrary
        }
        var seen = Set<String>()
        result["PATH"] = paths.filter { seen.insert($0).inserted }.joined(separator: ":")
        result["OPENCLAW_PROFILE"] = profile.name ?? "default"
        if profile.isActive || runtime != nil || installedCLI != nil {
            let directory = profile.stateDirectoryURL()
            result["OPENCLAW_STATE_DIR"] = directory.path
            result["OPENCLAW_CONFIG_PATH"] = directory.appendingPathComponent("openclaw.json").path
        }
        return GatewayChildSupervisor.environmentWithoutSupervisorMarkers(result)
    }

    #if DEBUG
    private struct TestingState: Sendable {
        var disableLaunchAgentMarkerURL: URL?
        var resolveCLI: CommandResolver.LocalCLIResolver?
        var commandCalls: [(arguments: [String], command: [String])] = []
        var statusPayload: String?
        var statusPayloads: [String] = []
        var commandHook: (@Sendable ([String]) async -> Void)?
    }

    private static let testingState = Mutex(TestingState())

    static func setTestingDisableLaunchAgentMarkerURL(_ url: URL?) {
        self.testingState.withLock { $0.disableLaunchAgentMarkerURL = url }
    }

    static func setTestingInterceptDaemonCommands(
        _ intercept: Bool,
        beforeReturning hook: (@Sendable ([String]) async -> Void)? = nil,
        resolveCLI: @escaping CommandResolver.LocalCLIResolver = { _, _ in .executable(["openclaw"]) })
    {
        self.testingState.withLock {
            $0.resolveCLI = intercept ? resolveCLI : nil
            $0.commandHook = hook
        }
    }

    static func setTestingDaemonStatusPayload(_ payload: String?) {
        self.testingState.withLock {
            $0.statusPayload = payload
            $0.statusPayloads = []
        }
    }

    static func setTestingDaemonStatusPayloads(_ payloads: [String]) {
        self.testingState.withLock {
            $0.statusPayload = nil
            $0.statusPayloads = payloads
        }
    }

    static func clearTestingDaemonCommandCalls() {
        self.testingState.withLock { $0.commandCalls.removeAll(keepingCapacity: false) }
    }

    static func testingDaemonCommandCallsSnapshot() -> [[String]] {
        self.testingState.withLock { $0.commandCalls.map(\.arguments) }
    }

    static func testingResolvedDaemonCommandsSnapshot() -> [[String]] {
        self.testingState.withLock { $0.commandCalls.map(\.command) }
    }

    #endif
}
