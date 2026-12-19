import Foundation

/// What each Live Activity surface draws for one content state. The widget, the Settings preview
/// and the tests read this, so a state always looks the same wherever it appears.
struct OpenClawActivityPresentation: Equatable {
    /// The status mark on the right of the compact island.
    enum Mark: Equatable {
        /// Three dots: the agent is working.
        case dots
        /// Amber dot: the agent needs you.
        case need
        case finished
        case failed
        case offline
        /// Audio bars that follow the microphone or the agent's voice.
        case wave
        /// Flat bars: the microphone is muted.
        case muted
    }

    /// The mark at the start of a line in the expanded island and on the Lock Screen.
    enum Indicator: Equatable {
        /// The chat's progress arc: the current step.
        case arc
        /// A completed step.
        case done
        /// A dashed circle: a step still to come.
        case upcoming
        case need
        case finished
        case failed
        case offline
        case wave
        case muted
    }

    enum Tone: Equatable {
        case amber
        case green
        case red
    }

    enum LineStyle: Equatable {
        case current
        case question
        /// The step before or after the current one, faded.
        case context
        /// Out-of-date or muted state, in secondary color.
        case secondary
        /// A command, in monospace.
        case command
    }

    struct Line: Equatable, Identifiable {
        var text: String
        var indicator: Indicator
        var style: LineStyle

        var id: String {
            "\(self.style)-\(self.text)"
        }
    }

    enum Action: Hashable {
        case deny
        case allowOnce
        case review
        case answer
        /// One of the question's two choices; `number` starts at 1.
        case option(number: Int, label: String)
    }

    struct CallControls: Equatable {
        var isMuted: Bool
        var showsStop: Bool
    }

    var compactMark: Mark
    /// The colored dot on the minimal avatar.
    var minimalTone: Tone?
    var dimsAvatar: Bool
    var caption: String
    var islandLines: [Line]
    var lockLines: [Line]
    /// The start of the agent's reply, which wraps to two lines.
    var reply: String?
    var actions: [Action]
    var call: CallControls?
    /// Changes when the step changes, so the list moves up.
    var stepID: Int

    init(state: OpenClawActivityAttributes.ContentState, isStale: Bool = false) {
        let state = isStale ? Self.staleState(state) : state
        self.caption = state.caption
        self.stepID = state.stepID
        self.dimsAvatar = state.phase == .offline
        self.reply = nil
        self.actions = []
        self.call = nil
        switch state.phase {
        case .thinking, .working:
            self.compactMark = .dots
            self.minimalTone = nil
            self.islandLines = Self.stepLines(
                previous: state.previousLine,
                current: state.line ?? Self.thinking,
                next: state.nextLine)
            self.lockLines = Self.stepLines(
                previous: state.lockScreenPreviousLine,
                current: state.lockScreenLine ?? Self.thinking,
                next: state.nextLine)
            if state.inCall {
                // In a call the line is the action, never a plan window.
                self.islandLines = [Line(text: state.line ?? Self.thinking, indicator: .arc, style: .current)]
                self.lockLines = [Line(text: state.lockScreenLine ?? Self.thinking, indicator: .arc, style: .current)]
                self.call = CallControls(isMuted: state.isMicrophoneMuted, showsStop: state.canStopWork)
            }
        case .approval:
            self.compactMark = .need
            self.minimalTone = .amber
            let fallback = String(localized: "Command needs approval")
            if let command = state.command {
                self.islandLines = [Line(text: command, indicator: .need, style: .command)]
            } else {
                self.islandLines = [Line(text: state.line ?? fallback, indicator: .need, style: .current)]
            }
            self.lockLines = [Line(text: state.lockScreenLine ?? fallback, indicator: .need, style: .current)]
            self.actions = state.offersDirectApproval ? [.deny, .allowOnce] : [.review]
        case .question:
            self.compactMark = .need
            self.minimalTone = .amber
            let text = state.line ?? String(localized: "Question for you")
            self.islandLines = [Line(text: text, indicator: .need, style: .current)]
            self.lockLines = [Line(text: text, indicator: .need, style: .question)]
            let options = state.questionID == nil ? [] : state.questionOptions ?? []
            self.actions = options.count == 2
                ? options.enumerated().map { .option(number: $0.offset + 1, label: $0.element) }
                : [.answer]
        case .finished:
            self.compactMark = .finished
            self.minimalTone = .green
            self.reply = state.reply ?? String(localized: "Reply ready")
            self.islandLines = []
            self.lockLines = []
        case .failed:
            self.compactMark = .failed
            self.minimalTone = .red
            let text = state.line ?? String(localized: "Stopped with an error")
            self.islandLines = [Line(text: text, indicator: .failed, style: .current)]
            self.lockLines = self.islandLines
        case .offline:
            self.compactMark = .offline
            self.minimalTone = nil
            let text = String(
                format: String(localized: "No updates since %@"),
                state.updatedAt.formatted(date: .omitted, time: .shortened))
            self.islandLines = [Line(text: text, indicator: .offline, style: .secondary)]
            self.lockLines = self.islandLines
        case .listening, .speaking, .muted:
            let muted = state.phase == .muted
            self.compactMark = muted ? .muted : .wave
            self.minimalTone = nil
            let text = switch state.phase {
            case .listening: String(localized: "Listening")
            case .speaking: String(localized: "Speaking")
            default: String(localized: "Muted")
            }
            let line = Line(text: text, indicator: muted ? .muted : .wave, style: muted ? .secondary : .current)
            self.islandLines = [line]
            self.lockLines = [line]
            self.call = CallControls(isMuted: muted, showsStop: false)
        }
    }

    private static var thinking: String {
        String(localized: "Thinking")
    }

    /// The current step between the previous step and the next one. No step number.
    static func stepLines(previous: String?, current: String, next: String?) -> [Line] {
        var lines: [Line] = []
        if let previous { lines.append(Line(text: previous, indicator: .done, style: .context)) }
        lines.append(Line(text: current, indicator: .arc, style: .current))
        if let next { lines.append(Line(text: next, indicator: .upcoming, style: .context)) }
        return lines
    }

    /// A state that stopped updating is out of date: it must not look active.
    static func staleState(
        _ state: OpenClawActivityAttributes.ContentState) -> OpenClawActivityAttributes.ContentState
    {
        switch state.phase {
        case .thinking, .working, .listening, .speaking, .muted, .question, .approval:
            var stale = state
            stale.phase = .offline
            stale.inCall = false
            return stale
        case .finished, .failed, .offline:
            return state
        }
    }
}
