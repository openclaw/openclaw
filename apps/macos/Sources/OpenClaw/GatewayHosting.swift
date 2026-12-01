import Foundation

enum GatewayHosting: String, Sendable {
    case app
    case service

    static let defaultsKey = "gatewayHosting"

    static let servicePathsRequired =
        "Background hosting requires the profile’s standard config and state directory. " +
        "Relaunch without OPENCLAW_CONFIG_PATH and OPENCLAW_STATE_DIR to manage the service. " +
        "To connect to an independently managed Gateway, add it in the Gateways tab."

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

    static var usesAlternateAppPaths: Bool {
        BundledRuntime.isBundledApp && !OpenClawPaths.current.usesServicePaths(for: .current)
    }

    static func configured(hasRetainedService: Bool = false) -> Self {
        if hasRetainedService || AppDefaults.standard
            .object(forKey: GatewayLaunchAgentManager.resumeCommandKey) != nil
        {
            return .service
        }
        return self.resolve(
            stored: AppDefaults.standard.string(forKey: self.defaultsKey),
            bundled: BundledRuntime.isBundledApp,
            serviceExists: GatewayLaunchAgentManager.launchdProgramArguments()?.isEmpty != true)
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
