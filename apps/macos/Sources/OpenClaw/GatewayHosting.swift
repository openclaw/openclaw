import Foundation

enum GatewayHosting: String, Sendable {
    case app
    case service

    static let defaultsKey = "gatewayHosting"

    static let servicePathsRequired =
        "Background hosting requires the profile’s standard config and state directory. " +
        "Use app hosting for alternate paths, or move the Gateway settings into the standard config."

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
        guard let cli = hasService ? installedCLI : retainedCLI else {
            return !hasService && !hasRetainedMetadata
        }
        guard let executable = cli.prefix.first, URL(fileURLWithPath: executable).lastPathComponent == "bun",
              self.usesSeededGateway(
                  hasService: true, installedCLI: cli, hasCurrentSeed: false, stateDirectory: stateDirectory)
        else { return false }
        return GatewayLaunchAgentManager.bundledRuntimeReplacementError(
            appManaged: true, installedRuntimePath: executable, stateDirectory: stateDirectory) == nil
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
