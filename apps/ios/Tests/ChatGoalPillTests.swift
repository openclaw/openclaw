import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

@MainActor
struct ChatGoalPillTests {
    private func model(_ status: OpenClawChatSessionGoal.Status) -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        var row = OpenClawChatSessionEntry(key: "main", sessionId: "session")
        row.goal = OpenClawChatSessionGoal(id: "goal", objective: "Draft", status: status, createdAt: 1, updatedAt: 1)
        model.sessions = [row]
        model.sessionId = "session"
        model.healthOK = true
        return model
    }

    private actor Gateway {
        enum Outcome { case arrived, lost, completedElsewhere, editedElsewhere, resumedElsewhere }

        private let outcome: Outcome
        private(set) var requests = 0
        private var status: String
        private var objective = "Draft"
        private var updatedAt = 2
        private(set) var isReachable = true
        private let dropsConnection: Bool
        private var beforeAnswer: (@MainActor @Sendable () async -> Void)?

        init(_ outcome: Outcome, status: String = "active", dropsConnection: Bool = true) {
            self.outcome = outcome
            self.dropsConnection = dropsConnection
            self.status = status
        }

        func holdAnswer(for work: @escaping @MainActor @Sendable () async -> Void) {
            self.beforeAnswer = work
        }

        func change(_ mutation: OpenClawChatGoalMutation) async throws -> Data {
            self.requests += 1
            await self.beforeAnswer?()
            self.isReachable = !self.dropsConnection
            if self.outcome != .lost { self.updatedAt += 1 }
            switch self.outcome {
            case .arrived: self.status = mutation.action == .resume ? "active" : "paused"
            case .completedElsewhere: self.status = "complete"
            case .editedElsewhere: self.objective = "Publish"
            case .lost, .resumedElsewhere: break
            }
            if self.dropsConnection { throw GatewayRequestSocketLost() }
            throw URLError(.timedOut)
        }

        func reconnect() {
            self.isReachable = true
        }

        func list() throws -> OpenClawChatSessionsListResponse {
            guard self.isReachable else { throw URLError(.notConnectedToInternet) }
            return try JSONDecoder().decode(OpenClawChatSessionsListResponse.self, from: Data("""
            {"ts":1,"sessions":[{"key":"main","sessionId":"session","kind":"direct",
             "goal":{"schemaVersion":1,"id":"goal","objective":"\(self.objective)","status":"\(self.status)",
             "createdAt":1,"updatedAt":\(self.updatedAt),"tokenStart":0,"tokensUsed":0,"continuationTurns":0}}]}
            """.utf8))
        }
    }

    private struct Transport: OpenClawChatGoalTransport {
        let gateway: Gateway

        func goalControls() async -> (update: Bool, clear: Bool) {
            (true, true)
        }

        func mutateGoal(_ mutation: OpenClawChatGoalMutation) async throws -> Data {
            try await self.gateway.change(mutation)
        }

        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            try JSONDecoder().decode(
                OpenClawChatHistoryPayload.self,
                from: Data(#"{"sessionKey":"\#(sessionKey)","sessionId":"session","messages":[]}"#.utf8))
        }

        func listSessions(
            limit _: Int?,
            search _: String?,
            archived _: Bool,
            agentID _: String?) async throws -> OpenClawChatSessionsListResponse
        {
            try await self.gateway.list()
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            .init(runId: idempotencyKey, status: "started")
        }

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            true
        }

        func hasLiveConnection() async -> Bool? {
            await self.gateway.isReachable
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }

    private func connected(_ gateway: Gateway) async -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: Transport(gateway: gateway))
        model.sessionId = "session"
        model.healthOK = true
        await model.fetchSessions(limit: 50)
        return model
    }

    private func reconnect(_ model: OpenClawChatViewModel, to gateway: Gateway) async throws {
        while await gateway.requests == 0 {
            try await Task.sleep(for: .milliseconds(10))
        }
        try await Task.sleep(for: .seconds(3))
        #expect(model.healthOK)
        #expect(model.goalActivity.pending)
        await gateway.reconnect()
    }

    @Test(.timeLimit(
        .minutes(1))) func `a pause that arrived without an answer is done after the reconnect`() async throws
    {
        let gateway = Gateway(.arrived)
        let model = await self.connected(gateway)

        let change = Task { try await model.applyGoalAction(.pause, to: "goal") }
        try await self.reconnect(model, to: gateway)
        try await change.value

        #expect(await gateway.requests == 1)
        #expect(model.currentSessionEntry()?.goal?.status == .paused)
        #expect(model.goalActivity.operation == nil)
        #expect(!model.goalActivity.pending)
    }

    @Test(.timeLimit(.minutes(1)), arguments: [
        (Gateway.Outcome.lost, OpenClawChatGoalMutation.Action.pause),
        (.completedElsewhere, .pause), (.resumedElsewhere, .pause), (.editedElsewhere, .clear),
    ])
    private func `a change that did not arrive fails and is never sent again`(
        outcome: Gateway.Outcome, action: OpenClawChatGoalMutation.Action) async throws
    {
        let gateway = Gateway(outcome)
        let model = await self.connected(gateway)

        let change = Task { try await model.applyGoalAction(action, to: "goal") }
        try await self.reconnect(model, to: gateway)

        await #expect(throws: OpenClawChatTransportSendError.self) { try await change.value }
        #expect(await gateway.requests == 1)
        #expect(model.goalActivity.operation == nil)
        #expect(model.goalChangeFailure == "Couldn’t change the goal. Review its status and try again.")
    }

    @Test(.timeLimit(.minutes(1)), arguments: [true, false])
    func `a pause without an answer on a live connection is done only when the row shows it`(arrived: Bool) async {
        let gateway = Gateway(arrived ? .arrived : .lost, dropsConnection: false)
        let model = await self.connected(gateway)
        let start = ContinuousClock.now

        if arrived {
            await #expect(throws: Never.self) { try await model.applyGoalAction(.pause, to: "goal") }
        } else {
            await #expect(throws: URLError.self) { try await model.applyGoalAction(.pause, to: "goal") }
        }

        #expect(ContinuousClock.now - start < .seconds(5))
        #expect(await gateway.requests == 1)
        #expect((model.goalActivity.operation == nil) == arrived)
    }

    @Test(.timeLimit(.minutes(1))) func `a list read before the lost answer does not prove the change failed`() async {
        let gateway = Gateway(.arrived, dropsConnection: false)
        let model = await self.connected(gateway)
        await gateway.holdAnswer {
            model.invalidateSessionMetadataReadiness()
            await model.fetchSessions(limit: 50)
            #expect(model.currentSessionEntry()?.goal?.status == .active)
        }

        await #expect(throws: Never.self) { try await model.applyGoalAction(.pause, to: "goal") }

        #expect(await gateway.requests == 1)
        #expect(model.currentSessionEntry()?.goal?.status == .paused)
        #expect(model.goalActivity.operation == nil)
    }

    @Test(.timeLimit(.minutes(1))) func `a resume without an answer keeps its retry`() async {
        let gateway = Gateway(.arrived, status: "paused")
        let model = await self.connected(gateway)

        await #expect(throws: GatewayRequestSocketLost.self) { try await model.applyGoalAction(.resume, to: "goal") }

        #expect(await gateway.requests == 1)
        #expect(model.goalActivity.operation?.action == .resume)
    }

    @Test func `menu follows goal and reply status`() throws {
        for status: OpenClawChatSessionGoal.Status in [
            .active,
            .paused,
            .blocked,
            .budgetLimited,
            .usageLimited,
            .complete,
        ] {
            let model = self.model(status)
            let target = try #require(ChatGoalPillTarget(model))
            #expect(target.allows(.pause, in: model) == (status == .active))
            #expect(target.allows(.resume, in: model) == (status != .active))
            model.isSending = true
            #expect(!target.allows(.resume, in: model))
            #expect(target.allows(.clear, in: model))
        }
    }

    @Test func `reconnect keeps failure feedback but invalidates the old menu`() throws {
        let model = self.model(.active)
        let target = try #require(ChatGoalPillTarget(model))
        model.invalidateSessionMetadataReadiness()
        #expect(!target.allows(.pause, in: model))
        #expect(target.matchesGoal(in: model))
        model.healthOK = false
        #expect(target.matchesGoal(in: model))
        model.sessions[0].goal = nil
        #expect(!target.matchesGoal(in: model))
    }

    @Test func `stale menu cannot change another goal or session`() throws {
        let model = self.model(.active)
        let target = try #require(ChatGoalPillTarget(model))
        model.healthOK = false
        #expect(!target.allows(.clear, in: model))
        model.healthOK = true
        model.goalActivity.pending = true
        #expect(!target.allows(.pause, in: model))
        model.goalActivity.pending = false
        model.goalActivity.operation = OpenClawChatGoalMutation(
            action: .pause, sessionKey: "main", agentID: nil, sessionID: "session", goalID: "goal")
        #expect(!target.allows(.clear, in: model))
        model.goalActivity.operation = nil
        #expect(target.allows(.clear, in: model))
        model.sessions[0].goal = OpenClawChatSessionGoal(
            id: "replacement", objective: "Draft", status: .active, createdAt: 2, updatedAt: 2)
        #expect(!target.allows(.clear, in: model))
        let replacement = try #require(ChatGoalPillTarget(model))
        model.sessionGeneration += 1
        #expect(!replacement.allows(.clear, in: model))
        #expect(!replacement.matchesGoal(in: model))
    }
}
