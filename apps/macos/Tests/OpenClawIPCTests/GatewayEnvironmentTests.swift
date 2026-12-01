import Foundation
import Testing
@testable import OpenClaw

struct GatewayEnvironmentTests {
    @Test func `semver parses common forms`() {
        #expect(Semver.parse("1.2.3") == Semver(major: 1, minor: 2, patch: 3))
        #expect(Semver.parse("  v1.2.3  \n") == Semver(major: 1, minor: 2, patch: 3))
        #expect(Semver.parse("v2.0.0") == Semver(major: 2, minor: 0, patch: 0))
        #expect(Semver.parse("3.4.5-beta.1") == Semver(major: 3, minor: 4, patch: 5)) // prerelease suffix stripped
        #expect(Semver.parse("2026.1.11-4") == Semver(major: 2026, minor: 1, patch: 11)) // build suffix stripped
        #expect(Semver.parse("1.0.5+build.123") == Semver(major: 1, minor: 0, patch: 5)) // metadata suffix stripped
        #expect(Semver.parse("v1.2.3+build.9") == Semver(major: 1, minor: 2, patch: 3))
        #expect(Semver.parse("1.2.3+build.123") == Semver(major: 1, minor: 2, patch: 3))
        #expect(Semver.parse("1.2.3-rc.1+build.7") == Semver(major: 1, minor: 2, patch: 3))
        #expect(Semver.parse("v1.2.3-rc.1") == Semver(major: 1, minor: 2, patch: 3))
        #expect(Semver.parse("1.2.0") == Semver(major: 1, minor: 2, patch: 0))
        #expect(Semver.parse(nil) == nil)
        #expect(Semver.parse("invalid") == nil)
        #expect(Semver.parse("1.2") == nil)
        #expect(Semver.parse("1.2.x") == nil)
        // Product-prefixed output from `openclaw --version` should NOT parse as semver
        // (the prefix must be stripped by the caller, not the parser).
        #expect(Semver.parse("OpenClaw 2026.3.23-1") == nil)
    }

    @Test func `gateway version output strips product prefix before parsing`() {
        let normalized = GatewayEnvironment.normalizeGatewayVersionOutput("  OpenClaw 2026.3.23-1 \n")
        #expect(normalized == "2026.3.23-1")
        #expect(Semver.parse(normalized) == Semver(major: 2026, minor: 3, patch: 23))
    }

    @Test func `gateway version output strips trailing commit hash`() {
        let normalized = GatewayEnvironment.normalizeGatewayVersionOutput("OpenClaw 2026.4.2 (d74a122)")
        #expect(normalized == "2026.4.2")
        #expect(Semver.parse(normalized) == Semver(major: 2026, minor: 4, patch: 2))

        // Pre-release suffix + commit hash combined
        let normalized2 = GatewayEnvironment.normalizeGatewayVersionOutput("OpenClaw 2026.4.2-1 (d74a122)")
        #expect(normalized2 == "2026.4.2-1")
        #expect(Semver.parse(normalized2) == Semver(major: 2026, minor: 4, patch: 2))
    }

    @Test func `a readable checkout is not ready when its selected Node cannot run it`() async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let version = GatewayEnvironment.expectedGatewayVersionString() ?? "2026.11.12"
        try Data(#"{"version":"\#(version)"}"#.utf8).write(to: root.appendingPathComponent("package.json"))
        let entry = root.appendingPathComponent("openclaw.mjs")
        try """
        if [ "$1" = --version ]; then echo 'OpenClaw \(version)'; exit 0; fi
        echo '{"cli":{"version":"\(version)","runtime":{"supported":false,"sqliteVersion":"3.53.4"}}}'
        """.write(to: entry, atomically: true, encoding: .utf8)
        let node = root.appendingPathComponent("node")
        try """
        #!/bin/sh
        if [ "$1" = --version ]; then echo v27.0.0; exit 0; fi
        exec /bin/sh "$@"
        """.write(to: node, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: node.path)

        await TestIsolation.withIsolatedState(defaults: ["openclaw.gatewayProjectRootPath": root.path]) {
            let status = await GatewayEnvironment.resolveEnvironment(searchPaths: [root.path])
            guard case .error = status.kind else {
                Issue.record("Expected checkout runtime rejection")
                return
            }
            #expect(status.nodeVersion == "27.0.0")
            #expect(status.gatewayVersion == nil)
        }
    }

    @Test func `failed gateway probe cannot validate version output from a broken executable`() async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let gateway = root.appendingPathComponent("openclaw")
        try "#!/bin/sh\necho OpenClaw 2026.7.30\nexit 1\n"
            .write(to: gateway, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: gateway.path)

        let status = await CLIInstaller.status(
            location: gateway.path, expectedVersion: nil, preferredPaths: [root.path, "/usr/bin", "/bin"])

