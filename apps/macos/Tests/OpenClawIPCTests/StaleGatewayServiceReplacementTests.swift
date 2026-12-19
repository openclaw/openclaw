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
        phase: String = "pending",
        restartError: String? = nil,
        publishError: Error? = nil) -> StaleGatewayServiceReplacement
    {
        StaleGatewayServiceReplacement(
            publish: {
                recorder.steps.append("publish")
                if let publishError { throw publishError }
                return .init(phase: phase)
            },
            restart: { recorder.steps.append("restart")
                return restartError
            },
            settle: { recorder.steps.append("settle \($0 ?? "ok")") })
    }

    @Test func `this build is published and restarted before the trial settles`() async throws {
        let recorder = Recorder()
        try await self.replacement(recorder).run()
        #expect(recorder.steps == ["publish", "restart", "settle ok"])
    }

    @Test func `a kept newer serving release is neither restarted nor settled`() async throws {
        let recorder = Recorder()
        try await self.replacement(recorder, phase: "kept").run()
        #expect(recorder.steps == ["publish"])
    }

    @Test func `a prior commit cannot settle a refused restart`() async throws {
        let recorder = Recorder()
        let replacement = self.replacement(recorder, phase: "committed", restartError: "restart refused")
        let error = await #expect(throws: StaleGatewayServiceReplacement.Failure.self) { try await replacement.run() }
        #expect(error?.message == "restart refused")
        #expect(recorder.steps == ["publish", "restart"])
    }

    @Test func `a matching direct service still needs its pending handoff`() async throws {
        let state = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: state) }
        let runtime = BundledRuntime(root: state.appendingPathComponent("runtime/current-build"))
        let service = GatewayLaunchAgentManager.InstalledServiceCLI(
            prefix: runtime.cliCommand, sqliteLibrary: runtime.sqliteLibrary.path)
        func needsHandoff() async -> Bool {
            await StaleGatewayServiceReplacement.needsHandoff(service, buildID: "current-build", state: state)
        }
        #expect(service.matchesBundledRuntime(runtime))
        #expect(await needsHandoff() == false)
        let releases = state.appendingPathComponent("git-install/releases")
        try FileManager.default.createDirectory(at: releases, withIntermediateDirectories: true)
        let pending = #"{"phase":"pending","target":"releases/current-build/openclaw"}"#
        try Data(pending.utf8).write(to: releases.appendingPathComponent(".trial"))
        #expect(await needsHandoff())
    }

    @Test func `a staged launcher needs a retry only for a running direct app service`() throws {
        let root = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: root) }
        let authority = try GatewayLaunchAgentManager.gatewayServiceAuthority(stateDirectory: root, homeDirectory: root)
        let bun = root.appendingPathComponent("runtime/service/bun").path
        func needsRetry(_ entry: String, executable: String) -> Bool {
            let job = """
            \tpath = \(authority.plist.path)
            \tstate = running
            \tprogram = \(executable)
            \targuments = {
            \t\t\(executable)
            \t\t\(entry)
            \t\tgateway
            \t}
            """
            return GatewayLaunchAgentManager.runsDirectGateway(job, authority: authority, stateDirectory: root)
        }
        let direct = root.appendingPathComponent("git-install/releases/build/openclaw/dist/index.js").path
        #expect(needsRetry(direct, executable: bun))
        #expect(!needsRetry(root.appendingPathComponent("git-install/openclaw-launcher.mjs").path, executable: bun))
        #expect(!needsRetry(direct, executable: "/opt/bin/bun"))
        #expect(!needsRetry("/opt/openclaw/dist/index.js", executable: bun))
    }

    @Test func `a restart error is left to the trial settlement`() async throws {
        let recorder = Recorder()
        try await self.replacement(recorder, restartError: "health wait timed out").run()
        #expect(recorder.steps == ["publish", "restart", "settle health wait timed out"])
    }

    @Test(arguments: [("pending", true), ("trial", false)])
    func `a restart error fails only a trial the launcher never started`(phase: String, fails: Bool) async throws {
        let releases = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: releases) }
        let trial = releases.appendingPathComponent(".trial")
        try Data(#"{"phase":"\#(phase)"}"#.utf8).write(to: trial)
        let started = Date()
        let startGrace: TimeInterval = fails ? 0.1 : 0
        var committed = false
        let settle = {
            try await StaleGatewayServiceReplacement.awaitTrial(
                releases: releases,
                restartError: "restart refused",
                deadline: started.addingTimeInterval(30),
                startGrace: startGrace)
            { @MainActor in
                if fails {
                    try await Task.sleep(for: .milliseconds(100))
                    return
                }
                try #require(!committed)
                try Data(#"{"phase":"committed"}"#.utf8).write(to: trial)
                committed = true
            }
        }
        if fails {
            let error = await #expect(throws: StaleGatewayServiceReplacement.Failure.self) { try await settle() }
            #expect(error?.message == "restart refused")
            #expect(Date().timeIntervalSince(started) >= startGrace)
        } else {
            try await settle()
            #expect(committed)
        }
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
        let settle = {
            try await StaleGatewayServiceReplacement.awaitTrial(
                releases: releases,
                deadline: Date().addingTimeInterval(0.2),
                waitForNextPoll: { try await Task.sleep(for: .milliseconds(20)) })
        }
        if phase == "committed" {
            try await settle()
            return
        }
        let error = await #expect(throws: StaleGatewayServiceReplacement.Failure.self) { try await settle() }
        if phase == "rolled-back" {
            #expect(error?.message.contains("Quit and reopen OpenClaw") == true)
            #expect(error?.message.contains("synthetic exit 78") == false)
        } else {
            #expect(error?.message.contains("in time") == true)
        }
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
