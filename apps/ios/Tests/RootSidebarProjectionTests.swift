import Foundation
import OpenClawChatUI
import Testing
@testable import OpenClaw

@MainActor
struct RootSidebarProjectionTests {
    @Test func `ordinary selections reuse sections without hiding visibility changes`() throws {
        let model = RootSidebarModel()
        let now = Date(timeIntervalSince1970: 1_600_000_000)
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
        #if DEBUG
        #expect(model.sectionBuildCount == 1)
        #endif
        inputs.currentSessionKey = "agent:main:second"
        let second = model.sections(inputs)
        #expect(first == second)
        for key in ["agent:main:first", "agent:main:second", "agent:main:first"] {
            var selection = inputs
            selection.currentSessionKey = key
            #expect(model.sections(selection) == first)
        }
        #if DEBUG
        #expect(model.sectionBuildCount == 1)
        #endif

        func project(_ value: RootSidebarModel.SectionInputs) -> [ChatSessionSidebarModel.Section] {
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
            let actual = model.sections(value)
            #expect(actual == expected)
            return actual
        }
        func expectChange(
            from initial: RootSidebarModel.SectionInputs,
            _ change: (inout RootSidebarModel.SectionInputs) -> Void)
        {
            let before = project(initial)
            #if DEBUG
            let buildsBefore = model.sectionBuildCount
            #endif
            var changed = initial
            change(&changed)
            #expect(project(changed) != before)
            #if DEBUG
            #expect(model.sectionBuildCount == buildsBefore + 1)
            #endif
        }

        var missing = inputs
        missing.currentSessionKey = "agent:main:missing"
        missing.rosterIsComplete = false
        expectChange(from: missing) { $0.rosterIsComplete = true }

        var searching = inputs
        searching.query = "Alpha"
        expectChange(from: searching) { $0.query = "Beta" }

        var scoped = inputs
        scoped.currentSessionKey = "main"
        expectChange(from: scoped) { $0.activeAgentID = "other" }

        var routed = inputs
        routed.currentSessionKey = "agent:main:main"
        routed.rosterIsComplete = false
        expectChange(from: routed) { $0.sessionRoutingContract = "per-sender|first|main" }
        expectChange(from: inputs) { $0.now = now.addingTimeInterval(101) }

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
        variant { $0.sessions[0].label = "Renamed" }
        variant { $0.sessions[0].archivedAt = 200 }
        variant { $0.mainSessionKey = "agent:main:first" }
        variant { $0.groups = [.init(name: "Work", position: 0)] }
        variant { $0.personalPins = IOSSidebarPins(entries: ["session:agent:main:second"]) }
        for value in variants {
            _ = project(value)
            #expect(project(inputs) == first)
        }
    }
}
