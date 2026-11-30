import Foundation
import Testing
@testable import OpenClaw

@MainActor
struct StaleGatewayServiceReplacementTests {
    private final class Recorder {
        var steps: [String] = []
        var stateSchema: Int? = 36
    }

    private func replacement(
        _ recorder: Recorder,
        stopError: String? = nil,
        unloadedByThisStop: Bool = true,
        wasRunning: Bool = true,
        installError: String? = nil,
        acceptsState: (() -> Bool)? = nil) -> StaleGatewayServiceReplacement
    {
        StaleGatewayServiceReplacement(
            stop: { recorder.steps.append("stop")
                if let stopError { throw GatewayHostingError(message: stopError) }
                return .init(ok: true, unloadedByThisStop: unloadedByThisStop, wasRunning: wasRunning)
            },
            restore: { recorder.steps.append("restore") },
            install: { recorder.steps.append("install")
                return installError
            },
            canRestore: {
                recorder.steps.append("check compatibility")
                return acceptsState?() ?? (recorder.stateSchema == 36)
            },
            credentialTarget: .init(
                entrypoint: "/stale/openclaw.mjs",
                registrationHome: URL(fileURLWithPath: "/fixture"),
                definition: "captured"))
    }

    @Test func `credentials are prepared after the stale service stops and before this build installs`() async throws {
        let recorder = Recorder()
        try await self.replacement(recorder).run {
            recorder.steps.append("credentials for \($0.entrypoint)")
        }
        #expect(recorder.steps == ["stop", "credentials for /stale/openclaw.mjs", "install"])
    }

