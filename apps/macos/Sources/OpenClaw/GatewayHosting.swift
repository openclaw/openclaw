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
        return cli?.usesBundledPackage(stateDirectory: stateDirectory) == true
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
              GatewayLaunchAgentManager.bundledRuntimeReplacementError(
                  appManaged: true, installedRuntimePath: cli.prefix.last, stateDirectory: stateDirectory) == nil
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

struct GatewayHostingError: LocalizedError, Sendable, Equatable {
    enum Reason: Sendable { case runtimeSelectionChanged }

    let message: String
    let reason: Reason?

    init(message: String, reason: Reason? = nil) {
        self.message = message
        self.reason = reason
    }

    init(_ error: any Error) {
        self = error as? Self ?? Self(message: error.localizedDescription)
    }

    static func isRuntimeSelectionChanged(_ error: any Error) -> Bool {
        (error as? Self)?.reason == .runtimeSelectionChanged
    }

    var errorDescription: String? {
        self.message
    }
}
