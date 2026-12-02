import Foundation
import Testing
@testable import OpenClaw

@MainActor
struct StaleGatewayServiceReplacementTests {
    private final class Recorder {
        var steps: [String] = []
    }

    private func replacement(
        _ recorder: Recorder,
        restartError: String? = nil,
        publishError: Error? = nil) -> StaleGatewayServiceReplacement
    {
        StaleGatewayServiceReplacement(
            publish: {
                recorder.steps.append("publish")
                if let publishError { throw publishError }
            },
            restart: { recorder.steps.append("restart"); return restartError },
            settle: { recorder.steps.append("settle") })
    }

    @Test func `this build is published and restarted before the trial settles`() async throws {
        let recorder = Recorder()
        try await self.replacement(recorder).run()
        #expect(recorder.steps == ["publish", "restart", "settle"])
    }

    @Test func `a refused restart reports a Gateway update failure without waiting`() async throws {
        let recorder = Recorder()
        await #expect(throws: StaleGatewayServiceReplacement.Failure.self) {
            try await self.replacement(recorder, restartError: "restart refused").run()
        }
        #expect(recorder.steps == ["publish", "restart"])
    }

    @Test func `a refused publication leaves the previous service alone`() async throws {
        let recorder = Recorder()
        let error = await #expect(throws: StaleGatewayServiceReplacement.Failure.self) {
            try await self.replacement(
                recorder, publishError: GatewayHostingError(message: "synthetic check failure")).run()
        }
        #expect(error?.message == "synthetic check failure")
        #expect(recorder.steps == ["publish"])
    }

    @Test(arguments: ["committed", "rolled-back", "pending"])
    func `the launcher's trial record decides the outcome`(phase: String) async throws {
        let releases = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: releases) }
        try Data(#"{"phase":"\#(phase)","outcome":{"reason":"synthetic exit 78"}}"#.utf8)
            .write(to: releases.appendingPathComponent(".trial"))
        let settle = { try await StaleGatewayServiceReplacement.awaitTrial(
            releases: releases, deadline: Date().addingTimeInterval(0.2), poll: .milliseconds(20)) }
        if phase == "committed" {
            try await settle()
            return
        }
        let error = await #expect(throws: StaleGatewayServiceReplacement.Failure.self) { try await settle() }
        #expect(error?.message.contains(phase == "rolled-back" ? "synthetic exit 78" : "in time") == true)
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

}
