import Foundation
import Observation
import OpenClawKit
import OpenClawProtocol
import Synchronization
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

    enum OtherChatWork: CaseIterable { case starts, openedMidRun, openedOutsideList, startsWhileReconnecting }

    @MainActor @Test(arguments: OtherChatWork.allCases)
    func `work started by another chat shows while it runs`(_ work: OtherChatWork) async throws {
        let openedMidRun = work == .openedMidRun || work == .openedOutsideList
        let listed = work != .openedOutsideList
        let session = "agent:main:main"
        let row = OpenClawChatSessionEntry(
            key: session, updatedAt: 100, sessionId: "one", hasActiveRun: openedMidRun)
        let model = OpenClawChatViewModel(sessionKey: session, transport: TestChatTransport(
            historyResponses: [],
            listSessionsHook: { _ in
                .init(ts: 1, path: nil, count: listed ? 1 : 0, defaults: nil, sessions: listed ? [row] : [])
            }))
        defer { model.detachTransport() }
        await model.fetchSessions(limit: 50)
        if !listed { model.retainedActiveSession = row }
        let held: Set<String> = work == .startsWhileReconnecting ? ["run-held"] : []
        model.pendingRuns = held
        model.holdRunsAcrossGap()

        func receive(_ seq: Int, _ stream: String, in key: String, _ data: [String: String]) throws {
            let name = stream == "tool" ? "session.tool" : "agent"
            let frame = EventFrame(type: "event", event: name, payload: AnyCodable([
                "runId": AnyCodable("run-\(key)"), "seq": AnyCodable(seq), "stream": AnyCodable(stream),
                "ts": AnyCodable(1000 + seq), "sessionKey": AnyCodable(key), "agentId": AnyCodable("main"),
                "data": AnyCodable(data.mapValues { AnyCodable($0) }),
            ]))
            try model.handleTransportEvent(#require(OpenClawChatGatewayPayloadCodec.event(from: frame)))
        }
        for (offset, key) in ["agent:main:other", session].enumerated() {
            if !openedMidRun { try receive(1 + offset, "lifecycle", in: key, ["phase": "start"]) }
            try receive(3 + offset, "item", in: key, [
                "kind": "preamble", "itemId": "note-\(offset)", "phase": "end", "progressText": "Reading the report",
            ])
            try receive(5 + offset, "tool", in: key, ["phase": "start", "name": "exec", "toolCallId": "call-\(offset)"])
            #expect(model.pendingRuns == (offset == 0 ? held : ["run-\(session)"]))
        }
        #expect(model.narration.projecting([]).map(\.rawText) == ["Reading the report"])
        #expect(Array(model.turnToolCallsById.keys) == ["call-1"])
    }

    @MainActor @Test(arguments: [nil, "exec"])
    func `a run's start event says what woke it`(source: String?) throws {
        let session = "agent:main:main"
        let model = OpenClawChatViewModel(sessionKey: session, transport: TestChatTransport(historyResponses: []))
        defer { model.detachTransport() }
        for key in ["agent:main:other", session] {
            var data = ["phase": AnyCodable("start")]
            if let source { data["continuation"] = AnyCodable(["source": AnyCodable(source)]) }
            let frame = EventFrame(type: "event", event: "agent", payload: AnyCodable([
                "runId": AnyCodable("run-\(key)"), "seq": AnyCodable(1), "stream": AnyCodable("lifecycle"),
                "ts": AnyCodable(1000), "sessionKey": AnyCodable(key), "agentId": AnyCodable("main"),
                "data": AnyCodable(data),
            ]))
            try model.handleTransportEvent(#require(OpenClawChatGatewayPayloadCodec.event(from: frame)))
            #expect(model.liveWake?.runID == (key == session && source != nil ? "run-\(session)" : nil))
        }
        #expect(model.liveWake?.source == source)
        #expect(model.liveWake?.at == source.map { _ in 1000 })
    }

    @MainActor @Test(arguments: [false, true])
    func `work that carries the chat's own ID is not followed as a separate run`(openedMidRun: Bool) async {
        let session = "agent:main:main"
        let row = OpenClawChatSessionEntry(
            key: session, updatedAt: 100, sessionId: "one", hasActiveRun: openedMidRun)
        let model = OpenClawChatViewModel(sessionKey: session, transport: TestChatTransport(
            historyResponses: [],
            listSessionsHook: { _ in
                .init(ts: 1, path: nil, count: 1, defaults: nil, sessions: [row])
            }))
        defer { model.detachTransport() }
        model.sessionId = "one"
        await model.fetchSessions(limit: 50)

        model.handleTransportEvent(.agent(OpenClawAgentEventPayload(
            runId: "one",
            seq: 1,
            stream: openedMidRun ? "tool" : "lifecycle",
            ts: 1001,
            data: ["phase": AnyCodable("start"), "name": AnyCodable("exec"), "toolCallId": AnyCodable("call-1")],
            sessionKey: session,
            agentId: "main")))
        #expect(model.pendingRuns.isEmpty)
    }

    @MainActor @Test func `events that change nothing do not notify activity readers`() async {
        let parent = "agent:main:main"
        let child = OpenClawChatSessionEntry(
            key: "agent:main:subagent:one",
            updatedAt: 100,
            sessionId: "one",
            parentSessionKey: parent,
            status: "running",
            subagentRunState: "active",
            startedAt: 50)
        let model = OpenClawChatViewModel(sessionKey: parent, transport: TestChatTransport(
            historyResponses: [],
            listSessionsHook: { _ in
                .init(ts: 1, path: nil, count: 1, defaults: nil, sessions: [child])
            }))
        defer { model.detachTransport() }
        model.sessionId = "run-1"
        await model.fetchSessions(limit: 50)
        #expect(model.activityChildren.rows.keys.contains(child.key))

        func send(_ seq: Int, _ stream: String, _ data: [String: AnyCodable]) {
            model.handleTransportEvent(.agent(OpenClawAgentEventPayload(
                runId: "run-1", seq: seq, stream: stream, ts: 1000 + seq, data: data)))
        }
        func edit(_ phase: String, _ extra: [String: AnyCodable]) -> [String: AnyCodable] {
            extra.merging([
                "phase": AnyCodable(phase),
                "name": AnyCodable("apply_patch"),
                "toolCallId": AnyCodable("tool-1"),
            ]) { _, new in new }
        }
        func diff(added: Int) -> [String: AnyCodable] {
            ["diff": AnyCodable(["added": AnyCodable(added), "removed": AnyCodable(4)])]
        }
        send(1, "tool", edit("start", ["args": AnyCodable(["patch": "*** Begin Patch"])]))
        send(2, "tool", edit("input_delta", diff(added: 12)))
        #expect(model.turnToolCallsById["tool-1"]?.diffStat == ChatToolDiffStat(added: 12, removed: 4))

        let children = Mutex(0)
        let calls = Mutex(0)
        withObservationTracking {
            _ = model.activityChildren
        } onChange: { children.withLock { $0 += 1 } }
        withObservationTracking {
            _ = model.turnToolCallsById
        } onChange: { calls.withLock { $0 += 1 } }
        await model.fetchSessions(limit: 50)
        #expect(children.withLock { $0 } == 0)
        send(3, "tool", edit("input_delta", diff(added: 12)))
        #expect(calls.withLock { $0 } == 0)
        send(4, "item", [
            "kind": AnyCodable("answer_candidate"), "phase": AnyCodable("update"),
            "itemId": AnyCodable("answer"), "title": AnyCodable("Answer"),
        ])
        #expect(calls.withLock { $0 } == 0)
        send(5, "tool", edit("input_delta", diff(added: 13)))
        #expect(calls.withLock { $0 } == 1)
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

    @MainActor @Test func `partial session end does not finish delegation`() async {
        let parent = "agent:main:main"
        let child = OpenClawChatSessionEntry(
            key: "agent:main:subagent:route", updatedAt: 100, sessionId: "session", parentSessionKey: parent,
            status: "running", hasActiveRun: true, activeRunIds: ["route"], hasActiveSubagentRun: true,
            subagentRunState: "active", startedAt: 100)
        let sibling = OpenClawChatSessionEntry(key: "subagent:hotel", status: "queued", startedAt: 120)
        let page = OpenClawChatSessionEntry(
            key: child.key, updatedAt: 150, sessionId: child.sessionId, parentSessionKey: parent,
            status: "done", hasActiveRun: false, endedAt: 150)
        let model = OpenClawChatViewModel(sessionKey: parent, transport: TestChatTransport(
            historyResponses: [], listSessionsHook: { _ in
                .init(ts: 150, path: nil, count: 1, defaults: nil, sessions: [page])
            }, listChildSessionsHook: { _ in .init(rows: [child, sibling], isComplete: true) }))
        await model.loadActivityChildren(model.activityChildrenRequest)
        await model.fetchSessions(limit: 50)
        #expect(model.activityChildren.roster.map(\.state) == [.working, .queued])
        #expect(model.activityInput(approvalPending: false, showsProgress: false).children.map(\.key) == [
            child.key,
            sibling.key,
        ])
        #expect(model.activityChildren.rows[child.key]?.startedAt == 100)
        await model.loadActivityChildren(model.activityChildrenRequest)
        #expect(model.activityChildren.roster.map(\.state) == [.working, .queued])
    }

    @Test(arguments: ["done", "failed", "killed", "timeout"])
    func `only a new run can reopen a finished child`(status: String) {
        var children = ChatActivityChildren()
        var row = OpenClawChatSessionEntry(
            key: "subagent:route", updatedAt: 150, sessionId: "same", parentSessionKey: "parent",
            status: status, hasActiveRun: false, subagentRunState: "historical", startedAt: 100, endedAt: 150)
        children.receive(.init(rows: [row], isComplete: true))
        let finished = children.roster
        #expect(finished.first?.state.isFinished == true)
        row.status = "running"
        row.hasActiveRun = true
        row.subagentRunState = "active"
        row.endedAt = nil
        children.receive(.init(rows: [row], isComplete: true))
        #expect(children.roster == finished)
        row.updatedAt = 160
        row.startedAt = nil
        children.observe(page: [row], parentKey: "parent", advertised: [])
        #expect(children.roster == finished)
        row.startedAt = 170
        children.receive(.init(rows: [row], isComplete: true))
        #expect(children.roster.first?.state == .working)
    }

    @MainActor @Test(arguments: [false, true])
    func `a new queued run can reuse a finished session without a start time`(knownID: Bool) async throws {
        let model = OpenClawChatViewModel(sessionKey: "parent", transport: TestChatTransport(
            historyResponses: [], listChildSessionsHook: { _ in .init(rows: [], isComplete: true) }))
        let key = "agent:main:subagent:route"
        let data = Data(#"{"key":"agent:main:subagent:route","sessionId":"one","lastRunId":"old","status":"done"}"#
            .utf8)
        var row = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: data)
        row.startedAt = 100
        row.endedAt = 150
        var finished = row
        if !knownID { finished.lastRunId = nil }
        model.activityChildren.receive(.init(rows: [finished], isComplete: true))
        let priorRequest = model.activityChildrenRequest
        let partial = OpenClawChatSessionEntry(key: key, sessionId: "one", status: "queued")
        model.activityChildren.observe(page: [partial], parentKey: "parent", advertised: [key])
        #expect(model.activityChildren.roster.first?.state == .done)
        for id in knownID ? ["old", "new"] : ["new"] {
            model.observeActivityChildChange(.init(
                sessionKey: key, reason: "lifecycle", phase: "start", runId: id,
                status: "queued", activeRunIds: [id]))
            #expect(model.activityChildren.roster.first?.state == (id == "old" ? .done : .queued))
        }
        model.activityChildren.observe(page: [partial], parentKey: "parent", advertised: [key])
        model.activityChildren.receive(.init(rows: [row], isComplete: true))
        model.activityChildren.receive(.init(rows: [finished], isComplete: true))
        await model.loadActivityChildren(priorRequest)
        #expect(model.activityChildren.roster.first?.state == .queued)
        #expect(model.activityChildren.rows[key].flatMap(OpenClawChildStopTarget.init)?.runID == "new")
        var stopped = finished
        stopped.lastRunId = nil
        stopped.endedAt = 180
        stopped.status = "killed"
        model.activityChildren.receive(.init(rows: [stopped], isComplete: true))
        #expect(model.activityChildren.roster.first?.state == .stopped)
    }

    @Test func `only a complete active queue can reopen a child without a run ID`() {
        var children = ChatActivityChildren()
        var finished = OpenClawChatSessionEntry(
            key: "subagent:route", sessionId: "one", status: "done", startedAt: 100, endedAt: 150)
        finished.lastRunId = "old"
        children.receive(.init(rows: [finished], isComplete: true))
        var queued = finished
        queued.status = "queued"
        queued.hasActiveRun = true
        children.receive(.init(rows: [queued], isComplete: false))
        #expect(children.roster.first?.state == .done)
        children.receive(.init(rows: [queued], isComplete: true))
        #expect(children.roster.first?.isWorking == true)
        #expect(children.roster.first?.startedAt == nil)
        children.receive(.init(rows: [queued], isComplete: true))
        var running = queued
        running.status = "running"
        running.endedAt = nil
        children.receive(.init(rows: [running], isComplete: false))
        #expect(children.rows[queued.key]?.status == "queued")
        children.receive(.init(rows: [finished], isComplete: true))
        #expect(children.roster.first?.isWorking == true)
        var started = children
        running.startedAt = 160
        started.receive(.init(rows: [running], isComplete: true))
        #expect(started.roster.first?.startedAt == 160)
        #expect(started.rows[queued.key]?.status == "running")
        finished.status = "killed"
        finished.endedAt = 180
        children.receive(.init(rows: [finished], isComplete: true))
        #expect(children.roster.first?.state == .stopped)
    }

    @Test func `a yielded turn stays in Running until its descendants finish`() throws {
        let data = Data(#"{"key":"subagent:route","status":"done","yieldWaitReasons":["children"]}"#.utf8)
        var row = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: data)
        var children = ChatActivityChildren()
        children.receive(.init(rows: [row], isComplete: true))
        #expect(children.roster.first?.state == .waiting)
        row.yieldWaitReasons = nil
        children.observe(page: [row], parentKey: "parent", advertised: [row.key])
        #expect(children.roster.first?.state == .waiting)
        row.hasActiveSubagentRun = true
        row.subagentRunState = "historical"
        children.receive(.init(rows: [row], isComplete: true))
        #expect(children.roster.first?.state == .waiting)
        row.hasActiveSubagentRun = false
        children.receive(.init(rows: [row], isComplete: true))
        #expect(children.roster.first?.state == .done)
    }

    @Test(arguments: ["active", "paused"])
    func `a complete child read can settle a delegation after registry cleanup`(state: String) {
        var children = ChatActivityChildren()
        var row = OpenClawChatSessionEntry(
            key: "subagent:route", sessionId: "same", parentSessionKey: "parent", status: "done",
            hasActiveSubagentRun: state == "active", subagentRunState: state, startedAt: 100)
        children.receive(.init(rows: [row], isComplete: true))
        row.endedAt = 150
        row.subagentRunState = nil
        row.hasActiveSubagentRun = nil
        children.observe(page: [row], parentKey: "parent", advertised: [])
        #expect(children.roster.first?.isWorking == true)
        children.receive(.init(rows: [row], isComplete: false))
        #expect(children.roster.first?.isWorking == true)
        children.receive(.init(rows: [row], isComplete: true))
        #expect(children.roster.first?.state == .done)
    }
}
