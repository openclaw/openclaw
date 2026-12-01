import Foundation
import OSLog

/// Lightweight SemVer helper (major.minor.patch only) for gateway compatibility checks.
struct Semver: Comparable, CustomStringConvertible {
    let major: Int
    let minor: Int
    let patch: Int

    var description: String {
        "\(self.major).\(self.minor).\(self.patch)"
    }

    static func < (lhs: Semver, rhs: Semver) -> Bool {
        (lhs.major, lhs.minor, lhs.patch) < (rhs.major, rhs.minor, rhs.patch)
    }

    static func parse(_ raw: String?) -> Semver? {
        guard let raw, !raw.isEmpty else { return nil }
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
        let parts = cleaned.split(separator: ".")
        guard parts.count >= 3,
              let major = Int(parts[0]),
              let minor = Int(parts[1])
        else { return nil }
        // Strip prerelease suffix (e.g., "11-4" → "11", "5-beta.1" → "5")
        guard let patchToken = parts[2].split(whereSeparator: { $0 == "-" || $0 == "+" }).first,
              let patchNumeric = Int(patchToken)
        else {
            return nil
        }
        return Semver(major: major, minor: minor, patch: patchNumeric)
    }

    func compatible(with required: Semver) -> Bool {
        // Same major and not older than required.
        self.major == required.major && self >= required
    }

    static func satisfiesExpectedGatewayVersion(installed: String, expected: String?) -> Bool {
        let installed = installed.trimmingCharacters(in: .whitespacesAndNewlines)
        let expected = expected?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let installedVersion = Self.parse(installed) else { return false }
        guard let expectedVersion = Self.parse(expected) else { return true }
        if Self.isPrerelease(installed) || Self.isPrerelease(expected) {
            return installed == expected
        }
        return installedVersion.compatible(with: expectedVersion)
    }

    static func isPrerelease(_ version: String?) -> Bool {
        guard let version = version?.lowercased() else { return false }
        let versionCore = version.split(
            separator: "+",
            maxSplits: 1,
            omittingEmptySubsequences: false)[0]
        if ["alpha", "beta"].contains(where: { lane in
            versionCore.contains("-\(lane).") || versionCore.contains(".\(lane).")
        }) {
            return true
        }
        guard let separator = versionCore.firstIndex(of: "-") else { return false }
        let suffix = versionCore[versionCore.index(after: separator)...]
        return !suffix.split(separator: ".").allSatisfy { Int($0) != nil }
    }
}

enum GatewayEnvironmentKind: Equatable {
    case checking
    case ok
    case missingNode
    case missingGateway
    case incompatible(found: String, required: String)
    case error(String)
}

struct GatewayEnvironmentStatus: Equatable {
    let kind: GatewayEnvironmentKind
    let nodeVersion: String?
    let gatewayVersion: String?
    let requiredGateway: String?
    let message: String

    static var checking: Self {
        .init(kind: .checking, nodeVersion: nil, gatewayVersion: nil, requiredGateway: nil, message: "Checking…")
    }
}

enum GatewayEnvironment {
    private static let logger = Logger(subsystem: "ai.openclaw", category: "gateway.env")
    private static let profilePortReservation: ProfileGatewayPortReservation = .acquire(
        profile: .current,
        port: GatewayEnvironment.selectedGatewayPort())

    static func gatewayPort() -> Int {
        guard AppProfile.current.isActive else { return self.selectedGatewayPort() }
        return self.profilePortReservation.port
    }

    static func gatewayPort(root: [String: Any]) -> Int {
        guard AppProfile.current.isActive else { return self.selectedGatewayPort(root: root) }
        return self.profilePortReservation.port
    }

    static func profileGatewayPortConflict() -> String? {
        guard AppProfile.current.isActive else { return nil }
        return self.profilePortReservation.conflict
    }

    static var gatewayPortRequiresRestart: Bool {
        AppProfile.current.isActive && self.profilePortReservation.port != self.selectedGatewayPort()
    }

    private static func selectedGatewayPort(root: [String: Any] = OpenClawConfigFile.loadDict()) -> Int {
        self.resolvedGatewayPort(
            environment: ProcessInfo.processInfo.environment,
            configPort: OpenClawConfigFile.gatewayPort(root: root),
            storedPort: AppDefaults.standard.integer(forKey: "gatewayPort"),
            profile: .current)
    }