    @Test(arguments: [true, false], [true, false])
    func `preparation failure restores only a running service that this stop unloaded`(
        unloaded: Bool, wasRunning: Bool) async throws
    {
        let recorder = Recorder()
        await #expect(throws: GatewayHostingError.self) {
            try await self.replacement(recorder, unloadedByThisStop: unloaded, wasRunning: wasRunning).run { _ in
                recorder.steps.append("credentials")
                throw GatewayHostingError(message: "synthetic preparation failure")
            }
        }
        let recovery = unloaded && wasRunning ? ["check compatibility", "restore"] : []
        #expect(recorder.steps == ["stop", "credentials"] + recovery)
    }

    @Test func `a refused replacement install fails startup without ordinary recovery`() async throws {
        let recorder = Recorder()
        do {
            try await self.replacement(recorder, installError: "unknown option").run { _ in
                recorder.steps.append("credentials")
            }
            Issue.record("The refused install was reported as successful")
        } catch let error as StaleGatewayServiceReplacement.ServiceFailure {
            #expect(error.detail == "unknown option")
            #expect(error.localizedDescription.contains("openclaw gateway status"))
            #expect(!error.localizedDescription.contains("unknown option"))
        }
        #expect(recorder.steps == ["stop", "credentials", "install"])
    }

    @Test func `a service refusal from Doctor never checks compatibility or restores`() async throws {
        let recorder = Recorder()
        let refusal = StaleGatewayServiceReplacement.ServiceFailure(detail: "service custody changed")
        do {
            try await self.replacement(recorder).run { _ in
                recorder.steps.append("Doctor")
                throw refusal
            }
            Issue.record("The Doctor refusal was lost")
        } catch let error as StaleGatewayServiceReplacement.ServiceFailure {
            #expect(error.detail == refusal.detail)
        }
        #expect(recorder.steps == ["stop", "Doctor"])
    }

    @Test(arguments: [41, nil] as [Int?])
    func `failed preparation leaves the service stopped if compatibility is lost or unknown`(
        schemaAfterPreparation: Int?) async throws
    {
        let recorder = Recorder()
        let message = "Invalid client identity requires explicit repair; startup preserved it."
        do {
            _ = try await self.replacement(recorder).run { _ in
                recorder.stateSchema = schemaAfterPreparation
                recorder.steps.append("credentials")
                throw GatewayHostingError(message: message)
            }
            Issue.record("The credential failure was lost")
        } catch let error as GatewayHostingError {
            #expect(error.message == message)
        }
        #expect(recorder.steps == ["stop", "credentials", "check compatibility"])
    }

    @Test func `an unsettled Doctor never starts another service`() async throws {
        let recorder = Recorder()
        await #expect(throws: CLIInstaller.DoctorProcessesUnsettled.self) {
            _ = try await self.replacement(recorder).run { _ in
                throw CLIInstaller.DoctorProcessesUnsettled(message: "timeout")
            }
        }
        #expect(recorder.steps == ["stop"])
    }

    enum WrapperFixture: CaseIterable {
        case current, legacy, redirectsState

        var contents: String {
            let header = "# Generated by OpenClaw. Do not edit while the gateway service is installed."
            let invalid = "Invalid LaunchAgent environment file; run openclaw gateway install --force " +
                "to repair the service."
            let current = """
            #!/bin/sh
            set -eu
            invalid_env() {
              echo "\(invalid)" >&2
              exit 78
            }
            [ "$#" -ge 2 ] || invalid_env
            env_file="$1"
            shift
            [ -f "$env_file" ] && [ -r "$env_file" ] || invalid_env
            IFS= read -r env_header < "$env_file" || invalid_env
            [ "$env_header" = '\(header)' ] || invalid_env
            . "$env_file"
            exec "$@"

            """
            switch self {
            case .current: return current
            case .legacy: return """
                #!/bin/sh
                set -eu
                env_file="$1"
                shift
                if [ -f "$env_file" ]; then
                  . "$env_file"
                fi
                exec "$@"

                """
            case .redirectsState: return current.replacingOccurrences(
                    of: ". \"$env_file\"\n", with: ". \"$env_file\"\nexport OPENCLAW_STATE_DIR=\"$HOME/other-state\"\n")
            }
        }
    }

    private func makeRuntime(in home: URL, build: String) throws -> BundledRuntime {
        let runtime = BundledRuntime(root: AppProfile.current.stateDirectoryURL(homeDirectory: home)
            .appendingPathComponent("runtime/\(build)"))
        try makeExecutableForTests(at: runtime.bun)
        try FileManager.default.createDirectory(at: runtime.packageRoot, withIntermediateDirectories: true)
        try Data().write(to: runtime.packageRoot.appendingPathComponent("openclaw.mjs"))
        return runtime
    }

    @Test(arguments: WrapperFixture.allCases)
    func `replacement and rollback identify the executable and exact wrapper before using the CLI`(
        wrapper: WrapperFixture) async throws
    {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let config = home.appendingPathComponent("openclaw.json")
        let selectors = ["HOME": home.path, "OPENCLAW_STATE_DIR": home.path, "OPENCLAW_CONFIG_PATH": config.path]
        let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: .current)
        try FileManager.default.createDirectory(
            at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
        let artifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(directory: home, profile: .current)
        let previous = try self.makeRuntime(in: home, build: "old-build")
        let candidate = BundledRuntime(root: previous.root.deletingLastPathComponent()
            .appendingPathComponent("candidate"))
        let direct = previous.cliCommand + ["gateway"]
        let wrapped = [artifacts.wrapper.path, artifacts.environment.path] + direct
        let operatorWrapper = home.appendingPathComponent("operator-wrapper.sh")
        try Data("#!/bin/sh\nexport OPENCLAW_STATE_DIR=\"$HOME/other-state\"\nexec bun \"$@\"\n".utf8)
            .write(to: operatorWrapper)
        try Data(wrapper.contents.utf8).write(to: artifacts.wrapper)
        let exports = """
        # Generated by OpenClaw. Do not edit while the gateway service is installed.
        export OPENCLAW_STATE_DIR='\(home.path)'

        """
        try Data(exports.utf8).write(to: artifacts.environment)
        for wrapper in [operatorWrapper, artifacts.wrapper] {
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: wrapper.path)
        }
        try await TestIsolation.withIsolatedState(
            launchAgentHomeDirectory: home, env: ["OPENCLAW_CONFIG_PATH": config.path])
        {
            for arguments in [direct, wrapped, ["/bin/sh"] + wrapped] {
                let cases: [(String?, Bool)] = [
                    (nil, true), (arguments.first, true), (operatorWrapper.path, false),
                    (previous.bun.path, arguments == direct), ("/bin/sh", arguments.first == "/bin/sh"),
                ]
                for (program, matchesArguments) in cases {
                    var definition: [String: Any] = [
                        "Label": AppProfile.current.gatewayLaunchAgentLabel,
                        "ProgramArguments": arguments, "EnvironmentVariables": selectors, "WorkingDirectory": home.path,
                    ]
                    definition["Program"] = program
                    try PropertyListSerialization.data(fromPropertyList: definition, format: .xml, options: 0)
                        .write(to: plist)
                    let captured = try #require(GatewayLaunchAgentManager.captureServiceCLI(
                        plist: plist, environmentFile: artifacts.environment, environmentWrapper: artifacts.wrapper))
                    let replacement = StaleGatewayServiceReplacement.replacing(
                        captured, with: candidate, allowUnconfigured: false)
                    let target = StaleGatewayServiceReplacement.capturedAdmissionService(for: captured)
                    let admission = target.flatMap { _, snapshot, installed in
                        StaleGatewayServiceReplacement.admissionEnvironment(
                            service: snapshot,
                            package: installed.packageRoot.path,
                            version: "2026.11.5")
                    }
                    let expected = matchesArguments && (arguments == direct || wrapper != .redirectsState)
                    #expect((replacement != nil) == expected)
                    #expect((admission != nil) == expected)
                }
            }
        }
    }

    @Test func `replacement and admission require the same physical Bun and package installation`() async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let files = FileManager.default
        let previous = try self.makeRuntime(in: home, build: "old-build")
        let sibling = try self.makeRuntime(in: home, build: "other-build")
        let external = try self.makeRuntime(in: home.appendingPathComponent("other-home"), build: "old-build")
        let cli = previous.packageRoot.appendingPathComponent("dist/entry.js")
        try files.createDirectory(at: cli.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data().write(to: cli)
        try files.createDirectory(
            at: previous.serviceBun.deletingLastPathComponent(), withIntermediateDirectories: true)
        try files.copyItem(at: previous.bun, to: previous.serviceBun)
        let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: .current)
        try files.createDirectory(at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
        let artifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(directory: home, profile: .current)
        let config = home.appendingPathComponent("openclaw.json").path
        try await TestIsolation.withIsolatedState(
            launchAgentHomeDirectory: home, env: ["OPENCLAW_CONFIG_PATH": config])
        {
            @discardableResult
            func check(_ bun: URL, _ entry: URL, accepted: Bool, sourceLocation: SourceLocation = #_sourceLocation)
                throws -> GatewayLaunchAgentManager.InstalledServiceCLI
            {
                let definition: [String: Any] = [
                    "Label": AppProfile.current.gatewayLaunchAgentLabel,
                    "ProgramArguments": [bun.path, "--no-install", entry.path, "gateway"],
                ]
                try PropertyListSerialization.data(fromPropertyList: definition, format: .xml, options: 0)
                    .write(to: plist)
                let captured = try #require(GatewayLaunchAgentManager.captureServiceCLI(
                    plist: plist, environmentFile: artifacts.environment, environmentWrapper: artifacts.wrapper))
                let replacement = StaleGatewayServiceReplacement.replacing(
                    captured, with: sibling, allowUnconfigured: false)
                let admission = StaleGatewayServiceReplacement.capturedAdmissionService(for: captured)
                #expect((replacement != nil) == accepted, sourceLocation: sourceLocation)
                #expect((admission != nil) == accepted, sourceLocation: sourceLocation)
                return captured
            }

            try check(previous.bun, cli, accepted: true)
            try check(sibling.bun, cli, accepted: false)
            let externalCLI = external.packageRoot.appendingPathComponent("openclaw.mjs")
            try check(previous.bun, externalCLI, accepted: false)
            try check(external.bun, externalCLI, accepted: false)
            let stable = try check(previous.serviceBun, cli, accepted: true)
            try Data("different executable".utf8).write(to: previous.serviceBun)
            #expect(StaleGatewayServiceReplacement.previousInstallationError(for: stable, home: home) != nil)
            #expect(StaleGatewayServiceReplacement.replacing(stable, with: sibling, allowUnconfigured: false) == nil)
            #expect(StaleGatewayServiceReplacement.capturedAdmissionService(for: stable) == nil)

            try files.removeItem(at: previous.serviceBun)
            try files.createSymbolicLink(at: previous.serviceBun, withDestinationURL: external.bun)
            try check(previous.serviceBun, cli, accepted: false)
            try files.removeItem(at: previous.bun)
            try files.createSymbolicLink(at: previous.bun, withDestinationURL: sibling.bun)
            try check(previous.bun, cli, accepted: false)
            try files.removeItem(at: previous.bun)
            try files.copyItem(at: sibling.bun, to: previous.bun)
            try files.removeItem(at: cli)
            try files.createSymbolicLink(at: cli, withDestinationURL: externalCLI)
            try check(previous.bun, cli, accepted: false)

            try files.removeItem(at: previous.root)
            try files.createSymbolicLink(at: previous.root, withDestinationURL: sibling.root)
            try check(previous.bun, previous.packageRoot.appendingPathComponent("openclaw.mjs"), accepted: false)
        }
    }

    private func admission(_ environment: [String: String], cwd: URL) -> [String: String]? {
        let service = LaunchAgentPlistSnapshot(
            programArguments: ["/bin/bun", "/old/openclaw.mjs", "gateway"],
            environment: environment,
            workingDirectory: cwd.path,
            stdoutPath: nil,
            stderrPath: nil,
            port: nil,
            bind: nil,
            token: nil,
            password: nil)
        return StaleGatewayServiceReplacement.admissionEnvironment(
            service: service, package: "/old", version: "2026.11.5")
    }

    @Test func `admission reads the stopped service's state and config`() throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let state = home.appendingPathComponent("state").path
        let config = home.appendingPathComponent("config.json").path
        let env = try #require(self.admission([
            "HOME": home.path, "OPENCLAW_STATE_DIR": state, "OPENCLAW_CONFIG_PATH": config, "OPENCLAW_PROFILE": "work",
            "OPENCLAW_UPDATE_IN_PROGRESS": "1", "OPENCLAW_REPLACING_GATEWAY_SERVICE_ENTRYPOINT": "/old",
            "OPENCLAW_REPLACING_GATEWAY_SERVICE_DEFINITION": "inherited",
        ], cwd: home))
        #expect(env["OPENCLAW_STATE_DIR"] == state)
        #expect(env["OPENCLAW_CONFIG_PATH"] == config)
        #expect(env["OPENCLAW_PROFILE"] == "work")
        #expect(env["OPENCLAW_UPDATE_IN_PROGRESS"] == nil)
        #expect(env["OPENCLAW_REPLACING_GATEWAY_SERVICE_ENTRYPOINT"] == nil)
        #expect(env["OPENCLAW_REPLACING_GATEWAY_SERVICE_DEFINITION"] == nil)
    }

    @Test(arguments: [".env", ".openclaw/.env", ".config/openclaw/gateway.env"])
    func `restore cannot rely on update admission when Gateway loads dotenv`(source: String) throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let file = home.appendingPathComponent(source)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let state = home.appendingPathComponent(".openclaw").path
        let config = home.appendingPathComponent("authored.json").path
        var service = ["HOME": home.path]
        let selectors = "OPENCLAW_STATE_DIR=\(home.path)/selected\nOPENCLAW_CONFIG_PATH=\(home.path)/selected.json\n"
        try Data(selectors.utf8).write(to: file)
        #expect(self.admission(service, cwd: home) == nil)
        service["OPENCLAW_STATE_DIR"] = state
        #expect(self.admission(service, cwd: home) == nil)
        service["OPENCLAW_CONFIG_PATH"] = config
        #expect(self.admission(service, cwd: home) == nil)
        try FileManager.default.removeItem(at: file)
        #expect(self.admission(service, cwd: home) != nil)
        service.removeValue(forKey: "OPENCLAW_STATE_DIR")
        #expect(self.admission(service, cwd: home) == nil)
    }

    @Test(arguments: [
        ".env.local",
        ".env.development",
        ".env.development.local",
        ".env.production",
        ".env.production.local",
        ".env.test",
        ".env.test.local",
    ])
    func `a container selected by Bun dotenv cannot authorize a local restore`(source: String) async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let service = [
            "HOME": home.path,
            "OPENCLAW_STATE_DIR": home.appendingPathComponent("state").path,
            "OPENCLAW_CONFIG_PATH": home.appendingPathComponent("config.json").path,
        ]
        let file = home.appendingPathComponent(source)
        try Data("OPENCLAW_CONTAINER=review-fixture-only\n".utf8).write(to: file)
        let recorder = Recorder()
        let replacement = self.replacement(recorder, acceptsState: { self.admission(service, cwd: home) != nil })
        let message = "Invalid client identity requires explicit repair; startup preserved it."
        do {
            _ = try await replacement.run { _ in throw GatewayHostingError(message: message) }
            Issue.record("The credential failure was lost")
        } catch let error as GatewayHostingError {
            #expect(error.message == message)
        }
        #expect(recorder.steps == ["stop", "check compatibility"])
        try FileManager.default.removeItem(at: file)
        #expect(self.admission(service, cwd: home) != nil)
    }

    @Test func `restoration needs the previous build's explicit schema admission`() {
        func admits(_ output: String, version: String = "2026.11.5") -> Bool {
            StaleGatewayServiceReplacement.admitsRestore(
                .init(stdout: output, stderr: "", exitCode: 0, timedOut: false, success: true),
                version: version)
        }
        let accepted = """
        {"protocol":1,"verdict":"admit","reasons":[],"warnings":[],
        "facts":{"candidateVersion":"2026.11.5","installedVersion":"2026.11.5",
        "checks":[{"name":"config","status":"ok"},{"name":"database-schema","status":"ok"}]}}
        """
        #expect(admits(accepted))
        #expect(!admits(accepted, version: "2026.11.4"))
        #expect(!admits(accepted.replacingOccurrences(of: "database-schema", with: "node-runtime")))
        #expect(!admits(accepted.replacingOccurrences(of: "admit", with: "refuse")))
        let projected = accepted.replacingOccurrences(
            of: #""config","status":"ok""#, with: #""config","status":"warn""#)
        #expect(!admits(projected))
        #expect(!admits(""))
    }

    @Test(arguments: [
        (AppState.ConnectionMode.local, false, false, true),
        (.local, true, false, true),
        (.local, false, true, false),
        (.remote, true, false, true),
        (.remote, false, false, false),
        (.remote, true, true, false),
        (.unconfigured, true, false, false),
    ])
    func `detection replaces only active local Gateways`(
        mode: AppState.ConnectionMode, hostsLocalGateway: Bool, paused: Bool, expected: Bool)
    {
        #expect(StaleGatewayServiceReplacement.admits(
            connectionMode: mode,
            hostsLocalGateway: hostsLocalGateway,
            isPaused: paused,
            launchAgentUsesManagedCLI: true,
            gatewayUpdateChannel: nil,
            installPolicy: nil,
            launchAgentWriteDisabled: false) == expected)
    }

    @Test(arguments: [AppState.ConnectionMode.local, .remote])
    func `detection keeps operator-selected Gateway versions`(mode: AppState.ConnectionMode) {
        func admits(channel: String? = nil, policy: String? = nil) -> Bool {
            StaleGatewayServiceReplacement.admits(
                connectionMode: mode,
                hostsLocalGateway: true,
                isPaused: false,
                launchAgentUsesManagedCLI: true,
                gatewayUpdateChannel: channel,
                installPolicy: policy,
                launchAgentWriteDisabled: false)
        }
        #expect(admits())
        #expect(admits(channel: "beta", policy: "exact"))
        #expect(!admits(channel: "extended-stable"))
        #expect(!admits(policy: "beta"))
        #expect(!admits(policy: "stable"))
    }

    @Test(arguments: [AppState.ConnectionMode.local, .remote])
    func `detection preserves unmanaged services and disabled service writes`(mode: AppState.ConnectionMode) {
        for (managed, writeDisabled) in [(false, false), (true, true)] {
            #expect(!StaleGatewayServiceReplacement.admits(
                connectionMode: mode,
                hostsLocalGateway: true,
                isPaused: false,
                launchAgentUsesManagedCLI: managed,
                gatewayUpdateChannel: nil,
                installPolicy: nil,
                launchAgentWriteDisabled: writeDisabled))
        }
    }

    @Test func `a refused stop never runs credential preparation`() async throws {
        let recorder = Recorder()
        await #expect(throws: GatewayHostingError.self) {
            _ = try await self.replacement(recorder, stopError: "stop refused").run { _ in
                recorder.steps.append("credentials")
            }
        }
        #expect(recorder.steps == ["stop"])
    }
}