        #expect(status == .unusable(location: gateway.path))
    }

    @Test func `broken global gateway remains an actionable error beside a valid checkout`() async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let bin = root.appendingPathComponent("node_modules/.bin", isDirectory: true)
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
        let node = bin.appendingPathComponent("node")
        let gateway = bin.appendingPathComponent("openclaw")
        try "#!/bin/sh\necho v24.22.3\n".write(to: node, atomically: true, encoding: .utf8)
        try "#!/bin/sh\nexit 1\n".write(to: gateway, atomically: true, encoding: .utf8)
        for executable in [node, gateway] {
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        }
        let version = GatewayEnvironment.expectedGatewayVersionString() ?? "2026.7.30"
        try Data(#"{"version":"\#(version)"}"#.utf8).write(to: root.appendingPathComponent("package.json"))

        await TestIsolation.withIsolatedState(
            defaults: ["openclaw.gatewayProjectRootPath": root.path])
        {
            let gatewayStatus = await GatewayEnvironment.check()

            guard case let .error(message) = gatewayStatus.kind else {
                Issue.record("Expected an actionable gateway failure, got \(gatewayStatus)")
                return
            }
            #expect(message.contains(gateway.path))
            #expect(message.contains("repair"))
            #expect(gatewayStatus.gatewayVersion == nil)
            #expect(gatewayStatus.nodeVersion == nil)
        }
    }

    @Test func `gateway version probe tolerates loaded host delay`() async throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let gateway = root.appendingPathComponent("openclaw")
        try "#!/bin/sh\nsleep 2.1\necho OpenClaw 2026.7.30\n"
            .write(to: gateway, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: gateway.path)

        let version = await CLIInstaller.installedVersion(
            prefix: [gateway.path], environment: ["PATH": "/usr/bin:/bin"],
            timeout: CommandResolver.versionProbeTimeout)

        #expect(version == "2026.7.30")
    }

    @Test func `semver compatibility requires same major and not older`() {
        let required = Semver(major: 2, minor: 1, patch: 0)
        #expect(Semver(major: 2, minor: 1, patch: 0).compatible(with: required))
        #expect(Semver(major: 2, minor: 2, patch: 0).compatible(with: required))
        #expect(Semver(major: 2, minor: 1, patch: 1).compatible(with: required))
        #expect(Semver(major: 2, minor: 0, patch: 9).compatible(with: required) == false)
        #expect(Semver(major: 3, minor: 0, patch: 0).compatible(with: required) == false)
        #expect(Semver(major: 1, minor: 9, patch: 9).compatible(with: required) == false)
    }

    @Test func `gateway port defaults and respects override`() async {
        let configPath = TestIsolation.tempConfigPath()
        await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": configPath],
            defaults: ["gatewayPort": nil])
        {
            let defaultPort = GatewayEnvironment.gatewayPort()
            #expect(defaultPort == 18789)

            AppDefaults.standard.set(19999, forKey: "gatewayPort")
            #expect(GatewayEnvironment.gatewayPort() == 19999)
        }
    }

    @Test(arguments: ["work", "dev"])
    func `named profiles derive stable distinct gateway ports after explicit precedence`(name: String) {
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": name])
        let personal = AppProfile(environment: ["OPENCLAW_PROFILE": "personal"])
        let workPort = GatewayEnvironment.resolvedGatewayPort(
            environment: [:],
            configPort: nil,
            storedPort: 0,
            profile: profile)
        if name == "dev" {
            #expect(workPort == 19001)
        } else {
            #expect((20000..<60000).contains(workPort))
        }
        #expect(workPort == profile.defaultGatewayPort)
        #expect(workPort != personal.defaultGatewayPort)
        #expect(GatewayEnvironment.resolvedGatewayPort(
            environment: ["OPENCLAW_GATEWAY_PORT": "21001"],
            configPort: 22001,
            storedPort: 23001,
            profile: profile) == 21001)
        #expect(GatewayEnvironment.resolvedGatewayPort(
            environment: [:],
            configPort: 22001,
            storedPort: 23001,
            profile: profile) == 22001)
        #expect(GatewayEnvironment.resolvedGatewayPort(
            environment: [:],
            configPort: nil,
            storedPort: 23001,
            profile: profile) == 23001)
        #expect(GatewayEnvironment.resolvedGatewayPort(
            environment: ["OPENCLAW_GATEWAY_PORT": "65536"],
            configPort: 22001,
            storedPort: 23001,
            profile: profile) == 22001)
        #expect(GatewayEnvironment.resolvedGatewayPort(
            environment: [:],
            configPort: 65536,
            storedPort: 23001,
            profile: profile) == 23001)
        #expect(GatewayEnvironment.resolvedGatewayPort(
            environment: [:],
            configPort: nil,
            storedPort: 65536,
            profile: profile) == profile.defaultGatewayPort)
        #expect(AppProfile(environment: [:]).defaultGatewayPort == 18789)
    }
}
