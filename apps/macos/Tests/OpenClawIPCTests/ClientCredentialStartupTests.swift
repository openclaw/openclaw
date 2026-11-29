import Foundation
import OpenClawNativeState
import Testing
@testable import OpenClaw

@MainActor
struct ClientCredentialStartupTests {
    @Test(arguments: ["default", "credential-fixture"])
    func `startup uses the matching bundled owner and explicit execution root`(_ profileName: String) async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": profileName])
        try await ClientCredentialStartup.prepare(
            executionRoot: fixture.executionRoot,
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
                executionRoot: fixture.executionRoot,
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
                executionRoot: fixture.executionRoot,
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
                executionRoot: fixture.executionRoot,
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
                executionRoot: fixture.executionRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: environment)
            Issue.record("An incompatible build was admitted to credential startup")
        } catch {
            #expect(error.localizedDescription.contains("Install a compatible OpenClaw app"))
            #expect(error.localizedDescription.contains("schema 40"))
            #expect(error.localizedDescription.contains("schema 36"))
        }
        #expect(!FileManager.default.fileExists(atPath: fixture.externalMarker.path))
    }

    @Test(arguments: [false, true])
    func `shared roots prepare only once`(aliased: Bool) async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try? FileManager.default.removeItem(at: fixture.capture)
        // After execution-root preparation the shared root holds a positive-schema
        // state file; a symlink alias must still count as the same root.
        let executionStateDir = fixture.executionRoot.appendingPathComponent("state", isDirectory: true)
        try FileManager.default.createDirectory(at: executionStateDir, withIntermediateDirectories: true)
        try Self.writePositiveSchemaStateFile(
            at: executionStateDir.appendingPathComponent("openclaw.sqlite"), schemaVersion: 15)
        var identityRoot = fixture.executionRoot
        if aliased {
            let alias = fixture.root.appendingPathComponent("identity alias")
            try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: fixture.executionRoot)
            identityRoot = alias
        }
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": "default"])
        try await ClientCredentialStartup.prepare(
            executionRoot: fixture.executionRoot,
            identityRoot: identityRoot,
            configURL: fixture.configURL,
            bundle: fixture.bundle,
            profile: profile,
            environment: fixture.environment)
        let observed = try String(contentsOf: fixture.capture, encoding: .utf8)
            .split(separator: "\n").map(String.init)
        #expect(observed == Self.expectedDefaultInvocation(root: fixture.executionRoot, fixture: fixture))
    }

    @Test func `version-zero independent identity root does not trigger a second preparation`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try? FileManager.default.removeItem(at: fixture.capture)
        let identityStateDir = fixture.identityRoot.appendingPathComponent("state", isDirectory: true)
        try FileManager.default.createDirectory(at: identityStateDir, withIntermediateDirectories: true)
        try Self.writeVersionZeroNativeSource(at: identityStateDir.appendingPathComponent("openclaw.sqlite"))
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": "default"])
        try await ClientCredentialStartup.prepare(
            executionRoot: fixture.executionRoot,
            identityRoot: fixture.identityRoot,
            configURL: fixture.configURL,
            bundle: fixture.bundle,
            profile: profile,
            environment: fixture.environment)
        let observed = try String(contentsOf: fixture.capture, encoding: .utf8)
            .split(separator: "\n").map(String.init)
        #expect(observed == Self.expectedDefaultInvocation(root: fixture.executionRoot, fixture: fixture))
    }

    @Test func `positive-schema independent identity root triggers a second preparation`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try? FileManager.default.removeItem(at: fixture.capture)
        let identityStateDir = fixture.identityRoot.appendingPathComponent("state", isDirectory: true)
        try FileManager.default.createDirectory(at: identityStateDir, withIntermediateDirectories: true)
        try Self.writePositiveSchemaStateFile(at: identityStateDir.appendingPathComponent("openclaw.sqlite"), schemaVersion: 15)
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": "default"])
        try await ClientCredentialStartup.prepare(
            executionRoot: fixture.executionRoot,
            identityRoot: fixture.identityRoot,
            configURL: fixture.configURL,
            bundle: fixture.bundle,
            profile: profile,
            environment: fixture.environment)
        let observed = try String(contentsOf: fixture.capture, encoding: .utf8)
            .split(separator: "\n").map(String.init)
        #expect(observed == Self.expectedDefaultInvocation(root: fixture.executionRoot, fixture: fixture)
            + Self.expectedDefaultInvocation(root: fixture.identityRoot, fixture: fixture))
    }

    @Test func `execution root failure does not attempt identity root preparation`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try? FileManager.default.removeItem(at: fixture.capture)
        let identityStateDir = fixture.identityRoot.appendingPathComponent("state", isDirectory: true)
        try FileManager.default.createDirectory(at: identityStateDir, withIntermediateDirectories: true)
        try Self.writePositiveSchemaStateFile(at: identityStateDir.appendingPathComponent("openclaw.sqlite"), schemaVersion: 15)
        var environment = fixture.environment
        environment["TEST_EXIT_CODE"] = "7"
        do {
            try await ClientCredentialStartup.prepare(
                executionRoot: fixture.executionRoot,
                identityRoot: fixture.identityRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: AppProfile(environment: [:]),
                environment: environment)
            Issue.record("Failed execution-root preparation was reported as ready")
        } catch let error as OpenClawNativeStateError {
            #expect(error.message.contains("synthetic preparation failure"))
        }
        let observed = try String(contentsOf: fixture.capture, encoding: .utf8)
            .split(separator: "\n").map(String.init)
        #expect(observed == Self.expectedDefaultInvocation(root: fixture.executionRoot, fixture: fixture))
    }

    @Test func `identity root failure does not report startup ready`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try? FileManager.default.removeItem(at: fixture.capture)
        let identityStateDir = fixture.identityRoot.appendingPathComponent("state", isDirectory: true)
        try FileManager.default.createDirectory(at: identityStateDir, withIntermediateDirectories: true)
        try Self.writePositiveSchemaStateFile(at: identityStateDir.appendingPathComponent("openclaw.sqlite"), schemaVersion: 15)
        let counter = CounterBox()
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": "default"])
        do {
            try await ClientCredentialStartup.prepare(
                executionRoot: fixture.executionRoot,
                identityRoot: fixture.identityRoot,
                configURL: fixture.configURL,
                bundle: fixture.bundle,
                profile: profile,
                environment: fixture.environment,
                runCommand: { command, cwd, environment in
                    let n = counter.increment()
                    if n == 0 {
                        return ShellExecutor.ShellResult(
                            stdout: "", stderr: "", exitCode: 0, timedOut: false, success: true)
                    }
                    return ShellExecutor.ShellResult(
                        stdout: "", stderr: "identity-root preparation failure", exitCode: 7,
                        timedOut: false, success: false)
                })
            Issue.record("Failed identity-root preparation was reported as ready")
        } catch let error as OpenClawNativeStateError {
            #expect(error.message.contains("identity-root preparation failure"))
        }
        #expect(counter.value == 2)
    }

    @Test func `missing identity shared file does not trigger a second preparation`() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try? FileManager.default.removeItem(at: fixture.capture)
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": "default"])
        try await ClientCredentialStartup.prepare(
            executionRoot: fixture.executionRoot,
            identityRoot: fixture.identityRoot,
            configURL: fixture.configURL,
            bundle: fixture.bundle,
            profile: profile,
            environment: fixture.environment)
        let observed = try String(contentsOf: fixture.capture, encoding: .utf8)
            .split(separator: "\n").map(String.init)
        #expect(observed == Self.expectedDefaultInvocation(root: fixture.executionRoot, fixture: fixture))
    }

    // MARK: - Helpers

    /// One default-profile invocation captures four environment values followed by
    /// the four Doctor arguments: eight lines per prepared root.
    private static func expectedDefaultInvocation(root: URL, fixture: Fixture) -> [String] {
        [
            root.path,
            fixture.configURL.path,
            "default",
            fixture.app.appendingPathComponent("Contents/Resources/runtime/lib/libsqlite3.dylib").path,
            "doctor", "--client-credentials", "--fix", "--non-interactive",
        ]
    }

    private final class CounterBox: @unchecked Sendable {
        private let lock = NSLock()
        private var _value = 0
        func increment() -> Int {
            lock.lock()
            defer { lock.unlock() }
            let old = _value
            _value += 1
            return old
        }
        var value: Int {
            lock.lock()
            defer { lock.unlock() }
            return _value
        }
    }

    private static func writeVersionZeroNativeSource(at databaseURL: URL) throws {
        var header = Data(count: 100)
        header.replaceSubrange(0..<16, with: Data("SQLite format 3\0".utf8))
        header[18] = 1  // read-write
        header[19] = 1  // DELETE journal mode
        // header[60..<64] are already zero (version-zero)
        try header.write(to: databaseURL)
    }

    private static func writePositiveSchemaStateFile(at databaseURL: URL, schemaVersion: Int32) throws {
        var header = Data(count: 100)
        header.replaceSubrange(0..<16, with: Data("SQLite format 3\0".utf8))
        header[18] = 2  // WAL read format (issue scenario)
        header[19] = 2  // WAL write format
        let v = UInt32(bitPattern: schemaVersion)
        header[60] = UInt8((v >> 24) & 0xFF)
        header[61] = UInt8((v >> 16) & 0xFF)
        header[62] = UInt8((v >> 8) & 0xFF)
        header[63] = UInt8(v & 0xFF)
        try header.write(to: databaseURL)
    }

    private struct Fixture {
        let root: URL
        let app: URL
        let bundle: Bundle
        let executionRoot: URL
        let identityRoot: URL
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
                let identityRoot = root.appendingPathComponent("identity root")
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
                    identityRoot,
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
                  "$OPENCLAW_SQLITE_LIBRARY" "$@" >> "$TEST_CAPTURE"
                if [ "${TEST_EXIT_CODE:-0}" != 0 ]; then
                  printf '%s\\n' "${TEST_STDERR:-synthetic preparation failure}" >&2
                  exit "$TEST_EXIT_CODE"
                fi
                """.write(to: package.appendingPathComponent("openclaw.mjs"), atomically: true, encoding: .utf8)
                self.root = root
                self.app = app
                self.bundle = try #require(Bundle(url: app))
                self.executionRoot = executionRoot
                self.identityRoot = identityRoot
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