    static func resolvedGatewayPort(
        environment: [String: String],
        configPort: Int?,
        storedPort: Int,
        profile: AppProfile) -> Int
    {
        if let raw = environment["OPENCLAW_GATEWAY_PORT"] {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if let parsed = Int(trimmed), (1...65535).contains(parsed) { return parsed }
        }
        if let configPort, (1...65535).contains(configPort) {
            return configPort
        }
        return (1...65535).contains(storedPort) ? storedPort : profile.defaultGatewayPort
    }

    static func appVersionString() -> String? {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)?.nonEmpty
    }

    static func expectedGatewayVersionString() -> String? {
        CLIInstallPolicy.requiredGatewayVersionString(
            appVersion: self.appVersionString(),
            isDebug: CLIInstallBuild.isDebug)
    }

    static func check() async -> GatewayEnvironmentStatus {
        if BundledRuntime.isBundledApp {
            do {
                _ = try BundledRuntime.resolve(bundle: .main)
                return try await self.checkBundledRuntime()
            } catch {
                return GatewayEnvironmentStatus(
                    kind: .error(error.localizedDescription),
                    nodeVersion: nil,
                    gatewayVersion: nil,
                    requiredGateway: self.appVersionString(),
                    message: error.localizedDescription)
            }
        }
        let searchPaths = await CommandResolver.preferredPathsAsync()
        return await self.resolveEnvironment(searchPaths: searchPaths)
    }

    private static func checkBundledRuntime() async throws -> GatewayEnvironmentStatus {
        let expected = self.appVersionString()
        let runtime = try BundledRuntime.seeded()
        guard let arguments = GatewayLaunchAgentManager.launchdProgramArguments() else {
            throw GatewayHostingError(message: "The installed Gateway service command could not be inspected.")
        }
        let serviceCLI = GatewayLaunchAgentManager.installedServiceCLI()
        guard arguments.isEmpty || serviceCLI != nil else {
            throw GatewayHostingError(message: "The installed Gateway service command could not be inspected.")
        }
        // Service pins are concrete build paths and can lag behind runtime/current.
        // Probe their owner before considering the terminal shim's selected seed.
        let cli = serviceCLI ?? runtime.map {
            GatewayLaunchAgentManager.InstalledServiceCLI(
                prefix: $0.cliCommand, sqliteLibrary: $0.sqliteLibrary.path)
        }
        let status: CLIInstaller.Status = if let cli {
            await CLIInstaller.managedStatus(
                expectedVersion: expected, installedCLI: cli, usesBundledRuntime: false)
        } else {
            .missing(location: "")
        }
        let seedMatchesBundle = runtime.map { (try? BundledRuntime.resolve(root: $0.root, bundle: .main)) != nil }
            ?? false
        let pending = PostAppUpdateReceiptStore.pending(currentVersion: expected)
        // The primary hello belongs to a remote Gateway in remote mode, not this local companion.
        let connection = await GatewayConnection.shared.connectionSummary()
        let connectedVersion = CommandResolver.connectionModeIsRemote() ? nil : connection.gatewayVersion
        return self.bundledEnvironmentStatus(
            installed: status,
            expected: expected,
            connectedVersion: connectedVersion,
            seedMatchesBundle: seedMatchesBundle,
            recoveryPending: pending.map { $0.coreUpdatePending || $0.hasPendingRuntimeMigration } ?? false)
    }

    static func bundledEnvironmentStatus(
        installed: CLIInstaller.Status,
        expected: String?,
        connectedVersion: String?,
        seedMatchesBundle: Bool,
        recoveryPending: Bool) -> GatewayEnvironmentStatus
    {
        let installedVersion: String? = switch installed {
        case let .ready(_, version): version
        case let .incompatible(_, found, _): found
        case .missing, .unusable: nil
        }
        let version = connectedVersion ?? installedVersion
        let newerGateway = if let version, let expected {
            CLIInstallPrompter.isManagedUpgrade(found: expected, required: version)
        } else {
            false
        }
        let kind: GatewayEnvironmentKind
        let message: String
        if let version, let expected,
           !Semver.satisfiesExpectedGatewayVersion(installed: version, expected: expected)
        {
            kind = .incompatible(found: version, required: expected)
            message = """
            Gateway version \(version) is incompatible with app \(expected);
            open Connection settings to update or set up the Gateway.
            """
        } else if case .missing = installed {
            kind = .missingGateway
            message = "The bundled Gateway has not been prepared."
        } else if !installed.isReady || recoveryPending || (!newerGateway && !seedMatchesBundle) {
            message = "The managed runtime does not match the updated Mac app."
            kind = .error(message)
        } else {
            kind = .ok
            message = "Bundled Bun runtime; Gateway \(version ?? "unknown")"
        }
        return GatewayEnvironmentStatus(
            kind: kind,
            nodeVersion: nil,
            gatewayVersion: version,
            requiredGateway: expected,
            message: message)
    }

    private static func resolveEnvironment(searchPaths: [String]) async -> GatewayEnvironmentStatus {
        let start = Date()
        defer {
            let elapsedMs = Int(Date().timeIntervalSince(start) * 1000)
            if elapsedMs > 500 {
                self.logger.warning("gateway env check slow (\(elapsedMs, privacy: .public)ms)")
            }
        }
        let expected = self.expectedGatewayVersionString()
        if let gateway = CommandResolver.openclawExecutable(searchPaths: searchPaths) {
            let status = await CLIInstaller.status(
                location: gateway, expectedVersion: expected, preferredPaths: searchPaths)
            let kind: GatewayEnvironmentKind
            let version: String?
            let message: String
            switch status {
            case let .ready(_, found):
                kind = .ok
                version = found
                message = status.message
            case let .incompatible(_, found, required):
                return self.incompatibleStatus(found: found, required: required, nodeVersion: nil)
            case .missing, .unusable:
                message = "OpenClaw Gateway at \(gateway) could not be verified; reinstall or repair it."
                kind = .error(message)
                version = nil
            }
            return GatewayEnvironmentStatus(
                kind: kind, nodeVersion: nil, gatewayVersion: version, requiredGateway: expected, message: message)
        }

        switch await RuntimeLocator.resolve(searchPaths: searchPaths) {
        case let .failure(err):
            return GatewayEnvironmentStatus(
                kind: .missingNode,
                nodeVersion: nil,
                gatewayVersion: nil,
                requiredGateway: expected,
                message: RuntimeLocator.describeFailure(err))
        case let .success(runtime):
            let projectRoot = CommandResolver.projectRoot()
            guard let entry = CommandResolver.gatewayEntrypoint(in: projectRoot) else {
                return GatewayEnvironmentStatus(
                    kind: .missingGateway,
                    nodeVersion: runtime.version.description,
                    gatewayVersion: nil,
                    requiredGateway: expected,
                    message: "openclaw CLI not found in PATH; install the CLI.")
            }
            let version = self.readLocalGatewayVersion(projectRoot: projectRoot)
            if let version, let expected,
               !Semver.satisfiesExpectedGatewayVersion(installed: version, expected: expected)
            {
                return self.incompatibleStatus(
                    found: version,
                    required: expected,
                    nodeVersion: runtime.version.description)
            }
            let gatewayVersion = version ?? "unknown"
            return GatewayEnvironmentStatus(
                kind: .ok,
                nodeVersion: runtime.version.description,
                gatewayVersion: gatewayVersion,
                requiredGateway: expected,
                message: "Node \(runtime.version.description); gateway \(gatewayVersion) (local: \(entry))")
        }
    }

    private static func incompatibleStatus(
        found: String,
        required: String,
        nodeVersion: String?) -> GatewayEnvironmentStatus
    {
        GatewayEnvironmentStatus(
            kind: .incompatible(found: found, required: required),
            nodeVersion: nodeVersion,
            gatewayVersion: found,
            requiredGateway: required,
            message: """
            Gateway version \(found) is incompatible with app \(required);
            open Connection settings to update or set up the Gateway.
            """)
    }

    // MARK: - Internals

    static func normalizeGatewayVersionOutput(_ raw: String?) -> String? {
        guard var normalized = raw?.nonEmpty else { return nil }
        if normalized.lowercased().hasPrefix("openclaw ") {
            normalized = String(normalized.dropFirst("openclaw ".count))
        }
        // Strip trailing commit metadata, e.g. "2026.4.2 (d74a122)" → "2026.4.2"
        if let parenRange = normalized.range(of: #"\s*\([0-9a-fA-F]+\)\s*$"#, options: .regularExpression) {
            normalized = String(normalized[normalized.startIndex..<parenRange.lowerBound])
        }
        return normalized
    }

    static func readLocalGatewayVersion(projectRoot: URL) -> String? {
        let pkg = projectRoot.appendingPathComponent("package.json")
        guard let data = try? Data(contentsOf: pkg) else { return nil }
        guard
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let version = json["version"] as? String
        else { return nil }
        guard Semver.parse(version) != nil else { return nil }
        return version.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
