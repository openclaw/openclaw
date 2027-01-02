import Foundation
import Testing
@testable import OpenClaw

@Suite(.serialized)
struct GatewayLaunchAgentManagerTests {
    @Test(arguments: [false, true]) @MainActor
    func `attach-only permission failures preserve saved state and allow retry`(initiallyDisabled: Bool) async throws {
        let directory = try makeTempDirForTests()
        let marker = directory.appendingPathComponent("disable-launchagent")
        let fileManager = FileManager.default
        defer {
            try? fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
            try? fileManager.removeItem(at: directory)
        }
        if initiallyDisabled { try Data().write(to: marker) }
        try fileManager.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        try await TestIsolation.withIsolatedState {
            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(marker)
            defer { GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(nil) }
            #expect(GatewayLaunchAgentManager.setLaunchAgentWriteDisabled(!initiallyDisabled) != nil)
            #expect(GatewayLaunchAgentManager.isLaunchAgentWriteDisabled() == initiallyDisabled)
            try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
            #expect(GatewayLaunchAgentManager.setLaunchAgentWriteDisabled(!initiallyDisabled) == nil)
            #expect(GatewayLaunchAgentManager.isLaunchAgentWriteDisabled() == !initiallyDisabled)
            #expect(GatewayLaunchAgentManager.setLaunchAgentWriteDisabled(!initiallyDisabled) == nil)
        }
    }

