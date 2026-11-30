import Foundation
import OpenClawKit
import OpenClawNativeState

@MainActor
enum ClientCredentialStartup {
    typealias CommandRunner = @Sendable ([String], String, [String: String]) async -> ShellExecutor.ShellResult

    static func admitAppRoots(identityRoot: URL, executionRoot: URL) async throws {
        do {
            try DeviceCredentialAccess.prepareAppRoots(identityRoot: identityRoot, executionRoot: executionRoot)
        } catch let source as VersionedCredentialSource {
            let identity = try OpenClawClientCredentialStore.canonicalPath(identityRoot)
            let database = URL(fileURLWithPath: identity).appendingPathComponent("state/openclaw.sqlite")
            guard BundledRuntime.isBundledApp, source.databaseURL.path == database.path,
                  try identity != OpenClawClientCredentialStore.canonicalPath(executionRoot) else { throw source }
            // Native custody has unwound. Doctor verifies shared ownership before migrating this root.
            try await self.prepare(
                root: identityRoot,
                configURL: identityRoot.appendingPathComponent("openclaw.json"),
                legacyIdentity: true)
            try DeviceCredentialAccess.prepareAppRoots(identityRoot: identityRoot, executionRoot: executionRoot)
        }
    }

    /// Run the app's matching migration owner before native credential admission.
    /// The selected Gateway may still use an older runtime; PATH is not an update authority.
    static func prepare(
        root: URL,
        configURL: URL,
        legacyIdentity: Bool = false,
        bundle: Bundle = .main,
        profile: AppProfile = .current,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        replacingService: StaleGatewayServiceReplacement.CredentialTarget? = nil,
        runCommand: CommandRunner = { command, cwd, environment in
            await ShellExecutor.runDetailed(
                command: command,
                cwd: cwd,
                env: environment,
                timeout: CLIInstaller.managedUpdateTimeout)
        }) async throws
    {
        try Task.checkCancellation()
        let runtime = try BundledRuntime.resolve(bundle: bundle)
        var childEnvironment = environment.merging(runtime.environment) { _, bundled in bundled }
        childEnvironment["OPENCLAW_PROFILE"] = profile.name ?? "default"
        childEnvironment["OPENCLAW_STATE_DIR"] = root.path
        childEnvironment["OPENCLAW_CONFIG_PATH"] = configURL.path
        childEnvironment["OPENCLAW_REPLACING_GATEWAY_SERVICE_ENTRYPOINT"] = replacingService?.entrypoint
        childEnvironment["OPENCLAW_REPLACING_GATEWAY_SERVICE_DEFINITION"] = replacingService?.definition
        if let replacingService {
            profile.pinLocalCLIExecution(in: &childEnvironment, registrationHome: replacingService.registrationHome)
        } else if legacyIdentity {
            AppProfile.bypassCLIContainer(in: &childEnvironment)
        }
        let command = profile.localCLICommand(
            prefix: runtime.cliCommand,
            arguments: ["doctor", "--client-credentials"] + (legacyIdentity ? ["macos-identity"] : []) +
                ["--fix", "--non-interactive"])
        let result = await runCommand(command, runtime.packageRoot.path, childEnvironment)
        try Task.checkCancellation()
        guard result.success, !result.timedOut, result.exitCode == 0 else {
            let detail = [result.preflightError, result.stderr, result.errorMessage]
                .compactMap { $0?.nonEmpty }.first ?? "Credential preparation did not complete."
            let message = "Could not prepare local client credentials. " + detail.suffix(4000)
            if replacingService != nil, self.doctorMayBeUnsettled(result) {
                throw CLIInstaller.DoctorProcessesUnsettled(message: message)
            }
            if replacingService != nil, result.exitCode == Int(EX_TEMPFAIL) {
                throw StaleGatewayServiceReplacement.ServiceFailure(detail: detail)
            }
            if !result.timedOut, let mismatch = NewerStateSchemaError(diagnostic: detail) {
                throw mismatch
            }
            throw OpenClawNativeStateError(message)
        }
    }

    private static func doctorMayBeUnsettled(_ result: ShellExecutor.ShellResult) -> Bool {
        guard let code = result.exitCode, !result.timedOut, !result.signaled else { return true }
        return [SIGHUP, SIGINT, SIGTERM].contains { code == 128 + Int($0) }
    }
}
