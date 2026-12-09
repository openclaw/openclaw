import Darwin
import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit
@testable import OpenClawNativeState

@MainActor
struct ClientCredentialStartupTests {
    @Test func `settled CLI schema refusal carries its recovery suggestion`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let refusal = "Refusing a forward database schema migration: this CLI is 2026.10.5 but the Gateway " +
            "service runs 2026.10.4 from /opt/openclaw; run openclaw update (or the CLI from /opt/openclaw)."
        var environment = fixture.environment
        environment["TEST_EXIT_CODE"] = "1"
        environment["TEST_STDERR"] = "[openclaw] Reason: \(refusal)\nother diagnostic"
        do {
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: environment)
            Issue.record("Refused credential preparation was reported as ready")
        } catch {
            #expect((error as NSError).localizedRecoverySuggestion == refusal)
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

    @Test func `newer shared state requires a compatible app`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        var environment = fixture.environment
        environment["TEST_EXIT_CODE"] = "1"
        environment["TEST_STDERR"] =
            "OpenClaw state database /fixture/state/openclaw.sqlite uses newer schema version 40; " +
            "this build supports 36."

        do {
            try await ClientCredentialStartup.prepare(
                root: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: environment)
            Issue.record("An incompatible build was admitted to credential startup")
        } catch {
            #expect(error.localizedDescription.contains("Install a compatible OpenClaw app"))
            #expect(error.localizedDescription.contains("schema 40"))
            #expect(error.localizedDescription.contains("schema 36"))
            let alert = AppDelegate.credentialStartupAlert(for: error, installedService: nil)
            #expect(alert.title == "OpenClaw app update required")
            #expect(alert.message == error.localizedDescription)
        }
        #expect(!FileManager.default.fileExists(atPath: fixture.externalMarker.path))
    }

    @Test func `startup waits out state maintenance and admits unchanged credentials`() async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let socket = OpenClawClientCredentialStore.SocketCredentials(
            path: "~/fixture.sock", token: "synthetic-retained", updatedAtMs: 7)
        let seeded = try OpenClawClientCredentialStore(rootURL: root)
        _ = try seeded.createSocketCredentials(socket)
        seeded.close()
        let ownerURL = try OpenClawNativeStateAdmission.processOwnerURL(
            databaseURL: root.appendingPathComponent("state/openclaw.sqlite"), uid: getuid())
        try FileManager.default.createDirectory(
            at: ownerURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: ownerURL) }
        try JSONSerialization.data(withJSONObject: [
            "pid": getpid(), "createdAt": "2026-12-08T00:00:00.000Z",
            "configPath": root.appendingPathComponent("openclaw.json").path, "role": "sqlite-maintenance",
        ]).write(to: ownerURL)
        let clock = ManualTestClock()
        let admission = Admission()
        let startup = Task { @MainActor in
            try await ClientCredentialStartup.admitAppRoots(
                identityRoot: root,
                executionRoot: root,
                clock: clock,
                admit: { identityRoot, _ in
                    admission.attempts += 1
                    admission.custody = try AppClientCredentialCustody(roots: [identityRoot], independentRoots: [])
                })
        }
        defer { admission.custody?.close() }
        await clock.waitForSleep(after: 0)
        #expect(admission.custody == nil)
        clock.advance(by: ClientCredentialStartup.maintenanceRetryInterval)
        await clock.waitForSleep(after: 1)
        #expect(admission.attempts == 2)

        try FileManager.default.removeItem(at: ownerURL)
        clock.advance(by: ClientCredentialStartup.maintenanceRetryInterval)
        try await startup.value

        #expect(admission.attempts == 3)
        let custody = try #require(admission.custody)
        #expect(custody.owns(root: root))
        let stored = try custody.withOwner(root: root, inspection: true) { try $0.readSocketCredentials() }
        #expect(stored == socket)
    }

    @MainActor
    private final class Admission {
        var attempts = 0
        var custody: AppClientCredentialCustody?
    }

    @Test func `maintenance outlasting the bounded wait stays distinct from credential recovery`() async throws {
        let root = URL(fileURLWithPath: "/nonexistent-credential-root")
        let maintenance = OpenClawNativeStateError("synthetic maintenance", code: .busy)
        let clock = ManualTestClock()
        let admission = Admission()
        let startup = Task { @MainActor in
            try await ClientCredentialStartup.admitAppRoots(
                identityRoot: root,
                executionRoot: root,
                clock: clock,
                admit: { _, _ in
                    admission.attempts += 1
                    throw maintenance
                })
        }
        for registered in 0..<UInt64(ClientCredentialStartup.maintenanceRetryLimit) {
            await clock.waitForSleep(after: registered)
            clock.advance(by: ClientCredentialStartup.maintenanceRetryInterval)
        }
        do {
            try await startup.value
            Issue.record("Expired maintenance wait was reported as admitted")
        } catch let error as OpenClawNativeStateError {
            #expect(error.code == .busy)
            let alert = AppDelegate.credentialStartupAlert(for: error, installedService: nil)
            #expect(alert.title == "OpenClaw is waiting for state maintenance")
            #expect(!alert.message.contains("doctor --fix"))
        }
        #expect(admission.attempts == ClientCredentialStartup.maintenanceRetryLimit + 1)

        let cancelClock = ManualTestClock()
        let cancelled = Task { @MainActor in
            try await ClientCredentialStartup.admitAppRoots(
                identityRoot: root, executionRoot: root, clock: cancelClock, admit: { _, _ in throw maintenance })
        }
        await cancelClock.waitForSleep(after: 0)
        cancelled.cancel()
        await #expect(throws: CancellationError.self) { try await cancelled.value }

        let schema = OpenClawNativeStateError("Local client credential schema does not match version 1")
        let failure = Task { @MainActor in
            try await ClientCredentialStartup.admitAppRoots(
                identityRoot: root, executionRoot: root, clock: ManualTestClock(), admit: { _, _ in throw schema })
        }
        await #expect(throws: OpenClawNativeStateError.self) { try await failure.value }
        let recovery = AppDelegate.credentialStartupAlert(for: schema, installedService: nil)
        #expect(recovery.title == "OpenClaw client credentials need recovery")
    }

    @Test func `Gateway replacement failure retains its update error`() {
        let failure = StaleGatewayServiceReplacement.Failure(message: "The replacement Gateway did not start.")
        let alert = AppDelegate.credentialStartupAlert(for: failure, installedService: nil)
        #expect(alert.title == "OpenClaw could not update its Gateway")
        #expect(alert.message == failure.message)
    }

    @Test func `only a separately managed service is offered the CLI update`() {
        let refusal = ClientCredentialStartup.GatewayServiceSchemaRefusal(
            message: "Refusing a forward database schema migration: this CLI is 2026.10.5 but the Gateway " +
                "service runs 2026.10.4 from /opt/openclaw; run openclaw update (or the CLI from /opt/openclaw).")
        let external = GatewayLaunchAgentManager.InstalledServiceCLI(
            prefix: ["/opt/homebrew/bin/node", "/opt/homebrew/lib/node_modules/openclaw/openclaw.mjs"],
            sqliteLibrary: nil)
        let alert = AppDelegate.credentialStartupAlert(for: refusal, installedService: external)
        #expect(alert.title == "The macOS app and Gateway are on different versions")
        #expect(alert.message == "Run openclaw update.")
        let unknownService = AppDelegate.credentialStartupAlert(for: refusal, installedService: nil)
        #expect(unknownService.title == "OpenClaw client credentials need recovery")
        #expect(unknownService.message.contains("openclaw doctor --fix"))
        let nativeError = AppDelegate.credentialStartupAlert(
            for: OpenClawNativeStateError("Local client credential schema does not match version 1"),
            installedService: external)
        #expect(nativeError.title == unknownService.title)
        #expect(nativeError.message == unknownService.message)
    }

    @Test(arguments: [true, false])
    func `app-owned service keeps generic recovery when replacement is ineligible`(paused: Bool) {
        let root = AppProfile.current.stateDirectoryURL().appendingPathComponent("runtime/old")
        let installed = GatewayLaunchAgentManager.InstalledServiceCLI(
            prefix: [
                root.appendingPathComponent("bin/bun").path,
                root.appendingPathComponent("lib/node_modules/openclaw/openclaw.mjs").path,
            ],
            sqliteLibrary: nil)
        #expect(installed.usesAppManagedCLI)
        #expect(!StaleGatewayServiceReplacement.admits(
            connectionMode: .local, hostsLocalGateway: true, isPaused: paused,
            launchAgentUsesManagedCLI: installed.usesAppManagedCLI,
            gatewayUpdateChannel: paused ? nil : "extended-stable", installPolicy: nil,
            launchAgentWriteDisabled: false))
        let refusal = ClientCredentialStartup.GatewayServiceSchemaRefusal(message: "run openclaw update")
        let alert = AppDelegate.credentialStartupAlert(for: refusal, installedService: installed)
        #expect(alert.title == "OpenClaw client credentials need recovery")
        #expect(alert.message.contains("openclaw doctor --fix"))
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
