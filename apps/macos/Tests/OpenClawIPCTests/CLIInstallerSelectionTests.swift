import Foundation
import Testing
@testable import OpenClaw

@Suite(.serialized)
@MainActor
struct CLIInstallerSelectionTests {
    private let externalCLI = "/opt/external/bin/openclaw"

    @Test func `managed inspection keeps the selected external CLI`() async throws {
        try await self.withManagedCLI { managed, homeDirectory in
            let inspected = await CLIInstaller.managedStatus(
                usesBundledRuntime: false,
                homeDirectory: homeDirectory)
            #expect(inspected == .ready(location: managed.path, version: self.fixtureVersion))
            #expect(AppDefaults.standard.string(forKey: cliValidatedExecutableKey) == self.externalCLI)
            #expect(AppDefaults.standard.string(forKey: cliValidatedVersionKey) == "2026.1.1")
        }
    }

    @Test(arguments: [true, false])
    func `managed update selects its CLI only after verification`(_ succeeds: Bool) async throws {
        try await self.withManagedCLI { managed, homeDirectory in
            let outcome = try await CLIInstaller.updateManaged(
                targetVersion: succeeds ? self.fixtureVersion : "2099.1.1",
                restartGateway: false,
                homeDirectory: homeDirectory,
                installedCLI: GatewayLaunchAgentManager.InstalledServiceCLI(
                    prefix: [managed.path],
                    sqliteLibrary: nil,
                    serviceAuthority: GatewayLaunchAgentManager.gatewayServiceAuthority(
                        stateDirectory: homeDirectory,
                        homeDirectory: homeDirectory)),
                statusHandler: { _ in })

            if succeeds {
                #expect(outcome == .success(fromVersion: "2026.8.1", toVersion: self.fixtureVersion))
                #expect(AppDefaults.standard.string(forKey: cliValidatedExecutableKey) == managed.path)
                #expect(AppDefaults.standard.string(forKey: cliValidatedVersionKey) == self.fixtureVersion)
            } else {
                guard case .failure = outcome else {
                    Issue.record("A failed version verification must fail the update")
                    return
                }
                #expect(AppDefaults.standard.string(forKey: cliValidatedExecutableKey) == self.externalCLI)
                #expect(AppDefaults.standard.string(forKey: cliValidatedVersionKey) == "2026.1.1")
            }
        }
    }

    private func withManagedCLI(_ body: (URL, URL) async throws -> Void) async throws {
        let root = try makeTempDirForTests().resolvingSymlinksInPath()
        defer { try? FileManager.default.removeItem(at: root) }
        let managed = URL(fileURLWithPath: CLIInstaller.managedExecutableLocation(homeDirectory: root))
        try makeExecutableForTests(at: managed)
        try """
        #!/bin/sh
        if [ "$1" = "--version" ]; then
          printf 'OpenClaw \(self.fixtureVersion)\\n'
        else
          printf '{"status":"ok","before":{"version":"2026.8.1"}}\\n'
        fi

        """.write(to: managed, atomically: false, encoding: .utf8)
        let node = managed.deletingLastPathComponent().appendingPathComponent("node")
        try makeExecutableForTests(at: node)
        try "#!/bin/sh\nprintf 'v24.22.1\\n'\n".write(to: node, atomically: false, encoding: .utf8)
        let config = root.appendingPathComponent("openclaw.json")
        try "{}".write(to: config, atomically: false, encoding: .utf8)
        try await TestIsolation.withIsolatedState(
            env: ["OPENCLAW_CONFIG_PATH": config.path],
            defaults: [
                cliValidatedExecutableKey: self.externalCLI,
                cliValidatedVersionKey: "2026.1.1",
                cliInstallPolicyKey: nil,
            ]) {
                try await body(managed, root)
            }
    }

    private var fixtureVersion: String {
        GatewayEnvironment.appVersionString() ?? "2026.9.2"
    }
}