    @Test(arguments: [
        "definition",
        "absent",
        "legacy",
        "retained-bun",
        "restore",
        "restore-without-runtime",
        "restore-with-conflicting-cli",
    ])
    func `bundled installs carry the CLI observation across the final custody check`(_ mode: String) async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        await TestIsolation.withIsolatedState(launchAgentHomeDirectory: home) {
            let runtime = BundledRuntime(root: home.appendingPathComponent("runtime/build"))
            let definition = mode == "definition" ? #", "definition":"service/\"one\"""# : ""
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.setTestingDaemonStatusPayloads(["""
            {"service":{"revision":"not-the-pin-revision",
            "runtimeIntent":{"status":"known","stored":false,"revision":"observed-pin"\(definition)}}}
            """])
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            defer {
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            }
            let retained = ["legacy", "retained-bun"].contains(mode)
            let restoring = mode.hasPrefix("restore")
                ? GatewayLaunchAgentManager.InstalledServiceCLI(
                    prefix: ["/fixture/node", "/fixture/old package/openclaw.mjs"], sqliteLibrary: nil) : nil
            let legacy: GatewayLaunchAgentManager.InstalledServiceCLI? = retained
                ? .init(
                    prefix: [
                        mode == "legacy" ? "/fixture/node" : "/fixture/runtime/old/bin/bun",
                        "/fixture/openclaw.mjs",
                    ],
                    sqliteLibrary: nil) : nil
            let arguments = ["install", "--force"] + (restoring == nil ? [] : ["--runtime", "node"])
            let rejected = ["restore-without-runtime", "restore-with-conflicting-cli"].contains(mode)
            let error = await GatewayLaunchAgentManager.runDaemonCommand(
                arguments,
                runtime: ["retained-bun", "restore-without-runtime"].contains(mode) ? nil : runtime,
                installedCLI: mode == "restore-with-conflicting-cli" ? restoring : legacy,
                restoring: restoring,
                checkCurrent: {
                    #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().count ==
                        (retained ? 0 : 1))
                })
            let calls = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            if rejected {
                #expect(error?.message.contains("Reinstall OpenClaw.app") == true)
                #expect(calls.isEmpty)
                return
            }
            #expect(error == nil)
            if retained {
                #expect(calls == [["install", "--force"]])
                #expect(GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
                    .first.map { Array($0.prefix(2)) } == legacy?.prefix)
            } else {
                let expected = mode == "definition"
                    ? #"{"definition":"service/\"one\"","revision":"observed-pin"}"#
                    : #"{"definition":null,"revision":"observed-pin"}"#
                let restoration = restoring == nil ? [] : [
                    "--restore-service-cli",
                    #"{"entrypoint":"/fixture/old package/openclaw.mjs","# +
                        #""executable":"/fixture/node","sqliteLibrary":null}"#,
                ]
                #expect(calls == [
                    ["status", "--runtime-intent-only", "--json"],
                    arguments + restoration + ["--expected-runtime-pin", expected],
                ])
                let commands = GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot()
                #expect(commands.allSatisfy { Array($0.prefix(2)) == runtime.cliCommand })
            }
        }
    }

    @Test(arguments: [
        (
            #"{"service":{"runtimeIntent":{"status":"unknown"}}}"#,
            GatewayLaunchAgentManager.runtimePinSelectionChanged),
        (
            #"{"ok":false,"error":"inspection failed"}"#,
            GatewayLaunchAgentManager.runtimePinSelectionChanged),
        (
            #"{"service":{"runtimeIntent":{"status":"known","revision":42}}}"#,
            GatewayLaunchAgentManager.runtimePinSelectionChanged),
    ])
    func `unresolved runtime intent blocks bundled installation`(_ payload: String, expected: String) async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        await TestIsolation.withIsolatedState(launchAgentHomeDirectory: home) {
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(payload)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            defer {
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            }
            let error = await GatewayLaunchAgentManager.runDaemonCommand(
                ["install", "--force"], runtime: BundledRuntime(root: home.appendingPathComponent("runtime/build")))
            #expect(error?.message == expected)
            #expect(error?.reason == .runtimeSelectionChanged)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "--runtime-intent-only", "--json"],
            ])
        }
    }

    @Test(arguments: ["expected", "persistence", "ordinary", "unknown-result", "wrong-action", "unfenced"])
    func `installer contract preserves only runtime selection refusals`(scenario: String) async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        try await TestIsolation.withIsolatedState(launchAgentHomeDirectory: home) {
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload("""
            {"service":{"runtimeIntent":{"status":"known","stored":false,
            "revision":"observed","definition":null}}}
            """)
            let message = scenario == "persistence" ?
                "Gateway install failed: Error: Runtime pin changed before persistence; " +
                "service may have changed, rerun install with an explicit runtime selection." :
                (scenario == "ordinary" ? "Unrelated: " : "") + GatewayLaunchAgentManager.runtimePinSelectionChanged
            var payload: [String: Any] = ["ok": false, "action": "install", "error": message]
            if scenario == "unknown-result" { payload["result"] = "other-failure" }
            if scenario == "wrong-action" { payload["action"] = "restart" }
            let response = try #require(String(data: JSONSerialization.data(withJSONObject: payload), encoding: .utf8))
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true, beforeReturning: { args in
                if args.first == "status" { GatewayLaunchAgentManager.setTestingDaemonStatusPayload(response) }
            })
            if scenario == "unfenced" { GatewayLaunchAgentManager.setTestingDaemonStatusPayload(response) }
            defer {
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            }
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            let error = await GatewayLaunchAgentManager.runDaemonCommand(
                ["install", "--force"],
                runtime: scenario == "unfenced" ? nil :
                    BundledRuntime(root: home.appendingPathComponent("runtime/build")))
            let install = ["install", "--force"]
            let expectedCalls = scenario == "unfenced" ? [install] : [
                ["status", "--runtime-intent-only", "--json"],
                install + ["--expected-runtime-pin", #"{"definition":null,"revision":"observed"}"#],
            ]
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == expectedCalls)
            #expect(error?.message == message)
            #expect((error?.reason == .runtimeSelectionChanged) == (scenario == "expected"))
        }
    }

    @Test func `pending runtime migration reaches the daemon owner without a fabricated revision`() async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        await TestIsolation.withIsolatedState(launchAgentHomeDirectory: home) {
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(
                #"{"service":{"runtimeIntent":{"status":"migrationPending","nextStep":"run openclaw doctor"}}}"#)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            defer {
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            }
            #expect(await GatewayLaunchAgentManager.runDaemonCommand(
                ["install", "--force"], runtime: BundledRuntime(root: home.appendingPathComponent("runtime/build"))) ==
                nil)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "--runtime-intent-only", "--json"], ["install", "--force"],
            ])
        }
    }

    @Test func `attach-only marker belongs to the selected state directory`() {
        let stateDirectory = URL(fileURLWithPath: "/tmp/openclaw-elevation-state", isDirectory: true)

        #expect(GatewayLaunchAgentManager.disableLaunchAgentMarkerURL(in: stateDirectory).path ==
            "/tmp/openclaw-elevation-state/disable-launchagent")
    }

    @Test func `gateway launchd artifacts follow default and named profile labels`() {
        let home = URL(fileURLWithPath: "/Users/test", isDirectory: true)
        let directory = URL(fileURLWithPath: "/state/service-env", isDirectory: true)
        let base = AppProfile(environment: [:])
        let work = AppProfile(environment: ["OPENCLAW_PROFILE": "work"])

        #expect(GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: base).path ==
            "/Users/test/Library/LaunchAgents/ai.openclaw.gateway.plist")
        #expect(GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: work).path ==
            "/Users/test/Library/LaunchAgents/ai.openclaw.work.plist")
        let baseArtifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
            directory: directory,
            profile: base)
        let workArtifacts = GatewayLaunchAgentManager.generatedEnvironmentArtifacts(
            directory: directory,
            profile: work)
        #expect(baseArtifacts.environment.path == "/state/service-env/ai.openclaw.gateway.env")
        #expect(baseArtifacts.wrapper.path == "/state/service-env/ai.openclaw.gateway-env-wrapper.sh")
        #expect(workArtifacts.environment.path == "/state/service-env/ai.openclaw.work.env")
        #expect(workArtifacts.wrapper.path == "/state/service-env/ai.openclaw.work-env-wrapper.sh")
    }

    @Test func `gateway daemon command selects named profile at the root`() async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let executable = root.appendingPathComponent("node_modules/.bin/openclaw")
        try makeExecutableForTests(at: executable)
        let command = await CommandResolver.localOpenclawCommand(
            subcommand: "gateway",
            extraArgs: ["status", "--json"],
            projectRoot: root,
            profile: AppProfile(environment: ["OPENCLAW_PROFILE": "work"]))

        #expect(command == [
            executable.path, "--profile", "work", "gateway", "status", "--json",
        ])
    }

    @Test func `daemon commands tolerate first run state migrations`() {
        #expect(GatewayLaunchAgentManager.startupMigrationTolerance >= 120)
    }

    @Test func `malformed canonical profile claims fail closed`() throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let agents = home.appendingPathComponent("Library/LaunchAgents", isDirectory: true)
        try FileManager.default.createDirectory(at: agents, withIntermediateDirectories: true)
        let data = try PropertyListSerialization.data(
            fromPropertyList: [
                "ProgramArguments": ["node", "openclaw.mjs", "gateway"],
                "EnvironmentVariables": [
                    "OPENCLAW_SERVICE_MARKER": "openclaw",
                    "OPENCLAW_SERVICE_KIND": "gateway",
                ],
            ],
            format: .xml,
            options: 0)
        try data.write(to: agents.appendingPathComponent("ai.openclaw.p1402.plist"))

        let claim = GatewayLaunchAgentManager.conflictingProfileClaimOwner(
            port: 55636,
            excludingLabel: "ai.openclaw.p2380",
            homeDirectory: home)

        #expect(claim?.contains("p1402") == true)
    }

    @Test func `same prefix ssh tunnel is not a profile Gateway claim`() throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let agents = home.appendingPathComponent("Library/LaunchAgents", isDirectory: true)
        try FileManager.default.createDirectory(at: agents, withIntermediateDirectories: true)
        let data = try PropertyListSerialization.data(
            fromPropertyList: [
                "ProgramArguments": ["/usr/bin/ssh", "-N", "-L", "55636:127.0.0.1:18789"],
            ],
            format: .xml,
            options: 0)
        try data.write(to: agents.appendingPathComponent("ai.openclaw.gateway-tunnel.plist"))
        try Data("not a plist".utf8).write(to: agents.appendingPathComponent("ai.openclaw.unrelated.plist"))

        #expect(GatewayLaunchAgentManager.conflictingProfileClaimOwner(
            port: 55636,
            excludingLabel: "ai.openclaw.qa",
            homeDirectory: home) == nil)
    }

    @Test func `default generated Gateway claim is recognized`() throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        let agents = home.appendingPathComponent("Library/LaunchAgents", isDirectory: true)
        try FileManager.default.createDirectory(at: agents, withIntermediateDirectories: true)
        let data = try PropertyListSerialization.data(
            fromPropertyList: [
                "ProgramArguments": ["node", "openclaw.mjs", "gateway", "--port", "18789"],
                "EnvironmentVariables": [
                    "OPENCLAW_SERVICE_MARKER": "openclaw",
                    "OPENCLAW_SERVICE_KIND": "gateway",
                ],
            ],
            format: .xml,
            options: 0)
        try data.write(to: agents.appendingPathComponent("ai.openclaw.gateway.plist"))

        #expect(GatewayLaunchAgentManager.conflictingProfileClaimOwner(
            port: 18789,
            excludingLabel: "ai.openclaw.qa",
            homeDirectory: home)?.contains("default") == true)
    }

    @Test func `reads Gateway service ownership command directly from launchd`() async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        try await TestIsolation.withIsolatedState(launchAgentHomeDirectory: home) {
            let url = GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: .current)
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true)
            let arguments = [
                "/Users/Test/.openclaw/tools/node/bin/node",
                "/Users/Test/.openclaw/lib/node_modules/openclaw/dist/index.js",
                "gateway",
            ]
            let data = try PropertyListSerialization.data(
                fromPropertyList: ["ProgramArguments": arguments],
                format: .xml,
                options: 0)
            try data.write(to: url, options: .atomic)

            #expect(GatewayLaunchAgentManager.launchdProgramArguments() == arguments)
            try Data("not a plist".utf8).write(to: url, options: .atomic)
            #expect(GatewayLaunchAgentManager.launchdProgramArguments() == nil)
            try FileManager.default.removeItem(at: url)
            #expect(GatewayLaunchAgentManager.launchdProgramArguments() == [])
        }
    }

    @Test func `daemon status exposes only a loaded running gateway pid`() async {
        await TestIsolation.withIsolatedState {
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            defer {
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            }
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload("""
            {
              "service": {
                "loaded": true,
                "runtime": { "status": "running", "pid": 4242 }
              }
            }
            """)
            #expect(await GatewayLaunchAgentManager.runningGatewayPID() == 4242)

            let rejected = [
                #"{"service":{"loaded":false,"runtime":{"status":"running","pid":4242}}}"#,
                #"{"service":{"loaded":true,"runtime":{"status":"stopped","pid":4242}}}"#,
                #"{"service":{"loaded":true,"runtime":{"status":"running","pid":0}}}"#,
                #"{"service":{"loaded":true,"runtime":{"status":"running","pid":2147483648}}}"#,
                #"{"service":{"loaded":true,"runtime":{"status":"running","pid":"4242"}}}"#,
                #"{"service":{"loaded":true,"runtime":{"status":"running"}}}"#,
                #"{"service":null}"#,
                "not-json",
            ]
            for json in rejected {
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(json)
                #expect(await GatewayLaunchAgentManager.runningGatewayPID() == nil)
            }
        }
    }

    @Test func `attach only runtime override blocks gateway launch agent writes`() async throws {
        try await TestIsolation.withIsolatedState {
            let dir = FileManager().temporaryDirectory
                .appendingPathComponent("openclaw-attach-only-\(UUID().uuidString)", isDirectory: true)
            let marker = dir.appendingPathComponent("disable-launchagent")
            try FileManager().createDirectory(at: dir, withIntermediateDirectories: true)
            defer { try? FileManager().removeItem(at: dir) }
            defer {
                GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(nil)
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            }

            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(marker)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

            let error = GatewayLaunchAgentManager.applyAttachOnlyRuntimeOverride()
            let installError = await GatewayLaunchAgentManager.set(
                enabled: true,
                port: 18789)
            let uninstallError = await GatewayLaunchAgentManager.set(
                enabled: false,
                port: 18789)
            let kickstartError = await GatewayLaunchAgentManager.kickstart()

            #expect(error == nil)
            #expect(installError == nil)
            #expect(uninstallError == nil)
            #expect(kickstartError == nil)
            #expect(FileManager().fileExists(atPath: marker.path))
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot().isEmpty)
        }
    }

    @Test func `disable delegates missing plist recovery to the daemon owner`() async throws {
        let home = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: home) }
        await TestIsolation.withIsolatedState(launchAgentHomeDirectory: home) {
            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(home.appendingPathComponent("disabled"))
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            defer {
                GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(nil)
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            }
            let plist = GatewayLaunchAgentManager.plistURL(homeDirectory: home, profile: .current)
            #expect(!FileManager.default.fileExists(atPath: plist.path))

            let error = await GatewayLaunchAgentManager.set(enabled: false, port: 18789)

            #expect(error == nil)
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [["uninstall"]])
        }
    }

    @Test func `unintercepted daemon commands fail closed during tests`() async {
        await TestIsolation.withIsolatedState {
            let marker = FileManager.default.temporaryDirectory
                .appendingPathComponent("openclaw-no-disable-marker-\(UUID().uuidString)")
            defer {
                GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(nil)
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
            }

            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(marker)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)

            let error = await GatewayLaunchAgentManager.kickstart()

            #expect(error == "Gateway daemon commands require explicit interception during tests")
        }
    }

    @Test func `intercepted requests reserve responses before completion hooks`() async {
        await TestIsolation.withIsolatedState {
            let firstStarted = AsyncTestGate()
            let finishFirst = AsyncTestGate()
            defer {
                finishFirst.open()
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            }
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            GatewayLaunchAgentManager.setTestingDaemonStatusPayloads([
                #"{"ok":false,"error":"first response"}"#,
                #"{"ok":false,"error":"second response"}"#,
            ])
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true) { arguments in
                if arguments.last == "first" {
                    firstStarted.open()
                    await finishFirst.wait()
                }
            }
            let first = Task {
                await GatewayLaunchAgentManager.runDaemonCommand(["status", "first"])
            }
            await firstStarted.wait()
            let admitted = GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot()
            let second = await GatewayLaunchAgentManager.runDaemonCommand(["status", "second"])
            finishFirst.open()

            #expect(await first.value?.message == "first response")
            #expect(second?.message == "second response")
            #expect(admitted == [["status", "first"]])
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "first"], ["status", "second"],
            ])
        }
    }

    @Test(arguments: ["failure-with-hints", "failure-hints-only", "failure-without-hints", "success"])
    func `gateway daemon failures preserve actionable recovery hints`(_ scenario: String) async {
        await TestIsolation.withIsolatedState {
            let marker = FileManager.default.temporaryDirectory
                .appendingPathComponent("openclaw-no-disable-marker-\(UUID().uuidString)")
            defer {
                GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(nil)
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            }

            let payload = switch scenario {
            case "failure-with-hints":
                """
                {"ok":false,"error":"Gateway service not installed.",
                "hints":["openclaw gateway install","openclaw gateway start","third hint"]}
                """
            case "failure-hints-only":
                #"{"ok":false,"hints":["openclaw gateway install","openclaw gateway start"]}"#
            case "failure-without-hints":
                #"{"ok":false,"error":"Gateway service not installed."}"#
            default:
                #"{"ok":true,"message":"Gateway already started."}"#
            }
            let expected: String? = switch scenario {
            case "failure-with-hints":
                "Gateway service not installed. (openclaw gateway install · openclaw gateway start)"
            case "failure-hints-only": "openclaw gateway install · openclaw gateway start"
            case "failure-without-hints": "Gateway service not installed."
            default: nil
            }

            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(marker)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(payload)

            #expect(await GatewayLaunchAgentManager.kickstart() == expected)
        }
    }

    @Test(arguments: ["load-state", "runtime"])
    func `unknown service inspection preserves structured diagnostics`(_ scenario: String) async {
        await TestIsolation.withIsolatedState {
            defer {
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            }

            let expected = switch scenario {
            case "load-state": "launchctl inspection failed; run openclaw gateway status --deep"
            default: "launchd runtime inspection failed; retry from a GUI login"
            }
            let payload = switch scenario {
            case "load-state":
                """
                {"ok":true,"service":{"loaded":null,
                "loadState":{"status":"unknown","detail":"\(expected)"},
                "runtime":{"status":"unknown","detail":"Runtime status is unavailable."}}}
                """
            default:
                """
                {"ok":true,"service":{"loaded":true,
                "loadState":{"status":"loaded"},
                "runtime":{"status":"unknown","detail":"\(expected)"}}}
                """
            }
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(true)
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(payload)
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()

            do {
                _ = try await GatewayLaunchAgentManager.loadedGatewayState(port: 18789)
                Issue.record("Expected the service inspection diagnostic")
            } catch {
                #expect(error.localizedDescription == expected)
            }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == [
                ["status", "--json", "--no-probe"],
            ])
        }
    }

    @Test func `launch agent plist snapshot parses args and env`() throws {
        let url = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-launchd-\(UUID().uuidString).plist")
        let plist: [String: Any] = [
            "ProgramArguments": ["openclaw", "gateway", "--port", "18789", "--bind", "loopback"],
            "EnvironmentVariables": [
                "OPENCLAW_GATEWAY_TOKEN": " secret ",
                "OPENCLAW_GATEWAY_PASSWORD": "pw",
            ],
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: url, options: [.atomic])
        defer { try? FileManager().removeItem(at: url) }

        let snapshot = try #require(LaunchAgentPlist.snapshot(url: url))
        #expect(snapshot.port == 18789)
        #expect(snapshot.bind == "loopback")
        #expect(snapshot.token == "secret")
        #expect(snapshot.password == "pw")
    }

    @Test func `launch agent plist snapshot merges canonical generated environment`() throws {
        let directory = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-launchd-env-\(UUID().uuidString)", isDirectory: true)
        let plistURL = directory.appendingPathComponent("ai.openclaw.gateway.plist")
        let environmentFileURL = directory.appendingPathComponent("ai.openclaw.gateway.env")
        let wrapperURL = directory.appendingPathComponent("ai.openclaw.gateway-env-wrapper.sh")
        try FileManager().createDirectory(at: directory, withIntermediateDirectories: true)
        try "#!/bin/sh\n".write(to: wrapperURL, atomically: true, encoding: .utf8)
        try """
        # Generated by OpenClaw. Do not edit while the gateway service is installed.
        export CUSTOM_GATEWAY_TOKEN='custom-token'
        export MULTILINE_FIXTURE='first line
        second line'\\''s literal $VALUE and `command`'
        export OPENCLAW_GATEWAY_PASSWORD='service'\\''pass'
        export OPENCLAW_GATEWAY_TOKEN=' service-token '

        """.write(to: environmentFileURL, atomically: true, encoding: .utf8)
        let plist: [String: Any] = [
            "ProgramArguments": [
                "/bin/sh",
                wrapperURL.path,
                environmentFileURL.path,
                "openclaw",
                "gateway",
                "--port",
                "18789",
            ],
            "EnvironmentVariables": ["OPENCLAW_GATEWAY_TOKEN": "stale-inline-token"],
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: plistURL, options: [.atomic])
        defer { try? FileManager().removeItem(at: directory) }

        let snapshot = try #require(LaunchAgentPlist.snapshot(
            url: plistURL,
            generatedEnvironmentFileURL: environmentFileURL,
            generatedEnvironmentWrapperURL: wrapperURL))
        #expect(snapshot.environment["CUSTOM_GATEWAY_TOKEN"] == "custom-token")
        #expect(snapshot.environment["MULTILINE_FIXTURE"] == "first line\nsecond line's literal $VALUE and `command`")
        #expect(snapshot.token == "service-token")
        #expect(snapshot.password == "service'pass")
        #expect(snapshot.port == 18789)
    }

    @Test func `launch agent plist snapshot ignores unreferenced generated environment`() throws {
        let directory = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-launchd-env-\(UUID().uuidString)", isDirectory: true)
        let plistURL = directory.appendingPathComponent("ai.openclaw.gateway.plist")
        let environmentFileURL = directory.appendingPathComponent("ai.openclaw.gateway.env")
        let wrapperURL = directory.appendingPathComponent("ai.openclaw.gateway-env-wrapper.sh")
        try FileManager().createDirectory(at: directory, withIntermediateDirectories: true)
        try "#!/bin/sh\n".write(to: wrapperURL, atomically: true, encoding: .utf8)
        try "export OPENCLAW_GATEWAY_TOKEN='unreferenced-token'\n"
            .write(to: environmentFileURL, atomically: true, encoding: .utf8)
        let plist: [String: Any] = [
            "ProgramArguments": ["openclaw", "gateway"],
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: plistURL, options: [.atomic])
        defer { try? FileManager().removeItem(at: directory) }

        let snapshot = try #require(LaunchAgentPlist.snapshot(
            url: plistURL,
            generatedEnvironmentFileURL: environmentFileURL,
            generatedEnvironmentWrapperURL: wrapperURL))
        #expect(snapshot.token == nil)
        #expect(snapshot.environment.isEmpty)
    }

    @Test func `launch agent plist snapshot allows missing bind`() throws {
        let url = FileManager().temporaryDirectory
            .appendingPathComponent("openclaw-launchd-\(UUID().uuidString).plist")
        let plist: [String: Any] = [
            "ProgramArguments": ["openclaw", "gateway", "--port", "18789"],
        ]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        try data.write(to: url, options: [.atomic])
        defer { try? FileManager().removeItem(at: url) }

        let snapshot = try #require(LaunchAgentPlist.snapshot(url: url))
        #expect(snapshot.port == 18789)
        #expect(snapshot.bind == nil)
    }

    @Test(arguments: [
        ["/fixture/managed/openclaw"],
        ["/fixture/node", "/fixture/openclaw.mjs"],
        ["/fixture/app runtime/bun", "/fixture/openclaw.mjs"],
        ["bun", "/fixture/openclaw.mjs"],
    ])
    func `all daemon actions resolve locally before the execution intercept`(
        cliPrefix: [String]) async
    {
        await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": TestIsolation.tempConfigPath()]) {
            let marker = FileManager.default.temporaryDirectory
                .appendingPathComponent("openclaw-no-disable-marker-\(UUID().uuidString)")
            GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(marker)
            GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(
                true, resolveCLI: { _, _ in .executable(cliPrefix) })
            GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
            GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            defer {
                GatewayLaunchAgentManager.setTestingDisableLaunchAgentMarkerURL(nil)
                GatewayLaunchAgentManager.setTestingInterceptDaemonCommands(false)
                GatewayLaunchAgentManager.clearTestingDaemonCommandCalls()
                GatewayLaunchAgentManager.setTestingDaemonStatusPayload(nil)
            }
            let actions = [
                ["install", "--force", "--port", "51845", "--allow-unconfigured"],
                ["uninstall"],
                ["restart"],
                ["status", "--json", "--no-probe"],
            ]
            let installError = await GatewayLaunchAgentManager.set(
                enabled: true,
                port: 51845,
                allowUnconfigured: true)
            #expect(installError == nil)
            for action in actions.dropFirst() {
                let error = await GatewayLaunchAgentManager.runDaemonCommand(action)
                #expect(error == nil)
            }
            #expect(GatewayLaunchAgentManager.testingDaemonCommandCallsSnapshot() == actions)
            let prefix = cliPrefix + AppProfile.current.cliRootArguments + ["gateway"]
            let expectedCommands = actions.map {
                prefix + $0 + ($0.contains("--json") ? [] : ["--json"])
            }
            #expect(GatewayLaunchAgentManager.testingResolvedDaemonCommandsSnapshot() == expectedCommands)
        }
    }
}
