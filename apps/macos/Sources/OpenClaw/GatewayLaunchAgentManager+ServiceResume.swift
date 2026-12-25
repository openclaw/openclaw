import Foundation

extension GatewayLaunchAgentManager {
    static let resumeCommandKey = "gatewayNodeResumeCommand"

    private struct ResumeCommand: Codable {
        let prefix: [String]
        let sqliteLibrary: String?
        let usesGeneratedEnvironment: Bool?
        let hadRuntimePin: Bool?
        let isInferredLegacyInstall: Bool?
        let sourcePrefix: [String]?
    }

    static func resumeData(for cli: InstalledServiceCLI) throws -> Data {
        try JSONEncoder().encode(ResumeCommand(
            prefix: cli.prefix,
            sqliteLibrary: cli.sqliteLibrary,
            usesGeneratedEnvironment: cli.usesGeneratedEnvironment,
            hadRuntimePin: cli.hadRuntimePin,
            isInferredLegacyInstall: cli.isInferredLegacyInstall ? true : nil,
            sourcePrefix: cli.sourcePrefix))
    }

    static func resumeCLI(
        from data: Data,
        stateDirectory: URL,
        profile: AppProfile = .current) throws -> InstalledServiceCLI
    {
        try self.resumedServiceCLI(
            self.retainedServiceIntent(from: data, stateDirectory: stateDirectory, profile: profile),
            stateDirectory: stateDirectory,
            profile: profile)
    }

    static func retainedServiceIntent(
        from data: Data,
        stateDirectory: URL,
        profile: AppProfile = .current) throws -> InstalledServiceCLI
    {
        let command = try JSONDecoder().decode(ResumeCommand.self, from: data)
        guard let entry = self.serviceCLIEntrypoint(command.prefix),
              self.isWithinState(entry.path, stateDirectory: stateDirectory)
        else {
            throw GatewayHostingError(
                message: "The retained Gateway command is invalid; repair its managed installation.")
        }
        var environment = try command.usesGeneratedEnvironment == true
            ? self.retainedServiceEnvironment(stateDirectory: stateDirectory, profile: profile) : [:]
        environment["OPENCLAW_SQLITE_LIBRARY"] = command.sqliteLibrary
        let slot = stateDirectory.appendingPathComponent("git-install/openclaw/openclaw.mjs")
        let selectsRelease = command.sourcePrefix?.last == slot.path
        var prefix = command.prefix
        if selectsRelease, let package = self.selectedReleasePackage(stateDirectory: stateDirectory) {
            prefix[prefix.count - 1] = package.appendingPathComponent("openclaw.mjs").path
        }
        let cli = InstalledServiceCLI(
            prefix: prefix,
            sqliteLibrary: command.sqliteLibrary,
            environment: environment,
            usesGeneratedEnvironment: command.usesGeneratedEnvironment == true,
            hadRuntimePin: command.hadRuntimePin == true,
            isInferredLegacyInstall: command.isInferredLegacyInstall == true,
            sourcePrefix: command.sourcePrefix,
            selectsRelease: selectsRelease)
        if let error = self.serviceCommandPathError(for: cli) { throw GatewayHostingError(message: error) }
        return cli
    }

    static func updatedBundledResumeCLI(
        _ cli: InstalledServiceCLI,
        runtime: BundledRuntime,
        stateDirectory: URL) throws -> InstalledServiceCLI
    {
        if let error = self.bundledRuntimeReplacementError(
            appManaged: true, installedRuntimePath: cli.prefix.first, stateDirectory: stateDirectory)
        {
            throw GatewayHostingError(message: error)
        }
        guard cli.prefix.first.map({ URL(fileURLWithPath: $0).lastPathComponent }) == "bun" else {
            throw GatewayHostingError(
                message: "The retained Gateway uses Node; update it through its existing installation.")
        }
        if cli.selectsRelease { return cli }
        var environment = cli.environment
        environment["OPENCLAW_SQLITE_LIBRARY"] = runtime.sqliteLibrary.path
        // Resume reinstalls the new build on the stable service Bun, like an active-service update.
        return InstalledServiceCLI(
            prefix: [runtime.serviceBun.path] + runtime.cliCommand.dropFirst(),
            sqliteLibrary: runtime.sqliteLibrary.path,
            environment: environment,
            usesGeneratedEnvironment: cli.usesGeneratedEnvironment,
            hadRuntimePin: cli.hadRuntimePin,
            serviceAuthority: cli.serviceAuthority)
    }

    static func isWithinState(_ path: String, stateDirectory: URL) -> Bool {
        let url = URL(fileURLWithPath: path)
        return url.standardizedFileURL.path.hasPrefix(stateDirectory.standardizedFileURL.path + "/") &&
            url.resolvingSymlinksInPath().path.hasPrefix(stateDirectory.resolvingSymlinksInPath().path + "/")
    }

    static func isManagedNode(_ executable: String, stateDirectory: URL) -> Bool {
        let url = URL(fileURLWithPath: executable)
        guard executable.hasPrefix("/"), url.lastPathComponent == "node" else { return false }
        func owned(_ node: URL, root: URL) -> Bool {
            let tools = root.appendingPathComponent("tools").standardizedFileURL.path + "/"
            let path = node.standardizedFileURL.path
            guard path.hasPrefix(tools) else { return false }
            let parts = path.dropFirst(tools.count).split(separator: "/")
            return parts.count == 3 && (parts[0] == "node" || parts[0].hasPrefix("node-")) &&
                parts[1] == "bin" && parts[2] == "node"
        }
        return owned(url, root: stateDirectory) && owned(
            url.resolvingSymlinksInPath(), root: stateDirectory.resolvingSymlinksInPath())
    }
}
