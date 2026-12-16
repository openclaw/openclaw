import OpenClawKit
import Testing
@testable import OpenClawChatUI

struct ChatActivityRefreshTests {
    @MainActor @Test func `refresh keeps the current child run`() async {
        let parent = "agent:main:main"
        let key = "agent:main:dashboard:third"
        let active = OpenClawChatSessionEntry(
            key: key,
            kind: "direct",
            classification: "dashboard",
            updatedAt: 100,
            sessionId: "same",
            parentSessionKey: parent,
            status: "running",
            hasActiveRun: true,
            subagentRunState: "historical",
            startedAt: 200)
        let children = [
            OpenClawChatSessionEntry(key: "subagent:a", status: "running", startedAt: 10),
            OpenClawChatSessionEntry(key: "subagent:b", status: "queued", startedAt: 20),
            active,
            OpenClawChatSessionEntry(
                key: "agent:main:dashboard:waiting",
                classification: "dashboard",
                updatedAt: 100,
                sessionId: "waiting",
                parentSessionKey: parent,
                status: "done",
                hasActiveRun: false,
                subagentRunState: "paused",
                startedAt: 300,
                endedAt: 310),
        ]
        var partial = active
        partial.subagentRunState = nil
        var metadata = children[3]
        metadata.updatedAt = 101
        metadata.subagentRunState = nil
        let page = [partial, metadata]
        let model = OpenClawChatViewModel(sessionKey: parent, transport: TestChatTransport(
            historyResponses: [],
            listSessionsHook: { _ in
                .init(
                    ts: 210,
                    path: nil,
                    count: page.count,
                    totalCount: 100,
                    hasMore: true,
                    defaults: nil,
                    sessions: page)
            }, listChildSessionsHook: { _ in .init(rows: children, isComplete: true) }))
        func checkRoster() {
            let input = model.activityInput(approvalPending: false, showsProgress: false)
            let pill = ChatActivityRules.pills(input).first
            #expect(pill?.label == "4 working")
            #expect(pill?.avatarKeys == children.prefix(3).map(\.key))
            #expect(input.children.map(\.state) == [.working, .queued, .working, .waiting])
        }
        await model.loadActivityChildren(model.activityChildrenRequest)
        checkRoster()
        await model.fetchSessions(limit: 50)
        checkRoster()
        await model.loadActivityChildren(model.activityChildrenRequest)
        let stale = OpenClawChatSessionsChangedEvent(
            sessionKey: key,
            reason: "",
            phase: "message",
            updatedAt: 100,
            status: "done",
            hasActiveRun: false,
            startedAt: 50,
            endedAt: 90)
        _ = model.handleTransportEvent(.sessionsChanged(stale))
        checkRoster()
        _ = model.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: key,
            reason: "",
            phase: "end",
            updatedAt: 101,
            status: "done",
            hasActiveRun: false,
            startedAt: 190,
            endedAt: 250)))
        #expect(model.activityChildren.roster.map(\.state) == [.working, .queued, .done, .waiting])
        _ = model.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: key,
            reason: "",
            phase: "start",
            updatedAt: 102,
            status: "running",
            hasActiveRun: true,
            startedAt: 260)))
        checkRoster()
    }

    @Test func `a separate turn does not settle a paused delegation`() {
        let parent = "agent:main:main"
        var row = OpenClawChatSessionEntry(
            key: "agent:main:dashboard:waiting",
            sessionId: "waiting",
            parentSessionKey: parent,
            status: "done",
            hasActiveRun: false,
            subagentRunState: "paused",
            startedAt: 100,
            endedAt: 150)
        var children = ChatActivityChildren()
        children.receive(.init(rows: [row], isComplete: true))
        row.subagentRunState = nil
        row.startedAt = 200
        row.endedAt = nil
        row.status = "running"
        row.hasActiveRun = true
        children.observe(page: [row], parentKey: parent, advertised: [])
        #expect(children.roster.first?.state == .working)
        row.status = "done"
        row.hasActiveRun = false
        row.endedAt = 250
        children.observe(page: [row], parentKey: parent, advertised: [])
        #expect(children.roster.first?.state == .waiting)
        row.subagentRunState = "historical"
        children.receive(.init(rows: [row], isComplete: true))
        #expect(children.roster.first?.state == .done)
    }
}
