import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

struct ChatToolSheetStepTests {
    private static func json(_ object: [String: Any]) -> AnyCodable {
        AnyCodable(object.mapValues(AnyCodable.init))
    }

    private static let launch = ChatToolActivityItem(
        id: "spawn",
        name: "sessions_spawn",
        arguments: json(["label": "Compare flight prices"]),
        details: json(["status": "accepted", "childSessionKey": "agent:main:subagent:flights", "durationMs": 1200]),
        resultText: #"{"status":"accepted","childSessionKey":"agent:main:subagent:flights"}"#,
        state: .finished,
        liveDiffStat: nil)

    private static func step(_ item: ChatToolActivityItem, child: ChatActivityChild? = nil) -> ToolSheetStep {
        ToolSheetStep(item: item, chatName: nil, child: child, startedAt: nil)
    }

    private static func child(_ state: ChatActivityChild.State, runtimeMs: Double?) -> ChatActivityChild {
        ChatActivityChild(
            key: "agent:main:subagent:flights",
            name: "Compare flight prices",
            state: state,
            startedAt: 1000,
            endedAt: nil,
            runtimeMs: runtimeMs,
            order: 0)
    }

    @Test func `a timed-out command reads as timed out, with its recorded duration`() {
        let item = ChatToolActivityItem(
            id: "exec",
            name: "exec",
            arguments: Self.json(["command": "sleep 99"]),
            details: Self.json(["timedOut": true, "durationMs": 4000]),
            resultText: "Command timed out",
            state: .failed,
            liveDiffStat: nil)
        let step = Self.step(item)
        #expect(step.status == "Timed out")
        #expect(step.duration(now: .now) == "4s")
        #expect(step.isFailure)
    }

    @Test func `a launch keeps its own outcome and duration until the child is known`() {
        let step = Self.step(Self.launch)
        #expect(step.status == "Subagent · Launched")
        #expect(step.duration(now: .now) == "1s")
        #expect(!step.isFailure && !step.isLive)
    }

    @Test func `a known child shows its own state and run time, never the launch call's`() {
        let failed = Self.step(Self.launch, child: Self.child(.failed, runtimeMs: 247_000))
        #expect(failed.status == "Subagent · Failed")
        #expect(failed.duration(now: .now) == "4m")
        #expect(failed.isFailure)

        let working = Self.step(Self.launch, child: Self.child(.working, runtimeMs: nil))
        #expect(working.status == "Subagent · Working")
        #expect(working.duration(now: Date(timeIntervalSince1970: 31)) == "30s")
        #expect(working.isLive && !working.isFailure)
    }
}
