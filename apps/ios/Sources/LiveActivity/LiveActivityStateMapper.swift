import Foundation
import OpenClawChatUI
import OpenClawKit

/// Who the activity shows.
struct LiveActivityIdentity: Equatable {
    var agentName: String
    var badge: String
    var avatarFile: String?
}

/// A command approval waiting in the open session.
struct LiveActivityApprovalInput: Equatable {
    var id: String
    /// The command, for the island. Nil when the request is not a command.
    var command: String?
    /// The agent's description of the request, for the Lock Screen.
    var summary: String?
    var allowedDecisions: [String]
}

/// The open session as the app sees it.
struct LiveActivityTurnInput: Equatable {
    var turn: OpenClawChatLiveTurn
    var approval: LiveActivityApprovalInput?
    var isConnected: Bool

    /// The session has something to show: work, a request or running subagents.
    var isBusy: Bool {
        self.hasWork || self.turn.question != nil
    }

    var hasWork: Bool {
        self.turn.isActive || self.turn.workingSubagents > 0 || self.approval != nil
    }
}

struct LiveActivityVoiceInput: Equatable {
    var isListening: Bool
    var isSpeaking: Bool
    var isMuted: Bool
    var samples: [UInt8]?
}

/// How the last turn ended. It stays on the activity for a while after the work stops.
struct LiveActivityTerminal: Equatable {
    enum Outcome: Equatable {
        case finished(reply: String?)
        case failed(reason: String)
    }

    var outcome: Outcome
    var sessionKey: String
    var caption: String
    var endedAt: Date
}

/// Watches the open session over time: when the work it saw stops, it records how it ended.
struct LiveActivityTurnTracker: Equatable {
    /// The ending stays in the island this long; then the activity ends and stays on the Lock Screen.
    static let terminalIslandSeconds: TimeInterval = 120

    private(set) var terminal: LiveActivityTerminal?
    private(set) var lastUpdate: Date?
    private var busySessionKey: String?
    private var busyCaption: String?
    /// The reply that was already there while the work ran; the ending shows only a newer one.
    private var busyReplyID: UUID?

    mutating func observe(_ input: LiveActivityTurnInput?, identity: LiveActivityIdentity, now: Date) {
        if self.terminal?.sessionKey != input?.turn.sessionKey {
            self.terminal = nil
        }
        guard let input else {
            self.busySessionKey = nil
            return
        }
        let turn = input.turn
        if input.isConnected { self.lastUpdate = now }
        if input.isBusy {
            if self.busySessionKey != turn.sessionKey || self.terminal != nil {
                self.busyReplyID = turn.lastReplyID
            }
            self.terminal = nil
            self.busySessionKey = input.hasWork || self.busySessionKey == turn.sessionKey ? turn.sessionKey : nil
            self.busyCaption = LiveActivityStateMapper.caption(turn: turn, identity: identity)
            return
        }
        // The final reply can land after the run stops; the ending picks it up.
        if var terminal = self.terminal, terminal.sessionKey == turn.sessionKey,
           case .finished = terminal.outcome, turn.lastReplyID != self.busyReplyID
        {
            terminal.outcome = .finished(reply: turn.lastReply)
            self.terminal = terminal
            return
        }
        // Moving to another chat is not the end of the work in the first one.
        guard let busy = self.busySessionKey, busy == turn.sessionKey, input.isConnected else {
            if self.busySessionKey != turn.sessionKey { self.busySessionKey = nil }
            return
        }
        self.busySessionKey = nil
        let caption = self.busyCaption ?? LiveActivityStateMapper.caption(turn: turn, identity: identity)
        let outcome: LiveActivityTerminal.Outcome = if let error = turn.errorText {
            .failed(reason: error)
        } else {
            .finished(reply: turn.lastReplyID != self.busyReplyID ? turn.lastReply : nil)
        }
        self.terminal = LiveActivityTerminal(
            outcome: outcome,
            sessionKey: turn.sessionKey,
            caption: caption,
            endedAt: now)
    }

    mutating func expireTerminal(now: Date) -> Bool {
        guard let terminal, now.timeIntervalSince(terminal.endedAt) >= Self.terminalIslandSeconds else { return false }
        self.terminal = nil
        return true
    }

    /// Re-enabling uses the original end time, not a new two-minute window.
    mutating func pendingTerminalDeadline(now: Date) -> Date? {
        _ = self.expireTerminal(now: now)
        return self.terminal?.endedAt.addingTimeInterval(Self.terminalIslandSeconds)
    }

    /// Stopped by you: the activity ends right away instead of showing the ending.
    mutating func dismissTerminal() {
        self.terminal = nil
        self.busySessionKey = nil
    }
}

/// Turns the app's live state into the activity's content. Pure, so every state is testable.
enum LiveActivityStateMapper {
    static func caption(turn: OpenClawChatLiveTurn, identity: LiveActivityIdentity) -> String {
        turn.sessionTitle?.trimmedNonEmpty ?? identity.agentName
    }

    static func state(
        turn input: LiveActivityTurnInput?,
        terminal: LiveActivityTerminal?,
        voice: LiveActivityVoiceInput?,
        identity: LiveActivityIdentity,
        lastUpdate: Date?,
        now: Date = .now) -> OpenClawActivityAttributes.ContentState?
    {
        var state: OpenClawActivityAttributes.ContentState
        if let input, input.isBusy {
            state = self.busyState(input, identity: identity, lastUpdate: lastUpdate ?? now)
            if let voice, input.isConnected, input.approval == nil, input.turn.question == nil {
                // In voice chat the caption is the agent: you talk to the agent, not to a session.
                state.caption = identity.agentName
                state.inCall = true
                state.isMicrophoneMuted = voice.isMuted
                state.canStopWork = input.turn.isActive
                state.previousLine = nil
                state.previousLockLine = nil
                state.nextLine = nil
                state.voiceSamples = nil
            }
        } else if let voice {
            state = self.voiceState(voice, identity: identity)
        } else if let terminal {
            state = self.terminalState(terminal)
        } else {
            return nil
        }
        state.badge = identity.badge
        state.avatarFile = identity.avatarFile
        return state
    }

