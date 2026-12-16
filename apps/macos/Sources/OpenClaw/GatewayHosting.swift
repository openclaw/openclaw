import Foundation

enum GatewayHosting: String, Sendable {
    case app
    case service

    static let defaultsKey = "gatewayHosting"

    static func usesSeededGateway(
        hasService: Bool,
        installedCLI: GatewayLaunchAgentManager.InstalledServiceCLI?,
        hasCurrentSeed: Bool,
        stateDirectory: URL,
        hasRetainedService: Bool = false,
        retainedCLI: GatewayLaunchAgentManager.InstalledServiceCLI? = nil) -> Bool
    {
        guard hasService || hasRetainedService else { return hasCurrentSeed }
        let cli = hasService ? installedCLI : retainedCLI
        return GatewayLaunchAgentManager.bundledRuntimeReplacementError(
            appManaged: true,
            installedRuntimePath: cli?.prefix.last,
            stateDirectory: stateDirectory) == nil
    }

    static func canChangeHosting(
        hasService: Bool,
        installedCLI: GatewayLaunchAgentManager.InstalledServiceCLI?,
        retainedCLI: GatewayLaunchAgentManager.InstalledServiceCLI?,
        hasRetainedMetadata: Bool,
        stateDirectory: URL) -> Bool
    {
        guard let installed = hasService ? installedCLI : retainedCLI else {
            return !hasService && !hasRetainedMetadata
        }
        let cli = self.seededPackageCLI(installed, stateDirectory: stateDirectory)
        guard let executable = cli.prefix.first, URL(fileURLWithPath: executable).lastPathComponent == "bun",
              self.usesSeededGateway(
                  hasService: true, installedCLI: cli, hasCurrentSeed: false, stateDirectory: stateDirectory)
        else { return false }
        return GatewayLaunchAgentManager.bundledRuntimeReplacementError(
            appManaged: true, installedRuntimePath: executable, stateDirectory: stateDirectory) == nil
    }

    /// After an app update the release launcher serves a clone of the app's seeded package, marked with the
    /// install owner that `openclaw update publish-app` requires. Hosting changes read that release as the
    /// seeded package it came from, so the durable-environment check and the restore of a failed change work
    /// as before the update; the next launch hands a restored service back to the launcher. Without a complete
    /// seed the release stays unrecognized and hosting changes stay unavailable.
    static func seededPackageCLI(
        _ cli: GatewayLaunchAgentManager.InstalledServiceCLI,
        stateDirectory: URL) -> GatewayLaunchAgentManager.InstalledServiceCLI
    {
        struct InstallOwner: Decodable {
            let schemaVersion: Int
            let owner: String
        }
        guard let entry = cli.prefix.last else { return cli }
        let release = URL(fileURLWithPath: entry).resolvingSymlinksInPath()
        let package = release.deletingLastPathComponent()
        let releases = stateDirectory.appendingPathComponent("git-install/releases").resolvingSymlinksInPath()
        guard package.lastPathComponent == "openclaw",
              package.deletingLastPathComponent().deletingLastPathComponent().path == releases.path,
              let marker = try? JSONDecoder().decode(
                  InstallOwner.self,
                  from: Data(contentsOf: package.appendingPathComponent("openclaw-install-owner.json"))),
              marker.schemaVersion == 1, marker.owner == "macos-app"
        else { return cli }
        let runtime = BundledRuntime(root: stateDirectory
            .appendingPathComponent("runtime/\(package.deletingLastPathComponent().lastPathComponent)"))
        let entrypoint = runtime.packageRoot.appendingPathComponent(release.lastPathComponent)
        guard FileManager.default.fileExists(atPath: entrypoint.path),
              FileManager.default.fileExists(atPath: runtime.sqliteLibrary.path)
        else { return cli }
        return .init(
            prefix: cli.prefix.dropLast() + [entrypoint.path],
            sqliteLibrary: runtime.sqliteLibrary.path,
            environment: cli.environment,
            usesGeneratedEnvironment: cli.usesGeneratedEnvironment,
            hadRuntimePin: cli.hadRuntimePin,
            isInferredLegacyInstall: cli.isInferredLegacyInstall,
            serviceAuthority: cli.serviceAuthority)
    }

    static func resolve(stored: String?, bundled: Bool, serviceExists: Bool) -> Self {
        guard bundled, !serviceExists else { return .service }
        if let stored, let hosting = Self(rawValue: stored) { return hosting }
        return .app
    }
}

struct GatewayHostingError: LocalizedError {
    let message: String
    var errorDescription: String? {
        self.message
    }
}
