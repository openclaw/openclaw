import Foundation
import SwiftUI
import Testing
@testable import OpenClaw

@Suite(.serialized)
@MainActor
struct TailscaleIntegrationSectionTests {
    @Test func `dashboard link uses the configured Control UI path`() async throws {
        let host = "gateway-host.tailnet-example.ts.net"
        let configPath = TestIsolation.tempConfigPath()
        defer { try? FileManager.default.removeItem(atPath: configPath) }

        try await TestIsolation.withIsolatedState(env: ["OPENCLAW_CONFIG_PATH": configPath]) {
            #expect(TailscaleIntegrationSection.dashboardURL(host: host)?.absoluteString ==
                "https://gateway-host.tailnet-example.ts.net/")

            try Data(#"{"gateway":{"controlUi":{"basePath":" control "}}}"#.utf8)
                .write(to: URL(fileURLWithPath: configPath))
            #expect(TailscaleIntegrationSection.dashboardURL(host: host)?.absoluteString ==
                "https://gateway-host.tailnet-example.ts.net/control/")
        }
    }

    @Test func `cli installation requires an executable candidate`() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let executable = tempDir.appendingPathComponent("tailscale")
        let nonExecutable = tempDir.appendingPathComponent("tailscaled")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        try Data().write(to: executable)
        try Data().write(to: nonExecutable)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)

        #expect(TailscaleService.hasExecutableCLI(at: [executable.path]))
        #expect(!TailscaleService.hasExecutableCLI(at: [nonExecutable.path]))
    }

    @Test(arguments: [false, true])
    func `local daemon status works without a GUI or a known CLI path`(cliInstalled: Bool) {
        let service = TailscaleService(isInstalled: false, isRunning: false)
        service.applyStatusEvidence(
            appInstalled: false,
            cliInstalled: cliInstalled,
            apiResponse: TailscaleService.TailscaleAPIResponse(
                status: "Running",
                deviceName: "april",
                tailnetName: "tail7a0b9.ts.net",
                iPv4: "100.66.5.88"),
            fallbackIP: "100.66.5.88")

        #expect(service.isInstalled)
        #expect(service.isRunning)
        #expect(service.tailscaleHostname == "april.tail7a0b9.ts.net")
        #expect(service.tailscaleIP == "100.66.5.88")
        #expect(service.statusError == nil)
    }

    @Test(arguments: [
        (nil, nil),
        (nil, "100.66.5.89"),
        ("100.66.5.88", nil),
        ("100.66.5.88", "100.66.5.89"),
        ("192.168.64.3", "192.168.64.3"),
    ] as [(String?, String?)])
    func `foreign or non-tailnet API status cannot identify this Mac`(apiIP: String?, fallbackIP: String?) {
        let service = TailscaleService(
            isInstalled: true,
            isRunning: true,
            tailscaleHostname: "previous.tailnet-example.ts.net",
            tailscaleIP: "100.66.5.88")
        service.applyStatusEvidence(
            appInstalled: false,
            cliInstalled: false,
            apiResponse: TailscaleService.TailscaleAPIResponse(
                status: "Running",
                deviceName: "nat-host",
                tailnetName: "tailnet-example.ts.net",
                iPv4: apiIP),
            fallbackIP: fallbackIP)

        #expect(!service.isInstalled)
        #expect(!service.isRunning)
        #expect(service.tailscaleHostname == nil)
        #expect(service.tailscaleIP == nil)
    }

    @Test(arguments: [false, true])
    func `installed cli-only tailscale without a running daemon is detected`(foreignAPI: Bool) {
        let service = TailscaleService(isInstalled: false, isRunning: false)
        service.applyStatusEvidence(
            appInstalled: false,
            cliInstalled: true,
            apiResponse: foreignAPI ? TailscaleService.TailscaleAPIResponse(
                status: "Running",
                deviceName: "nat-host",
                tailnetName: "tailnet-example.ts.net",
                iPv4: "100.66.5.77") : nil,
            fallbackIP: nil)

        #expect(service.isInstalled)
        #expect(!service.isAppInstalled)
        #expect(!service.isRunning)
        #expect(service.tailscaleHostname == nil)
        #expect(service.tailscaleIP == nil)
        #expect(service.statusError == "Please start the Tailscale daemon")
    }

    @Test func `shared cgnat address alone is not treated as a tailscale installation`() {
        let service = TailscaleService(isInstalled: false, isRunning: false)
        service.applyStatusEvidence(
            appInstalled: false,
            cliInstalled: false,
            apiResponse: nil,
            fallbackIP: "100.66.5.88")

        #expect(!service.isInstalled)
        #expect(!service.isAppInstalled)
        #expect(!service.isRunning)
        #expect(service.tailscaleHostname == nil)
        #expect(service.tailscaleIP == nil)
        #expect(service.statusError == "Tailscale is not installed")
    }

    @Test(arguments: [false, true])
    func `known cli installation can use interface fallback`(foreignAPI: Bool) {
        let service = TailscaleService(isInstalled: false, isRunning: false)
        service.applyStatusEvidence(
            appInstalled: false,
            cliInstalled: true,
            apiResponse: foreignAPI ? TailscaleService.TailscaleAPIResponse(
                status: "Running",
                deviceName: "nat-host",
                tailnetName: "tailnet-example.ts.net",
                iPv4: "100.66.5.77") : nil,
            fallbackIP: "100.66.5.88")

        #expect(service.isInstalled)
        #expect(!service.isAppInstalled)
        #expect(service.isRunning)
        #expect(service.tailscaleHostname == nil)
        #expect(service.tailscaleIP == "100.66.5.88")
        #expect(service.statusError == nil)
    }

    @Test(arguments: ["neither", "initial", "joined"])
    func `concurrent status checks share one request despite waiter cancellation`(cancelledWaiter: String) async {
        let loader = TailscaleStatusLoader()
        let completion = TailscaleStatusCompletion()
        let joinBarrier = AsyncTestGate()
        let service = TailscaleService(
            isInstalled: false,
            isRunning: true,
            appInstallationProbe: { false },
            cliInstallationProbe: { false },
            statusDataLoader: loader.load)

        let first = Task { await service.checkTailscaleStatus() }
        await loader.waitForRequestStart()
        let second = Task { @MainActor in
            // The test cannot resume on MainActor until this waiter suspends in the status check.
            joinBarrier.open()
            await service.checkTailscaleStatus()
            await completion.markFinished()
        }
        await joinBarrier.wait()
        if cancelledWaiter == "initial" {
            first.cancel()
        } else if cancelledWaiter == "joined" {
            second.cancel()
        }

        #expect(await loader.requestCount == 1)
        #expect(await completion.finishedCount == 0)

        await loader.releaseRequest()
        await first.value
        await second.value

        #expect(await completion.finishedCount == 1)
        #expect(await loader.requestWasCancelled == false)
        #expect(!service.isRunning)

        await service.checkTailscaleStatus()
        #expect(await loader.requestCount == 2)
    }

    @Test func `general tailscale hydration does not rewrite existing config`() async {
        let loaded = TailscaleIntegrationSection.loadedSettings(from: [
            "gateway": [
                "mode": "local",
                "bind": "auto",
                "tailscale": ["mode": "serve"],
                "auth": ["mode": "token", "token": "existing-token"], // pragma: allowlist secret
            ],
        ])
        var saveCount = 0
        let outcome = await TailscaleIntegrationSection.applySettingsIfChanged(
            currentSettings: loaded.snapshot,
            lastAppliedSettings: loaded.snapshot)
        { _ in
            saveCount += 1
            return .saved
        }
        #expect(outcome == .unchanged)
        #expect(saveCount == 0)
    }

    @Test(arguments: [
        ["mode": "token", "token": "existing-token"], // pragma: allowlist secret
        ["mode": "password", "password": "existing-password"], // pragma: allowlist secret
    ])
    func `turning tailscale off keeps gateway authentication`(credentials: [String: String]) async {
        let saved = SavedConfigRoot()
        let outcome = await TestIsolation.withIsolatedState(defaults: [connectionModeKey: "local"]) {
            let state = AppStateStore.shared
            let previousMode = state.connectionMode
            state.connectionMode = .local
            defer { state.connectionMode = previousMode }
            // A loaded document with no local-only save goes through the connected config.set path.
            let overrides = ConfigStore.Overrides(
                loadLocal: {
                    var auth: [String: Any] = credentials
                    auth["allowTailscale"] = true
                    return ["gateway": ["mode": "local", "tailscale": ["mode": "serve"], "auth": auth]]
                },
                saveGateway: { saved.root = $0 })
            return await ConfigStore.$scopedOverrides.withValue(overrides) {
                await TailscaleIntegrationSection.saveTailscaleSettings(
                    settings: GatewayTailscaleSettingsSnapshot(
                        mode: .off, requireCredentialsForServe: false, password: ""),
                    connectionMode: .local)
            }
        }
        let gateway = saved.root?["gateway"] as? [String: Any]

        #expect(outcome == .saved)
        #expect((gateway?["tailscale"] as? [String: Any])?["mode"] as? String == "off")
        #expect(gateway?["auth"] as? [String: String] == credentials)
    }

    @Test func `tailscale apply validates changed passwords before saving`() async {
        let settings = GatewayTailscaleSettingsSnapshot(
            mode: .funnel, requireCredentialsForServe: true, password: "  ")
        var saveCount = 0
        let outcome = await TailscaleIntegrationSection.applySettingsIfChanged(
            currentSettings: settings,
            lastAppliedSettings: nil)
        { _ in
            saveCount += 1
            return .saved
        }
        #expect(outcome == .invalid("Password required for this mode."))
        #expect(saveCount == 0)
    }
}

