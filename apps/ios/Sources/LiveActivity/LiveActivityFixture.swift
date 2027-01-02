#if DEBUG
import Foundation
import OpenClawChatUI
import UIKit

/// Simulator proof without a Gateway. Recorded inputs go through the real coordinator path
/// (mapper, manager, ActivityKit, widget), so the island shows exactly what a live turn would.
/// `--openclaw-live-activity-fixture tour` plays every state; a state name holds that state.
/// `--openclaw-live-activity-avatar <path>` sets the agent's image.
@MainActor
enum LiveActivityFixture {
    private static let session = "agent:main:fix-login-redirect"
    private static let title = "Fix login redirect"
    private static let plan = [
        "Read the router code", "Reproduce the bug in a test", "Trace where the return URL is lost",
        "Fix the redirect", "Update the login tests", "Clean and rebuild", "Run the full test suite",
    ]

    static func play(_ name: String) async {
        let manager = LiveActivityManager.shared
        manager.updateContext(self.idle(), agentName: "Molty", badge: "M", avatar: self.avatar(), agentID: "main")
        manager.setProducerCanRenew(true)
        if let tour = self.tours[name] {
            for (state, seconds) in tour {
                self.apply(state)
                try? await Task.sleep(for: .seconds(seconds))
            }
            return
        }
        self.apply(name)
    }

    /// Thinking, plan steps, a command approval, more steps, subagents, then the reply. Then the
    /// other endings and voice chat. A backgrounded app runs about 25 seconds, so the tour also
    /// comes in parts that each fit.
    private static let tourParts: [[(String, Double)]] = [
        [("thinking", 3), ("plan-0", 2.5), ("plan-1", 2.5), ("plan-2", 2.5), ("plan-3", 2.5), ("approval", 5)],
        [("plan-5", 2.5), ("tool", 3), ("subagents", 3), ("finished", 7)],
        [("failed", 5), ("offline", 5)],
        [("listening", 3), ("speaking", 3), ("voice-working", 4), ("muted", 3)],
    ]

    private static var tours: [String: [(String, Double)]] {
        var tours = ["tour": self.tourParts.flatMap(\.self)]
        tours["switch-after-finish"] = [("finished", 8), ("other-chat", 10)]
        for (index, part) in self.tourParts.enumerated() {
            tours["tour-\(index + 1)"] = part
        }
        return tours
    }

    private static func apply(_ name: String) {
        let manager = LiveActivityManager.shared
        let workingCall = name == "voice-working" || name == "muted-working"
        let muted = name == "muted" || name == "muted-working"
        if ["listening", "speaking", "muted"].contains(name) || workingCall {
            manager.updateVoice(LiveActivityVoiceInput(
                isListening: name == "listening" || workingCall,
                isSpeaking: name == "speaking",
                isMuted: muted,
                samples: muted ? nil : [60, 140, 90, 200]))
            manager.updateTurn(workingCall ? self.input(self.toolTurn()) : self.idle())
            return
        }
        manager.updateVoice(nil)
        switch name {
        case "thinking":
            manager.updateTurn(self.input(OpenClawChatLiveTurn(
                sessionKey: self.session, sessionTitle: self.title, isActive: true)))
        case let plan where plan.hasPrefix("plan-"):
            let index = Int(plan.dropFirst(5)) ?? 0
            manager.updateTurn(self.input(self.planTurn(current: index)))
        case "tool":
            manager.updateTurn(self.input(self.toolTurn()))
        case "approval":
            manager.updateTurn(self.input(
                self.planTurn(current: 5),
                approval: LiveActivityApprovalInput(
                    id: "fixture-approval",
                    command: "rm -rf dist && pnpm build",
                    summary: "Clean and rebuild",
                    allowedDecisions: ["allow-once", "deny"])))
        case "long-approval":
            manager.updateTurn(self.input(self.toolTurn(), approval: LiveActivityApprovalInput(
                id: "fixture-long",
                command: "echo " + String(repeating: "x", count: 8192),
                summary: "Check the generated output",
                allowedDecisions: ["deny", "allow-once"])))
        case "other-chat":
            manager.updateTurn(self.input(OpenClawChatLiveTurn(
                sessionKey: "agent:main:other",
                sessionTitle: "Other chat")))
        case "review":
            manager.updateTurn(self.input(
                self.planTurn(current: 5),
                approval: LiveActivityApprovalInput(
                    id: "fixture-review", command: nil, summary: nil, allowedDecisions: [])))
        case "question":
            var turn = self.planTurn(current: 0)
            turn.question = "Which branch should I start from?"
            turn.questionID = "fixture-question"
            turn.questionOptions = ["release/2.4", "main"]
            manager.updateTurn(self.input(turn))
        case "question-open":
            var turn = self.planTurn(current: 0)
            turn.question = "Which of the 4 failing tests matter?"
            manager.updateTurn(self.input(turn))
        case "subagents":
            var turn = self.toolTurn()
            turn.steps = turn.steps.map { var step = $0
                step.isPending = false
                return step
            }
            turn.workingSubagents = 3
            manager.updateTurn(self.input(turn))
        case "finished":
            manager.updateTurn(self.input(self.toolTurn()))
            var turn = OpenClawChatLiveTurn(sessionKey: self.session, sessionTitle: self.title)
            turn.lastReply = "Fixed. The redirect now keeps the return URL, and all 42 tests pass."
            turn.lastReplyID = UUID()
            manager.updateTurn(self.input(turn))
        case "failed":
            manager.updateTurn(self.input(self.toolTurn()))
            var turn = OpenClawChatLiveTurn(sessionKey: self.session, sessionTitle: self.title)
            turn.errorText = "The model stopped responding. Try again in a moment."
            manager.updateTurn(self.input(turn))
        case "offline":
            manager.updateTurn(self.input(self.planTurn(current: 3), connected: false))
        default:
            manager.updateTurn(self.idle())
        }
    }

    private static func input(
        _ turn: OpenClawChatLiveTurn,
        approval: LiveActivityApprovalInput? = nil,
        connected: Bool = true) -> LiveActivityTurnInput
    {
        LiveActivityTurnInput(turn: turn, approval: approval, isConnected: connected)
    }

    private static func idle() -> LiveActivityTurnInput {
        self.input(OpenClawChatLiveTurn(sessionKey: self.session, sessionTitle: self.title))
    }

    private static func planTurn(current: Int) -> OpenClawChatLiveTurn {
        OpenClawChatLiveTurn(
            sessionKey: self.session,
            sessionTitle: self.title,
            isActive: true,
            plan: self.plan.enumerated().map { index, text in
                OpenClawChatLiveTurn.PlanStep(
                    text: text,
                    status: index < current ? .completed : index == current ? .inProgress : .pending)
            })
    }

    private static func toolTurn() -> OpenClawChatLiveTurn {
        OpenClawChatLiveTurn(
            sessionKey: self.session,
            sessionTitle: self.title,
            isActive: true,
            steps: [
                .init(title: "Searching the code", genericTitle: "Searching", isPending: false),
                .init(title: "Running pnpm test", genericTitle: "Running commands", isPending: true),
            ])
    }

    private static func avatar() -> UIImage? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--openclaw-live-activity-avatar"), index + 1 < arguments.count
        else { return nil }
        return UIImage(contentsOfFile: arguments[index + 1])
    }
}
#endif
