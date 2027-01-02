import Foundation
import SwiftUI
import UIKit
import XCTest
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
final class ChatRunFailureTests: XCTestCase {
    func testConsecutiveFailuresKeepPartialReplyAndNextTurn() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let history = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"assistant","content":"Partial reply"},
          {"role":"custom","customType":"run-failed-before-reply","content":"Timeout one",
           "openclawRunError":{"runId":"a","summary":"Timeout one"}},
          {"role":"custom","customType":"run-failed-before-reply","content":"Timeout two",
           "openclawRunError":{"runId":"b","summary":"Timeout two"}},
          {"role":"user","content":"Next question"},
          {"role":"custom","customType":"run-failed-before-reply","content":"Sign-in failed",
           "openclawRunError":{"runId":"c","summary":"Sign-in failed",
                               "cause":{"provider":"anthropic","failoverReason":"auth"}}}
        ]
        """#.utf8))
        let cached = try JSONDecoder().decode([OpenClawChatMessage].self, from: JSONEncoder().encode(history))
        model.replaceMessages(cached)
        let transcript = ChatTranscriptPresentation.Inputs(
            model.transcriptMessages,
            model: model,
            displayOptions: .assistantTrace,
            searchActive: false,
            collapsesWork: true,
            streamingTextRunID: nil).project()
        XCTAssertEqual(transcript.rows.compactMap { $0.workMessage?.rawText }, ["Partial reply", "Next question"])
        XCTAssertEqual(transcript.inspectionRows.count, history.count)
        let signIn = try XCTUnwrap(model.replyFailure)
        XCTAssertEqual(signIn.summaries, ["Sign-in failed"])
        XCTAssertTrue(signIn.needsSignIn)
        model.resolveSignInFailure(provider: "other")
        XCTAssertNotNil(model.replyFailure)
        model.resolveSignInFailure(provider: "anthropic")
        XCTAssertNil(model.replyFailure)
        model.replaceMessages(Array(cached.prefix(3)))
        XCTAssertEqual(model.replyFailure?.summaries, ["Timeout one", "Timeout two"])
        model.replaceMessages(Array(cached.prefix(4)))
        XCTAssertNil(model.replyFailure)
    }

    func testReplayedReceiptIsNotAnotherTryAndTextIsNotACause() throws {
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [
          {"role":"custom","customType":"run-failed-before-reply","content":"Sign in",
           "openclawRunError":{"runId":"a","summary":"Sign in"}},
          {"role":"custom","customType":"run-failed-before-reply","content":"Sign in",
           "openclawRunError":{"runId":"a","summary":"Sign in"}},
          {"role":"custom","customType":"run-failed-before-reply","content":"Legacy notice",
           "openclawRunError":{"runId":" ","summary":"Sign in"}},
          {"role":"assistant","content":"Answer","openclawRunError":{"runId":"b","summary":"Sign in"}}
        ]
        """#.utf8))
        let failure = try XCTUnwrap(ChatRunFailure(Array(rows.prefix(2))))
        XCTAssertEqual(failure.summaries, ["Sign in"])
        XCTAssertFalse(failure.needsSignIn)
        XCTAssertNil(ChatRunFailure(rows))
        XCTAssertTrue(OpenClawChatDisplayOptions.assistantTrace.isMessageVisible(rows[2], activeRunIDs: []))
        XCTAssertTrue(OpenClawChatDisplayOptions.assistantTrace.isMessageVisible(rows[3], activeRunIDs: []))
    }

    func testFailureShowsTheReasonTheGatewayGives() throws {
        func title(_ notice: String) throws -> String {
            let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
            [{"role":"custom","customType":"run-failed-before-reply","content":"Failed",
              "openclawRunError":{"runId":"a",\#(notice)}}]
            """#.utf8))
            let cached = try JSONDecoder().decode([OpenClawChatMessage].self, from: JSONEncoder().encode(rows))
            return try XCTUnwrap(ChatRunFailure(cached)).title
        }
        let summary = #""summary":"⚠️ Model settings changed during this reply. Check what finished before retrying.""#
        XCTAssertEqual(try title(summary + #","summaryAsTitle":true"#), "Model settings changed during this reply")
        XCTAssertEqual(
            try title(#""summary":"Busy","presentation":{"title":"The device runner is offline."}"#),
            "The device runner is offline")
        XCTAssertEqual(
            try title(summary + #","summaryAsTitle":true,"cause":{"provider":"openai","failoverReason":"rate_limit"}"#),
            "Rate limit reached")
        XCTAssertEqual(try title(summary), "Couldn’t finish this reply")
        XCTAssertEqual(
            try title(#""summaryAsTitle":true,"summary":"\#(String(repeating: "long ", count: 40))""#),
            "Couldn’t finish this reply")
    }

    func testFailureOffersTheStepThatCanHelp() throws {
        func steps(_ notice: String) throws -> [String] {
            let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
            [{"role":"custom","customType":"run-failed-before-reply","content":"Failed",
              "openclawRunError":{"runId":"a","summary":"Failed"\#(notice)}}]
            """#.utf8))
            return try XCTUnwrap(ChatRunFailure(rows)).latest.recoveries
        }
        func cause(_ reason: String) -> String {
            #","cause":{"provider":"openai","failoverReason":"\#(reason)"}"#
        }
        XCTAssertEqual(try steps(""), ["retry"])
        XCTAssertEqual(try steps(cause("timeout")), ["retry"])
        XCTAssertEqual(try steps(cause("model_not_found")), ["choose_model"])
        XCTAssertEqual(try steps(cause("context_overflow")), [])
        XCTAssertEqual(try steps(#","summaryAsTitle":true"#), [])
        let named = #","summaryAsTitle":true,"presentation":{"title":"Ollama isn’t responding.","recoveries":["retry"]}"#
        XCTAssertEqual(try steps(cause("route_unavailable")), ["choose_model"])
        XCTAssertEqual(try steps(cause("route_unavailable") + named), ["retry"])
        XCTAssertEqual(try steps(#","presentation":{"title":"Changed"}"#), [])
        XCTAssertEqual(
            try steps(#","presentation":{"title":"The device runner is offline.","recoveries":["retry"]}"#), ["retry"])
    }

    func testTryAgainContinuesTheReplyAndKeepsTheDraft() async throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.healthOK = true
        let rows = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"user","content":"Plan the trip"},
         {"role":"custom","customType":"run-failed-before-reply","content":"Failed",
          "openclawRunError":{"runId":"a","summary":"Failed"}}]
        """#.utf8))
        model.replaceMessages(rows)
        model.input = "Half a thought"
        await model.retryFailedReply(runID: "other")
        XCTAssertEqual(model.messages.count, rows.count)
        await model.retryFailedReply(runID: "a")
        XCTAssertEqual(model.messages.count {
            $0.role == "user" && $0.content.first?.text == ChatRunFailure.continuationRequest
        }, 1)
        XCTAssertNil(model.replyFailure)
        XCTAssertEqual(model.input, "Half a thought")
    }

    func testSecondModelChangeDoesNotRestoreResolvedFailure() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appScreenshots)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        model.healthOK = true
        await model.fetchSessions(limit: 1)
        await model.fetchModels()
        await model.loadComposerCapabilities()
        let current = try XCTUnwrap(model.modelChoices.first { model.isCurrentPickerModel($0) })
        let other = try XCTUnwrap(model.modelChoices.first { $0.selectionID != current.selectionID })
        let history = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"custom","customType":"run-failed-before-reply","content":"Limit reached",
          "openclawRunError":{"runId":"limit","summary":"Limit reached",
                              "cause":{"provider":"openai","failoverReason":"rate_limit"}}}]
        """#.utf8))
        model.replaceMessages(history)
        XCTAssertNotNil(model.replyFailure)
        for choice in [other, current] {
            model.selectModel(choice.selectionID)
            await model.waitForPendingSessionSettings(for: model.currentModelPatchTarget())
            XCTAssertEqual(model.modelSelectionID, choice.selectionID)
            XCTAssertNil(model.replyFailure)
        }
    }

    func testTerminalErrorPreservesRecoveryOnlyForMatchingReceipt() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        let history = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data(#"""
        [{"role":"custom","customType":"run-failed-before-reply","content":"Sign-in failed",
          "openclawRunError":{"runId":"first","summary":"Sign-in failed",
                              "cause":{"provider":"anthropic","failoverReason":"auth"}}}]
        """#.utf8))
        model.adoptRun(runId: "first", bufferedText: "")
        model.replaceMessages(history)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: ChatStatusStripView(viewModel: model, spaceBelow: 0))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        let recovery = try XCTUnwrap(model.statusStrip.current)
        XCTAssertNotNil(recovery.action)
        XCTAssertEqual(recovery.text, model.replyFailure?.title)
        model.handleTransportEvent(.chat(.init(
            runId: "first", sessionKey: "main", state: "error", message: nil, errorMessage: nil)))
        XCTAssertEqual(model.statusStrip.current, recovery)
        model.adoptRun(runId: "second", bufferedText: "")
        model.handleTransportEvent(.chat(.init(
            runId: "second", sessionKey: "main", state: "error", message: nil, errorMessage: nil)))
        let fallback = try XCTUnwrap(model.statusStrip.current)
        XCTAssertNil(fallback.action)
        XCTAssertNil(model.replyFailure)
        let next = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "Next")], timestamp: 2)
        model.replaceMessages([next])
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        XCTAssertEqual(model.statusStrip.current, fallback)
    }

    func testFailedReplyYieldsToModelSignInAndClearsOnSend() {
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.adoptRun(runId: "failed", bufferedText: "")
        model.handleTransportEvent(.chat(.init(
            runId: "failed", sessionKey: "main", state: "error", message: nil, errorMessage: nil)))
        XCTAssertNil(model.errorText)
        XCTAssertEqual(model.statusStrip.current?.id, ChatRunFailure.stripID)
        model.statusStrip.post(OpenClawChatStatus(
            id: ChatModelSignInStrip.id,
            priority: OpenClawChatStatusPriority.modelSignIn,
            text: "Sign in",
            tone: .error,
            scope: .app))
        XCTAssertEqual(model.statusStrip.current?.id, ChatModelSignInStrip.id)
        model.statusStrip.didSend()
        model.statusStrip.clear(ChatModelSignInStrip.id)
        XCTAssertNil(model.statusStrip.current)
    }
}