    static func voiceState(
        _ voice: LiveActivityVoiceInput,
        identity: LiveActivityIdentity) -> OpenClawActivityAttributes.ContentState
    {
        let phase: OpenClawActivityAttributes.ContentState.Phase = if voice.isMuted {
            .muted
        } else if voice.isSpeaking {
            .speaking
        } else {
            .listening
        }
        return OpenClawActivityAttributes.ContentState(
            phase: phase,
            caption: identity.agentName,
            inCall: true,
            isMicrophoneMuted: voice.isMuted,
            voiceSamples: phase == .muted ? nil : voice.samples)
    }

    static func terminalState(_ terminal: LiveActivityTerminal) -> OpenClawActivityAttributes.ContentState {
        switch terminal.outcome {
        case let .finished(reply):
            OpenClawActivityAttributes.ContentState(
                phase: .finished,
                caption: terminal.caption,
                reply: reply,
                updatedAt: terminal.endedAt)
        case let .failed(reason):
            OpenClawActivityAttributes.ContentState(
                phase: .failed,
                caption: terminal.caption,
                line: self.firstSentence(reason),
                updatedAt: terminal.endedAt)
        }
    }

    static func busyState(
        _ input: LiveActivityTurnInput,
        identity: LiveActivityIdentity,
        lastUpdate: Date) -> OpenClawActivityAttributes.ContentState
    {
        let turn = input.turn
        let caption = self.caption(turn: turn, identity: identity)
        guard input.isConnected else {
            // Offline does not look active: the working mark goes away until the Gateway is back.
            return OpenClawActivityAttributes.ContentState(phase: .offline, caption: caption, updatedAt: lastUpdate)
        }
        if let approval = input.approval {
            return OpenClawActivityAttributes.ContentState(
                phase: .approval,
                caption: caption,
                line: approval.command == nil ? approval.summary : nil,
                lockLine: approval.summary,
                command: approval.command,
                approvalID: approval.id,
                allowedDecisions: approval.allowedDecisions,
                updatedAt: lastUpdate)
        }
        if let question = turn.question {
            return OpenClawActivityAttributes.ContentState(
                phase: .question,
                caption: caption,
                line: question,
                updatedAt: lastUpdate,
                questionID: turn.questionOptions.isEmpty ? nil : turn.questionID,
                questionOptions: turn.questionOptions.isEmpty ? nil : turn.questionOptions)
        }
        return self.workingState(turn, caption: caption, lastUpdate: lastUpdate)
    }

    /// With a plan, the line is the plan step. Without one, it is the current action; the Lock
    /// Screen names the kind of action, never the command or the file.
    static func workingState(
        _ turn: OpenClawChatLiveTurn,
        caption: String,
        lastUpdate: Date) -> OpenClawActivityAttributes.ContentState
    {
        if let index = self.currentPlanIndex(turn.plan) {
            let plan = turn.plan
            return OpenClawActivityAttributes.ContentState(
                phase: .working,
                caption: caption,
                line: plan[index].text,
                previousLine: index > 0 ? plan[index - 1].text : nil,
                nextLine: index + 1 < plan.count ? plan[index + 1].text : nil,
                updatedAt: lastUpdate)
        }
        let currentIndex = turn.steps.lastIndex(where: \.isPending)
        if let currentIndex {
            let current = turn.steps[currentIndex]
            let previous = currentIndex > 0 ? turn.steps[currentIndex - 1] : nil
            return OpenClawActivityAttributes.ContentState(
                phase: .working,
                caption: caption,
                line: current.title,
                lockLine: current.genericTitle,
                previousLine: previous?.title,
                previousLockLine: previous?.genericTitle,
                updatedAt: lastUpdate)
        }
        let previous = turn.steps.last
        if turn.workingSubagents > 0 {
            let line = self.subagentsLine(turn.workingSubagents)
            return OpenClawActivityAttributes.ContentState(
                phase: .working,
                caption: caption,
                line: line,
                previousLine: previous?.title,
                previousLockLine: previous?.genericTitle,
                updatedAt: lastUpdate)
        }
        let line = turn.phaseLabel ?? String(localized: "Thinking")
        return OpenClawActivityAttributes.ContentState(
            phase: turn.steps.isEmpty ? .thinking : .working,
            caption: caption,
            line: line,
            previousLine: previous?.title,
            previousLockLine: previous?.genericTitle,
            updatedAt: lastUpdate)
    }

    /// The step in front of the person: the first in progress, else the first pending. A plan with
    /// every step done has no current step, so the line falls back to the action.
    static func currentPlanIndex(_ plan: [OpenClawChatLiveTurn.PlanStep]) -> Int? {
        plan.firstIndex { $0.status == .inProgress } ?? plan.firstIndex { $0.status == .pending }
    }

    static func subagentsLine(_ count: Int) -> String {
        count == 1
            ? String(localized: "Waiting for 1 subagent")
            : String(format: String(localized: "Waiting for %lld subagents"), Int64(count))
    }

    /// The reason, in one sentence.
    static func firstSentence(_ text: String) -> String {
        let flat = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let end = flat.range(of: #"[.!?](\s|$)"#, options: .regularExpression) {
            return String(flat[..<end.lowerBound])
        }
        return flat
    }
}
