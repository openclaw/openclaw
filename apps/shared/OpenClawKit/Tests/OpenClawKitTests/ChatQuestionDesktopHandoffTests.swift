import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClawChatUI

@MainActor
struct ChatQuestionDesktopHandoffTests {
    private func record(source: String = #"{"kind": "environment", "environmentId": "cbx_owned"}"#) throws
    -> QuestionRecord {
        let json = #"""
        {
          "id": "ask_desktop",
          "sessionKey": "agent:main:main",
          "runId": "run_desktop",
          "createdAtMs": 1000000,
          "expiresAtMs": 4000000000000,
          "status": "pending",
          "questions": [{
            "questionId": "required_action",
            "header": "Manual step",
            "question": "Complete the manual step on this desktop.",
            "desktop": {"source": \#(source)},
            "options": [{"label": "Ready to recheck"}, {"label": "Stop this task"}],
            "isOther": false
          }]
        }
        """#
        return try JSONDecoder().decode(QuestionRecord.self, from: Data(json.utf8))
    }

    @Test func `desktop presentation keeps the canonical task and uses ordinary question settlement`() async throws {
        let transport = TestChatTransport(historyResponses: [], resolveQuestionHook: { id, answers, hosts in
            #expect(id == "ask_desktop")
            #expect(answers == ["required_action": ["Ready to recheck"]])
            #expect(hosts == nil)
            return QuestionAnswers(answers: answers.mapValues(AnyCodable.init))
        })
        let viewModel = OpenClawChatViewModel(sessionKey: "agent:main:main", transport: transport)
        defer { viewModel.detachTransport() }
        viewModel.input = "Keep this unsent draft"
        try viewModel.upsertQuestion(self.record())
        let handoff = try #require(viewModel.pendingDesktopHandoffs.first)
        #expect(handoff.requestID == "ask_desktop")
        #expect(handoff.questionID == "required_action")
        #expect(handoff.sessionKey == "agent:main:main")
        #expect(handoff.runID == "run_desktop")
        #expect(handoff.sourceID == "cbx_owned")

        let card = try #require(viewModel.visibleQuestionCards.first)
        // Reading/reopening a desktop is presentation, never a ready answer.
        #expect(viewModel.activeDesktopHandoffs == [handoff])
        #expect(!card.canSubmit)
        #expect(card.status() == .pending)
        card.toggleOption(questionID: "required_action", value: "Ready to recheck")
        await viewModel.submitQuestion(card)

        #expect(card.status() == .answered)
        #expect(viewModel.activeDesktopHandoffs.isEmpty)
        #expect(viewModel.input == "Keep this unsent draft")
    }

    @Test(arguments: [
        (#"{"kind":"host"}"#, "gateway"),
        (#"{"kind":"node","nodeId":"exact-node"}"#, "node:exact-node"),
        (#"{"kind":"environment","environmentId":"exact-environment"}"#, "exact-environment"),
    ]) func `source projection routes the exact desktop`(source: String, expected: String) throws {
        let record = try self.record(source: source)
        let handoff = try #require(OpenClawQuestionDesktopHandoff(record: record, question: record.questions[0]))
        #expect(handoff.sourceID == expected)
        #expect(handoff.runID == "run_desktop")
    }

    @Test(arguments: [
        #"{"kind":"other"}"#, #"{"kind":"node","nodeId":" "}"#,
        #"{"kind":"environment","environmentId":""}"#, #"{"kind":"node"}"#,
        #"{"kind":"host","nodeId":"unexpected"}"#,
    ]) func `invalid sources cannot present a desktop`(source: String) throws {
        let record = try self.record(source: source)
        #expect(OpenClawQuestionDesktopHandoff(record: record, question: record.questions[0]) == nil)
    }

    @Test(arguments: [true, false])
    func `only a confirmed retained desktop can reopen after reconnect`(listed: Bool) async throws {
        let record = try self.record()
        let transport = TestChatTransport(
            historyResponses: [],
            listQuestionsHook: { listed ? [record] : [] },
            getQuestionHook: { _ in throw URLError(.networkConnectionLost) })
        let model = OpenClawChatViewModel(sessionKey: "agent:main:main", transport: transport)
        defer { model.detachTransport() }
        model.upsertQuestion(record)
        let card = try #require(model.visibleQuestionCards.first)
        card.toggleOption(questionID: "required_action", value: "Ready to recheck")
        model.suspendDesktopHandoffs()
        #expect(model.activeDesktopHandoffs.isEmpty)
        await model.refreshQuestions()
        #expect(model.pendingDesktopHandoffs.map(\.sourceID) == (listed ? ["cbx_owned"] : []))
        #expect(model.visibleQuestionCards.first === card)
        #expect(card.canSubmit)
    }

    @Test func `a child question cannot open in its parent conversation and retirement clears its target`() throws {
        let viewModel = OpenClawChatViewModel(
            sessionKey: "agent:main:parent", transport: TestChatTransport(historyResponses: []))
        defer { viewModel.detachTransport() }
        try viewModel.upsertQuestion(self.record())
        #expect(viewModel.pendingDesktopHandoffs.isEmpty)

        viewModel.syncSession(to: "agent:main:main")
        #expect(viewModel.pendingDesktopHandoffs.first?.sourceID == "cbx_owned")
        viewModel.retireQuestionAuthority()
        #expect(viewModel.activeDesktopHandoffs.isEmpty)
    }
}
