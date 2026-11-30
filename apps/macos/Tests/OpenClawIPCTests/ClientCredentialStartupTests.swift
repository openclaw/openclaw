import Darwin
import Foundation
import OpenClawNativeState
import os
import Testing
@testable import OpenClaw

@MainActor
struct ClientCredentialStartupTests {
    private static let newerSchemaDiagnostic =
        "OpenClaw state database /fixture/state/openclaw.sqlite uses newer schema version 40; " +
        "this build supports 36."

    @Test func `startup detection refuses an unverifiable existing Gateway registration`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let files = FileManager.default
        let profile = AppProfile.current
        let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: fixture.root, profile: profile)
        try files.createDirectory(at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: fixture.configURL)
        try await TestIsolation.withIsolatedState(
            launchAgentHomeDirectory: fixture.root,
            env: ["OPENCLAW_STATE_DIR": fixture.executionRoot.path, "OPENCLAW_CONFIG_PATH": fixture.configURL.path],
            defaults: [cliInstallPolicyKey: "exact", connectionModeKey: nil, pauseDefaultsKey: nil])
        {
            let app = AppStateStore.shared
            let mode = app.connectionMode
            let paused = app.isPaused
            defer {
                app.connectionMode = mode
                app.isPaused = paused
            }
            app.connectionMode = .local
            app.isPaused = false
            @MainActor func detect() async throws -> StaleGatewayServiceReplacement? {
                try await StaleGatewayServiceReplacement.detect(bundle: fixture.bundle, profile: profile)
            }
            func writeCommand(_ fields: [String: Any]) throws {
                var definition = fields
                definition["Label"] = profile.gatewayLaunchAgentLabel
                try PropertyListSerialization.data(fromPropertyList: definition, format: .xml, options: 0)
                    .write(to: plist)
            }
            @MainActor func expectRefusal(
                _ reason: String,
                detail: String = "The existing Gateway service registration could not be verified.") async throws
            {
                do {
                    _ = try await detect()
                    Issue.record("Startup did not refuse: \(reason)")
                } catch let failure as StaleGatewayServiceReplacement.ServiceFailure {
                    #expect(failure.detail == detail, "\(reason)")
                }
            }

            #expect(try await detect() == nil)
            let operatorProgram = "/opt/operator/gateway"
            let operatorArguments = ["/opt/operator/bin/node", "/opt/operator/openclaw.mjs", "gateway"]
            let old = profile.stateDirectoryURL(homeDirectory: fixture.root).appendingPathComponent("runtime/old")
            let bun = old.appendingPathComponent("bin/bun").path
            let entry = old.appendingPathComponent("lib/node_modules/openclaw/openclaw.mjs").path
            let sidecars = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
                directory: fixture.executionRoot.appendingPathComponent("service-env"), profile: profile)
            let wrapped = ["/bin/sh", sidecars.wrapper.path, sidecars.environment.path]
            let managed = [bun, entry, "gateway"]
            let validCommands: [[String: Any]] = [
                ["Program": operatorProgram],
                ["ProgramArguments": operatorArguments],
                ["ProgramArguments": ["node", "/opt/operator/openclaw.mjs", "gateway"]],
                ["Program": operatorArguments[0], "ProgramArguments": ["node", operatorArguments[1], "gateway"]],
                ["ProgramArguments": wrapped + operatorArguments],
            ]
            for fields in validCommands {
                try writeCommand(fields)
                #expect(try await detect() == nil)
            }
            try writeCommand(["ProgramArguments": ["/opt/homebrew/bin/node", entry, "gateway"]])
            #expect(try await detect() == nil)
            try writeCommand([
                "ProgramArguments": managed + ["status", "--json"],
                "StartInterval": 300,
                "RunAtLoad": false,
            ])
            #expect(try await detect() == nil)
            if geteuid() != 0 {
                try files.setAttributes([.posixPermissions: 0o000], ofItemAtPath: plist.path)
                try await expectRefusal("unreadable plist")
                try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: plist.path)
            }

            let invalidCommands: [(String, [String: Any])] = [
                ("no command", [:]),
                ("empty argument list", ["ProgramArguments": [String]()]),
                ("empty executable", ["ProgramArguments": ["", "gateway"]]),
                ("non-string Program", ["Program": 7, "ProgramArguments": operatorArguments]),
                ("empty Program", ["Program": "", "ProgramArguments": operatorArguments]),
                ("relative Program", ["Program": "gateway"]),
                ("relative Program with valid arguments", ["Program": "node", "ProgramArguments": operatorArguments]),
                ("scalar ProgramArguments", ["Program": operatorProgram, "ProgramArguments": operatorProgram]),
                ("non-string argument", ["Program": operatorProgram, "ProgramArguments": ["argv0", 7] as [Any]]),
                ("managed Program with alias", ["Program": bun, "ProgramArguments": ["bun", entry, "gateway"]]),
                ("managed argv with operator Program", ["Program": operatorProgram, "ProgramArguments": managed]),
                ("empty shell wrapper", ["ProgramArguments": wrapped]),
                ("empty direct wrapper", ["ProgramArguments": [sidecars.wrapper.path, sidecars.environment.path]]),
            ]
            for (reason, fields) in invalidCommands {
                try writeCommand(fields)
                try await expectRefusal(reason)
            }
            try writeCommand(["ProgramArguments": managed])
            try await expectRefusal(
                "missing old runtime", detail: "The installed Gateway command does not match its app runtime.")
            try writeCommand(["Program": "node", "ProgramArguments": operatorArguments])
            #expect(GatewayLaunchAgentManager.installedServiceCLI()?.sourcePrefix == Array(operatorArguments.prefix(2)))
            try files.createDirectory(at: sidecars.environment, withIntermediateDirectories: true)
            try writeCommand(["ProgramArguments": managed])
            try await expectRefusal("managed service with unreadable environment file")
            try writeCommand(["ProgramArguments": operatorArguments])
            #expect(try await detect() == nil)
            try Data("<plist><dict>".utf8).write(to: plist)
            try await expectRefusal("malformed plist")
            app.isPaused = true
            #expect(try await detect() == nil)
            app.isPaused = false
            try files.removeItem(at: plist)
            try files.createSymbolicLink(at: plist, withDestinationURL: fixture.root.appendingPathComponent("missing"))
            try await expectRefusal("dangling plist symlink")
        }
    }

    @Test(arguments: ["default", "credential-fixture"])
    func `startup uses the matching bundled owner and explicit execution root`(_ profileName: String) async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": profileName])
        try await ClientCredentialStartup.prepare(
            root: fixture.executionRoot,
            configURL: fixture.configURL,
            bundle: fixture.bundle,
            profile: profile,
            environment: fixture.environment)

        let expectedArguments = (profileName == "default" ? [] : ["--profile", profileName]) +
            ["doctor", "--client-credentials", "--fix", "--non-interactive"]
        let observed = try String(contentsOf: fixture.capture, encoding: .utf8)
            .split(separator: "\n").map(String.init)
        #expect(observed == [
            fixture.executionRoot.path,
            fixture.configURL.path,
            profileName,
            fixture.app.appendingPathComponent("Contents/Resources/runtime/lib/libsqlite3.dylib").path,
        ] + expectedArguments)
        #expect(!FileManager.default.fileExists(atPath: fixture.externalMarker.path))
    }

    @Test func `failed preparation cannot report startup ready or select a fallback CLI`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        var environment = fixture.environment
        environment["TEST_EXIT_CODE"] = "7"
        do {
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: environment)
            Issue.record("Failed credential preparation was reported as ready")
        } catch let error as OpenClawNativeStateError {
            #expect(error.message.contains("synthetic preparation failure"))
        }
        #expect(FileManager.default.fileExists(atPath: fixture.capture.path))
        #expect(!FileManager.default.fileExists(atPath: fixture.externalMarker.path))
    }

    @Test(arguments: [
        (true, nil, false), (false, 15, true), (false, nil, false),
        (false, 129, false), (false, 130, false), (false, 143, false),
    ] as [(Bool, Int?, Bool)])
    func `an unsettled replacement preserves the Doctor diagnostic without offering a different build`(
        timedOut: Bool, exitCode: Int?, signaled: Bool) async throws
    {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let diagnostic = Self.newerSchemaDiagnostic
        do {
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: fixture.environment,
                replacingService: .init(
                    entrypoint: "/old/openclaw.mjs", registrationHome: fixture.root, definition: "captured"),
                runCommand: { _, _, _ in
                    ShellExecutor.ShellResult(
                        stdout: "",
                        stderr: diagnostic,
                        exitCode: exitCode,
                        timedOut: timedOut,
                        success: false,
                        signaled: signaled)
                })
            Issue.record("Interrupted credential preparation reported success")
        } catch let error as CLIInstaller.DoctorProcessesUnsettled {
            #expect(error.message.contains(diagnostic))
        }
    }

    @Test func `a changed Doctor target is a service refusal rather than a credential failure`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        var environment = fixture.environment
        environment["TEST_EXIT_CODE"] = String(EX_TEMPFAIL)
        environment["TEST_STDERR"] = "The captured LaunchAgent definition changed."
        await #expect(throws: StaleGatewayServiceReplacement.ServiceFailure.self) {
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                environment: environment,
                replacingService: .init(
                    entrypoint: "/old/openclaw.mjs", registrationHome: fixture.root, definition: "captured"))
        }
    }

    @Test func `a mismatched bundled build never dispatches preparation through another CLI`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try Data("{}".utf8).write(to: fixture.buildInfo)
        await #expect(throws: MacNodeHostWorker.WorkerError.self) {
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: fixture.environment)
        }
        #expect(!FileManager.default.fileExists(atPath: fixture.capture.path))
        #expect(!FileManager.default.fileExists(atPath: fixture.externalMarker.path))
    }

    @Test func `cancellation after preparation settles cannot report startup ready`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let operation = Task { @MainActor in
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: fixture.environment,
                runCommand: { _, _, _ in
                    // Model a child that completed as shutdown cancelled its parent.
                    withUnsafeCurrentTask { $0?.cancel() }
                    return ShellExecutor.ShellResult(
                        stdout: "", stderr: "", exitCode: 0, timedOut: false, success: true)
                })
        }
        await #expect(throws: CancellationError.self) { try await operation.value }
        #expect(!FileManager.default.fileExists(atPath: fixture.capture.path))
    }

    @Test(arguments: [nil, "/old/openclaw.mjs"])
    func `newer shared state requires a compatible app`(_ entrypoint: String?) async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        var environment = fixture.environment
        environment["TEST_EXIT_CODE"] = "1"
        environment["TEST_STDERR"] = Self.newerSchemaDiagnostic

        do {
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: environment,
                replacingService: entrypoint.map {
                    .init(entrypoint: $0, registrationHome: fixture.root, definition: "captured")
                })
            Issue.record("An incompatible build was admitted to credential startup")
        } catch let error as NewerStateSchemaError {
            #expect(error.localizedDescription.contains("Install a compatible OpenClaw app"))
            #expect(error.localizedDescription.contains("schema 40"))
            #expect(error.localizedDescription.contains("schema 36"))
        }
        #expect(!FileManager.default.fileExists(atPath: fixture.externalMarker.path))
    }

    enum Preparation: CaseIterable {
        case ordinary, replacement, legacyIdentity
    }

    @Test(arguments: Preparation.allCases, ["default", "work"])
    func `only the caller can name the local service this build is replacing`(
        _ preparation: Preparation, _ profileName: String) async throws
    {
        let fixture = try Fixture()
        defer { fixture.remove() }
        var environment = fixture.environment
        environment["OPENCLAW_REPLACING_GATEWAY_SERVICE_ENTRYPOINT"] = "/inherited/openclaw.mjs"
        environment["OPENCLAW_REPLACING_GATEWAY_SERVICE_DEFINITION"] = "inherited"
        environment["OPENCLAW_LAUNCHD_LABEL"] = "ai.openclaw.other"
        environment["HOME"] = fixture.root.appendingPathComponent("other home").path
        environment["OPENCLAW_CONTAINER"] = "other-fixture"
        environment["OPENCLAW_CLI_CONTAINER_BYPASS"] = "0"
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": profileName])
        let entrypoint = preparation == .replacement ? "/stale/runtime/lib/node_modules/openclaw/openclaw.mjs" : nil
        let legacy = preparation == .legacyIdentity
        let root = legacy ? fixture.root.appendingPathComponent("identity") : fixture.executionRoot
        let configURL = legacy ? root.appendingPathComponent("openclaw.json") : fixture.configURL
        let arguments = ["doctor", "--client-credentials"] + (legacy ? ["macos-identity"] : []) +
            ["--fix", "--non-interactive"]
        let observed = OSAllocatedUnfairLock<[String: String]>(initialState: [:])
        try await ClientCredentialStartup.prepare(
            root: root,
            configURL: configURL,
            legacyIdentity: legacy,
            bundle: fixture.bundle,
            profile: profile,
            environment: environment,
            replacingService: entrypoint.map {
                .init(entrypoint: $0, registrationHome: fixture.root, definition: "captured")
            },
            runCommand: { command, _, environment in
                #expect(command.suffix(arguments.count).elementsEqual(arguments))
                observed.withLock { $0 = environment }
                return ShellExecutor.ShellResult(
                    stdout: "", stderr: "", exitCode: 0, timedOut: false, success: true)
            })
        let child = observed.withLock { $0 }
        #expect(child["OPENCLAW_STATE_DIR"] == root.path)
        #expect(child["OPENCLAW_CONFIG_PATH"] == configURL.path)
        #expect(child["OPENCLAW_REPLACING_GATEWAY_SERVICE_ENTRYPOINT"] == entrypoint)
        #expect(child["OPENCLAW_REPLACING_GATEWAY_SERVICE_DEFINITION"] == (entrypoint == nil ? nil : "captured"))
        let expectedLabel = entrypoint == nil ? "ai.openclaw.other" : profile.gatewayLaunchAgentLabel
        #expect(child["OPENCLAW_LAUNCHD_LABEL"] == expectedLabel)
        #expect(child["HOME"] == (entrypoint == nil ? environment["HOME"] : fixture.root.path))
        #expect(child["OPENCLAW_CONTAINER"] == (preparation == .ordinary ? "other-fixture" : ""))
        #expect(child["OPENCLAW_CLI_CONTAINER_BYPASS"] == (preparation == .ordinary ? "0" : "1"))
    }

    private struct Fixture {
        let root: URL
        let app: URL
        let bundle: Bundle
        let executionRoot: URL
        let configURL: URL
        let capture: URL
        let externalMarker: URL
        let buildInfo: URL
        let environment: [String: String]

        init() throws {
            let root = try makeTempDirForTests()
            do {
                let app = root.appendingPathComponent("Moved App.app")
                let runtime = app.appendingPathComponent("Contents/Resources/runtime")
                let package = runtime.appendingPathComponent("lib/node_modules/openclaw")
                let executionRoot = root.appendingPathComponent("execution root")
                let configURL = root.appendingPathComponent("selected config.json")
                let capture = root.appendingPathComponent("preparation.txt")
                let external = root.appendingPathComponent("external/openclaw")
                let externalMarker = root.appendingPathComponent("external-called")
                for directory in [
                    app.appendingPathComponent("Contents/MacOS"),
                    runtime.appendingPathComponent("bin"),
                    package.appendingPathComponent("dist"),
                    external.deletingLastPathComponent(),
                    executionRoot,
                ] {
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                }
                let commit = String(repeating: "a", count: 40)
                let info: [String: Any] = [
                    "CFBundleIdentifier": "ai.openclaw.credential-startup-tests",
                    "CFBundleExecutable": "OpenClaw",
                    "CFBundlePackageType": "APPL",
                    "CFBundleShortVersionString": "2026.10.5",
                    "CFBundleVersion": "1",
                    "OpenClawGitCommit": commit,
                    "OpenClawBuildTimestamp": "2026-10-20T00:00:00.000Z",
                    "OpenClawRuntimeBuildID": "credential-fixture",
                ]
                try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
                    .write(to: app.appendingPathComponent("Contents/Info.plist"))
                let buildInfo = package.appendingPathComponent("dist/build-info.json")
                try JSONSerialization.data(withJSONObject: [
                    "version": "2026.10.5", "commit": commit,
                    "builtAt": "2026-10-20T00:00:00.000Z", "buildId": "credential-fixture",
                ]).write(to: buildInfo)
                let bun = runtime.appendingPathComponent("bin/bun")
                try "#!/bin/sh\nexec /bin/sh \"$@\"\n".write(to: bun, atomically: true, encoding: .utf8)
                try "#!/bin/sh\n: > \"$TEST_EXTERNAL_MARKER\"\nexit 99\n"
                    .write(to: external, atomically: true, encoding: .utf8)
                for executable in [bun, external] {
                    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
                }
                try Data().write(to: runtime.appendingPathComponent("lib/libsqlite3.dylib"))
                try """
                printf '%s\\n' "$OPENCLAW_STATE_DIR" "$OPENCLAW_CONFIG_PATH" "$OPENCLAW_PROFILE" \\
                  "$OPENCLAW_SQLITE_LIBRARY" "$@" > "$TEST_CAPTURE"
                if [ "${TEST_EXIT_CODE:-0}" != 0 ]; then
                  printf '%s\\n' "${TEST_STDERR:-synthetic preparation failure}" >&2
                  exit "$TEST_EXIT_CODE"
                fi
                """.write(to: package.appendingPathComponent("openclaw.mjs"), atomically: true, encoding: .utf8)
                self.root = root
                self.app = app
                self.bundle = try #require(Bundle(url: app))
                self.executionRoot = executionRoot
                self.configURL = configURL
                self.capture = capture
                self.externalMarker = externalMarker
                self.buildInfo = buildInfo
                self.environment = [
                    "HOME": root.path,
                    "PATH": external.deletingLastPathComponent().path,
                    "OPENCLAW_PROFILE": "wrong-inherited-profile",
                    "OPENCLAW_STATE_DIR": root.appendingPathComponent("wrong-state").path,
                    "OPENCLAW_CONFIG_PATH": root.appendingPathComponent("wrong-config").path,
                    "TEST_CAPTURE": capture.path,
                    "TEST_EXTERNAL_MARKER": externalMarker.path,
                ]
            } catch {
                try? FileManager.default.removeItem(at: root)
                throw error
            }
        }

        func remove() {
            try? FileManager.default.removeItem(at: self.root)
        }
    }
}
