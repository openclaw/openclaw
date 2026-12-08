import Foundation
import OpenClawChatUI
import Testing
@testable import OpenClaw

@MainActor
struct RootSidebarProjectionTests {
    @Test func `ordinary selections reuse sections without hiding visibility changes`() throws {
        let model = RootSidebarModel()
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func row(_ key: String, _ title: String) -> OpenClawChatSessionEntry {
            var entry = OpenClawChatSessionEntry(key: key)
            entry.label = title
            entry.updatedAt = 100
            return entry
        }
        var snoozed = row("agent:main:nap", "Later")
        snoozed.snoozedUntil = now.addingTimeInterval(100).timeIntervalSince1970 * 1000
        var inputs = RootSidebarModel.SectionInputs(
            sessions: [
                row("agent:main:first", "Alpha"),
                row("agent:main:second", "Beta"),
                row("agent:main:cron:task", "Scheduled"),
                row("agent:main:onboarding", "Setup"),
                snoozed,
            ],
            query: "",
            currentSessionKey: "agent:main:first",
            mainSessionKey: "agent:main:main",
            activeAgentID: "main",
            groups: [],
            rosterIsComplete: true,
            sessionRoutingContract: nil,
            now: now,
            personalPins: nil)
        let first = model.sections(inputs)
        try #require(!first.isEmpty)
        inputs.currentSessionKey = "agent:main:second"
        let second = model.sections(inputs)
        #expect(first == second)
        let reused = first.withUnsafeBufferPointer { left in
            second.withUnsafeBufferPointer { right in left.baseAddress == right.baseAddress }
        }
        #expect(reused)

        var variants: [RootSidebarModel.SectionInputs] = []
        func variant(_ change: (inout RootSidebarModel.SectionInputs) -> Void) {
            var value = inputs
            change(&value)
            variants.append(value)
        }
        variant { $0.currentSessionKey = "agent:main:cron:task" }
        variant { $0.currentSessionKey = "agent:main:onboarding" }
        variant { $0.currentSessionKey = "main" }
        variant { $0.currentSessionKey = "global" }
        variant { $0.currentSessionKey = "agent:main:missing"
            $0.rosterIsComplete = false
        }
        variant { $0.currentSessionKey = "agent:main:missing" }
        variant { $0.currentSessionKey = "agent:other:first"
            $0.activeAgentID = "other"
        }
        variant { $0.sessions[0].label = "Renamed" }
        variant { $0.sessions[0].archivedAt = 200 }
        variant { $0.query = "Alpha" }
        variant { $0.mainSessionKey = "agent:main:first" }
        variant { $0.groups = [.init(name: "Work", position: 0)] }
        variant { $0.now = now.addingTimeInterval(101) }
        variant { $0.personalPins = IOSSidebarPins(entries: ["session:agent:main:second"]) }
        for value in variants {
            let expected = RootSidebarModel.sections(
                sessions: value.sessions,
                query: value.query,
                currentSessionKey: value.currentSessionKey,
                mainSessionKey: value.mainSessionKey,
                activeAgentID: value.activeAgentID,
                groups: value.groups,
                rosterIsComplete: value.rosterIsComplete,
                sessionRoutingContract: value.sessionRoutingContract,
                now: value.now,
                personalPins: value.personalPins)
            #expect(model.sections(value) == expected)
            #expect(model.sections(inputs) == first)
        }
    }
}