private actor TailscaleStatusLoader {
    private(set) var requestCount = 0
    private(set) var requestWasCancelled = false
    private var requestStartedContinuations: [CheckedContinuation<Void, Never>] = []
    private var requestContinuation: CheckedContinuation<Void, Never>?
    private var shouldSuspendRequest = true

    func load(url: URL) async throws -> (Data, URLResponse) {
        self.requestCount += 1
        for continuation in self.requestStartedContinuations {
            continuation.resume()
        }
        self.requestStartedContinuations.removeAll()
        if self.shouldSuspendRequest {
            self.shouldSuspendRequest = false
            await withCheckedContinuation { continuation in
                self.requestContinuation = continuation
            }
        }
        self.requestWasCancelled = Task.isCancelled
        let data = try JSONEncoder().encode(
            TailscaleService.TailscaleAPIResponse(
                status: "Stopped",
                deviceName: "april",
                tailnetName: "tail7a0b9.ts.net",
                iPv4: nil))
        let response = try #require(
            HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: nil,
                headerFields: nil))
        return (data, response)
    }

    func waitForRequestStart() async {
        guard self.requestCount == 0 else { return }
        await withCheckedContinuation { continuation in
            self.requestStartedContinuations.append(continuation)
        }
    }

    func releaseRequest() {
        self.requestContinuation?.resume()
        self.requestContinuation = nil
    }
}

private actor TailscaleStatusCompletion {
    private(set) var finishedCount = 0

    func markFinished() {
        self.finishedCount += 1
    }
}

@MainActor
private final class SavedConfigRoot {
    var root: [String: Any]?
}
