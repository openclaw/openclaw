import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing
@testable import OpenClaw

struct ChatInfoMachineTests {
    private func session(state: String, runner: String?, recovery: String? = nil) throws -> OpenClawChatSessionEntry {
        let runner = runner.map { ",\"runner\":\($0)" } ?? ""
        let recovery = recovery.map { ",\"recoveryAction\":\"\($0)\"" } ?? ""
        let json = """
        {"key":"agent:main:work","kind":"direct","updatedAt":1,"agentId":"main",
         "placement":{"state":"\(state)","generation":3,"createdAtMs":1,"updatedAtMs":1,
          "stateChangedAtMs":1\(runner)\(recovery)}}
        """
        return try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(json.utf8))
    }

    @Test func `a session on a device offers its machine`() throws {
        let machine = try #require(ChatInfoMachine(session: self.session(
            state: "active", runner: #"{"kind":"device","status":"available","deviceId":"d1"}"#)))
        #expect(machine.deviceID == "d1")
        #expect(machine.online)
        #expect(machine.generation == 3)
        #expect(machine.agentID == "main")
    }

    @Test func `an offline device stays listed but not online`() throws {
        let machine = try ChatInfoMachine(session: self.session(
            state: "active", runner: #"{"kind":"device","status":"offline","deviceId":"d1"}"#))
        #expect(machine?.online == false)
    }

    @Test func `local, reclaimed, restartable and cloud sessions have no machine row`() throws {
        let device = #"{"kind":"device","status":"available","deviceId":"d1"}"#
        #expect(try ChatInfoMachine(session: self.session(state: "local", runner: nil)) == nil)
        #expect(try ChatInfoMachine(session: self.session(state: "reclaimed", runner: device)) == nil)
        #expect(try ChatInfoMachine(session: self.session(state: "failed", runner: device, recovery: "restart")) == nil)
        #expect(try ChatInfoMachine(session: self.session(state: "active", runner: nil)) == nil)
    }

    @Test func `a running reply keeps the session from being stopped`() throws {
        let device = #"{"kind":"device","status":"available","deviceId":"d1"}"#
        #expect(try ChatInfoMachine(session: self.session(state: "active", runner: device))?.running == false)
        #expect(try ChatInfoMachine(session: self.session(state: "active", runner: device), pendingRuns: 1)?
            .running == true)
    }

    @Test func `a permission refusal says why and offers no retry`() {
        let refusal = GatewayResponseError(
            method: "sessions.reclaim", code: "FORBIDDEN", message: "missing scope: operator.write", details: nil)
        #expect(ChatInfoMachine.failure(refusal).retries == false)
        let lost = GatewayResponseError(method: "sessions.reclaim", code: "UNAVAILABLE", message: nil, details: nil)
        #expect(ChatInfoMachine.failure(lost).retries)
    }
}
