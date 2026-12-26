import Foundation
import Testing
@testable import OpenClaw

struct GatewayHostingTests {
    @MainActor
    @Test func `termination rejects late activation and recovery`() async {
        let manager = GatewayProcessManager()
        await manager.shutdownAppHostedGateway()
        manager.setActive(true)
        manager.setActive(true, source: .recovery)
        manager.startIfNeeded()
        #expect(manager.status == .stopped)
        #expect(!manager.hasAppHostedGateway)
    }

    @MainActor
    @Test func `selecting app hosting retires the service resume command`() async {
        await TestIsolation.withUserDefaultsValues([
            GatewayHosting.defaultsKey: nil,
            GatewayLaunchAgentManager.resumeCommandKey: nil,
        ]) {
            let manager = GatewayProcessManager()
            manager.retainedServiceCLI = .init(
                prefix: ["/profile/runtime/build/bin/bun", "/profile/runtime/build/lib/openclaw.mjs"],
                sqliteLibrary: nil)
            manager.storeHosting(.app)
            #expect(manager.retainedServiceCLI == nil)
            #expect(AppDefaults.standard.object(forKey: GatewayLaunchAgentManager.resumeCommandKey) == nil)
            #expect(AppDefaults.standard.string(forKey: GatewayHosting.defaultsKey) == "app")
        }
    }

    @Test func `paused owned Bun permits hosting changes while retained external and Node runtimes do not`() {
        let state = URL(fileURLWithPath: "/profile")
        for (runtime, entrypoint, available) in [
            ("/profile/runtime/build/bin/bun", "/profile/runtime/build/lib/openclaw.mjs", true),
            ("/profile/runtime/build/bin/bun", "/profile/lib/node_modules/openclaw/openclaw.mjs", false),
            ("/operator/bun", "/profile/runtime/build/lib/openclaw.mjs", false),
            ("/operator/node", "/profile/lib/node_modules/openclaw/openclaw.mjs", false),
            ("/profile/tools/node/bin/node", "/profile/lib/node_modules/openclaw/openclaw.mjs", false),
        ] {
            let cli = GatewayLaunchAgentManager.InstalledServiceCLI(
                prefix: [runtime, entrypoint], sqliteLibrary: nil)
            #expect(GatewayHosting.canChangeHosting(
                hasService: false,
                installedCLI: nil,
                retainedCLI: cli,
                hasRetainedMetadata: true,
                stateDirectory: state) == available)
        }
        #expect(!GatewayHosting.canChangeHosting(
            hasService: false,
            installedCLI: nil,
            retainedCLI: nil,
            hasRetainedMetadata: true,
            stateDirectory: state))
    }

    @Test func `the app's release served by the launcher permits hosting changes`() throws {
        let state = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: state) }
        let release = state.appendingPathComponent("git-install/releases/build/openclaw")
        let sibling = state.appendingPathComponent("git-install/other/build/openclaw")
        let bun = state.appendingPathComponent("runtime/service/bun").path
        func cli(_ package: URL, bun: String = bun) -> GatewayLaunchAgentManager.InstalledServiceCLI {
            .init(
                prefix: [bun, "--no-install", package.appendingPathComponent("openclaw.mjs").path],
                sqliteLibrary: nil)
        }
        func available(_ cli: GatewayLaunchAgentManager.InstalledServiceCLI) -> Bool {
            GatewayHosting.canChangeHosting(
                hasService: true,
                installedCLI: cli,
                retainedCLI: nil,
                hasRetainedMetadata: false,
                stateDirectory: state)
        }
        func mark(_ package: URL, owner: String) throws {
            try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
            try Data(#"{"schemaVersion":1,"owner":"\#(owner)","displayName":"OpenClaw","updateHint":"Update OpenClaw"}"#
                .utf8).write(to: package.appendingPathComponent("openclaw-install-owner.json"))
        }
        let seeded = BundledRuntime(root: state.appendingPathComponent("runtime/build"))
        for file in [seeded.packageRoot.appendingPathComponent("openclaw.mjs"), seeded.sqliteLibrary] {
            try FileManager.default.createDirectory(
                at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data().write(to: file)
        }
        try FileManager.default.createDirectory(at: release, withIntermediateDirectories: true)
        #expect(!available(cli(release)))
        try mark(release, owner: "desktop-app")
        #expect(!available(cli(release)))
        try mark(sibling, owner: "macos-app")
        #expect(!available(cli(sibling)))
        try mark(release, owner: "macos-app")
        #expect(available(cli(release)))
        #expect(!available(cli(release, bun: "/opt/bun")))
        // The hosting change reads the seeded package the release was cloned from.
        #expect(GatewayHosting.seededPackageCLI(cli(release), stateDirectory: state) == .init(
            prefix: cli(seeded.packageRoot).prefix, sqliteLibrary: seeded.sqliteLibrary.path))
        // Without that seed a failed change could not restore the service, so the switch stays unavailable.
        try FileManager.default.removeItem(at: seeded.sqliteLibrary)
        #expect(!available(cli(release)))
    }

    struct Fixture: Sendable {
        let stored: String?
        let bundled: Bool
        let serviceExists: Bool
        let expected: GatewayHosting
    }

    @Test(arguments: [
        Fixture(stored: nil, bundled: true, serviceExists: false, expected: .app),
        Fixture(stored: nil, bundled: true, serviceExists: true, expected: .service),
        Fixture(stored: "app", bundled: true, serviceExists: true, expected: .service),
        Fixture(stored: "app", bundled: true, serviceExists: false, expected: .app),
        Fixture(stored: "service", bundled: true, serviceExists: false, expected: .service),
        Fixture(stored: "unknown", bundled: true, serviceExists: false, expected: .app),
        Fixture(stored: "unknown", bundled: true, serviceExists: true, expected: .service),
        Fixture(stored: nil, bundled: false, serviceExists: false, expected: .service),
        Fixture(stored: nil, bundled: false, serviceExists: true, expected: .service),
        Fixture(stored: "app", bundled: false, serviceExists: false, expected: .service),
        Fixture(stored: "service", bundled: false, serviceExists: true, expected: .service),
    ])
    func `hosting preserves existing service intent while fresh bundled profiles use the app`(_ fixture: Fixture) {
        #expect(GatewayHosting.resolve(
            stored: fixture.stored,
            bundled: fixture.bundled,
            serviceExists: fixture.serviceExists) == fixture.expected)
    }
}
