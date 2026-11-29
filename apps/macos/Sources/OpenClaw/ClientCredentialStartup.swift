import Foundation
import OpenClawNativeState

@MainActor
enum ClientCredentialStartup {
    typealias CommandRunner = @Sendable ([String], String, [String: String]) async -> ShellExecutor.ShellResult

    /// Run the app's matching migration owner before native credential admission.
    /// The selected Gateway may still use an older runtime; PATH is not an update authority.
    static func prepare(
        executionRoot: URL,
        configURL: URL,
        bundle: Bundle = .main,
        profile: AppProfile = .current,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        runCommand: CommandRunner = { command, cwd, environment in
            await ShellExecutor.runDetailed(
                command: command,
                cwd: cwd,
                env: environment,
                timeout: CLIInstaller.managedUpdateTimeout)
        }) async throws
    {
        try await prepareRoot(executionRoot, configURL: configURL, bundle: bundle, profile: profile, environment: environment, runCommand: runCommand)
    }

    /// Prepare both the execution root and, when they differ, an independent identity root
    /// that holds a positive-schema shared state file. Version-zero native sources remain
    /// handled by the existing native import owner and are not sent to the CLI here.
    static func prepare(
        executionRoot: URL,
        identityRoot: URL,
        configURL: URL,
        bundle: Bundle = .main,
        profile: AppProfile = .current,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        runCommand: CommandRunner = { command, cwd, environment in
            await ShellExecutor.runDetailed(
                command: command,
                cwd: cwd,
                env: environment,
                timeout: CLIInstaller.managedUpdateTimeout)
        }) async throws
    {
        try await prepareRoot(executionRoot, configURL: configURL, bundle: bundle, profile: profile, environment: environment, runCommand: runCommand)
        guard try OpenClawClientCredentialStore.canonicalPath(identityRoot) !=
            OpenClawClientCredentialStore.canonicalPath(executionRoot) else { return }
        guard try SharedStateHeader.sharedStateSchemaVersion(root: identityRoot) > 0 else { return }
        try await prepareRoot(identityRoot, configURL: configURL, bundle: bundle, profile: profile, environment: environment, runCommand: runCommand)
    }

    private static func prepareRoot(
        _ root: URL,
        configURL: URL,
        bundle: Bundle,
        profile: AppProfile,
        environment: [String: String],
        runCommand: CommandRunner) async throws
    {
        try Task.checkCancellation()
        let runtime = try BundledRuntime.resolve(bundle: bundle)
        var childEnvironment = environment.merging(runtime.environment) { _, bundled in bundled }
        childEnvironment["OPENCLAW_PROFILE"] = profile.name ?? "default"
        childEnvironment["OPENCLAW_STATE_DIR"] = root.path
        childEnvironment["OPENCLAW_CONFIG_PATH"] = configURL.path
        let command = profile.localCLICommand(
            prefix: runtime.cliCommand,
            arguments: ["doctor", "--client-credentials", "--fix", "--non-interactive"])
        let result = await runCommand(command, runtime.packageRoot.path, childEnvironment)
        try Task.checkCancellation()
        guard result.success, !result.timedOut, result.exitCode == 0 else {
            let detail = [result.preflightError, result.stderr, result.errorMessage]
                .compactMap { $0?.nonEmpty }.first ?? "Credential preparation did not complete."
            if !result.timedOut, let mismatch = NewerStateSchemaError(diagnostic: detail) {
                throw mismatch
            }
            throw OpenClawNativeStateError("Could not prepare local client credentials. " + detail.suffix(4000))
        }
    }
}

/// Read-only inspection of the SQLite header at `<root>/state/openclaw.sqlite` to classify
/// whether an independent identity root holds a positive-schema shared state file that
/// must be prepared by the canonical CLI migration owner before native admission.
enum SharedStateHeader {
    static func sharedStateSchemaVersion(root: URL) throws -> Int {
        let databaseURL = root.appendingPathComponent("state", isDirectory: true)
            .appendingPathComponent("openclaw.sqlite")
        guard FileManager.default.fileExists(atPath: databaseURL.path) else { return 0 }
        let file = try FileHandle(forReadingFrom: databaseURL)
        defer { try? file.close() }
        guard let header = try file.read(upToCount: 100), header.count >= 64,
              header.prefix(16) == Data("SQLite format 3\0".utf8)
        else { return 0 }
        // user_version is a big-endian 32-bit integer at header offset 60–63.
        let version = (Int(header[60]) << 24) | (Int(header[61]) << 16) | (Int(header[62]) << 8) | Int(header[63])
        return version
    }
}
