import Foundation
import OpenClawKit
import OpenClawProtocol

/// What the open chat's turn is doing now, in the words the chat already shows. The iOS Live
/// Activity reads it, so the island and the Lock Screen never invent a step the chat would not name.
public struct OpenClawChatLiveTurn: Equatable, Sendable {
    /// One tool step of the live run: the chat's own title ("Running pnpm test") and the
    /// generic headline that names no file or command ("Running commands").
    public struct Step: Equatable, Sendable {
        public var title: String
        public var genericTitle: String
        public var isPending: Bool

        public init(title: String, genericTitle: String, isPending: Bool) {
            self.title = title
            self.genericTitle = genericTitle
            self.isPending = isPending
        }
    }

    public struct PlanStep: Equatable, Sendable {
        public enum Status: Equatable, Sendable {
            case pending
            case inProgress
            case completed
        }

        public var text: String
        public var status: Status

        public init(text: String, status: Status) {
            self.text = text
            self.status = status
        }
    }

    public var sessionKey: String
    public var sessionTitle: String?
    /// The run is still going: sent, thinking, calling tools or answering.
    public var isActive: Bool
    /// The Gateway's phase before the first tool ("Preparing workspace…", "Thinking").
    public var phaseLabel: String?
    /// Visible tool steps of the live run, oldest first.
    public var steps: [Step]
    /// The session's plan, when the agent keeps one.
    public var plan: [PlanStep]
    /// The first open question the agent asked in this chat.
    public var question: String?
    /// That question's card, so an answer can reach it.
    public var questionID: String?
    /// The question's two choices, when one tap can answer it. Empty otherwise.
    public var questionOptions: [String]
    /// Direct subagents that have not finished.
    public var workingSubagents: Int
    /// Why the last turn stopped, when it failed.
    public var errorText: String?
    /// The start of the agent's last reply, as plain text.
    public var lastReply: String?
    /// Identity of `lastReply`, so a consumer can tell a new reply from an old one.
    public var lastReplyID: UUID?

    public init(
        sessionKey: String,
        sessionTitle: String? = nil,
        isActive: Bool = false,
        phaseLabel: String? = nil,
        steps: [Step] = [],
        plan: [PlanStep] = [],
        question: String? = nil,
        questionID: String? = nil,
        questionOptions: [String] = [],
        workingSubagents: Int = 0,
        errorText: String? = nil,
        lastReply: String? = nil,
        lastReplyID: UUID? = nil)
    {
        self.sessionKey = sessionKey
        self.sessionTitle = sessionTitle
        self.isActive = isActive
        self.phaseLabel = phaseLabel
        self.steps = steps
        self.plan = plan
        self.question = question
        self.questionID = questionID
        self.questionOptions = questionOptions
        self.workingSubagents = workingSubagents
        self.errorText = errorText
        self.lastReply = lastReply
        self.lastReplyID = lastReplyID
    }
}

extension OpenClawChatViewModel {
    private var liveQuestion: OpenClawQuestionCardModel? {
        self.visibleQuestionCards.first { [.pending, .submitting].contains($0.status()) }
    }

    /// Reading this registers observation on every input, so `withObservationTracking` around it
    /// fires when the turn changes.
    public var liveTurn: OpenClawChatLiveTurn {
        let run = self.liveUsageRunID
        let items = self.toolActivities
            .filter { run == nil || $0.runID == run }
            .map(ChatToolActivityItem.init(live:))
            .filter(\.isVisible)
        let steps = items.map { item in
            OpenClawChatLiveTurn.Step(
                title: item.stepTitle(),
                genericTitle: ChatCompletedWorkSummary.headline([item]),
                isPending: item.isPending)
        }
        let plan = (self.progressCard?.steps ?? []).compactMap { step -> OpenClawChatLiveTurn.PlanStep? in
            let text = step.step.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let status: OpenClawChatLiveTurn.PlanStep.Status = switch step.status {
            case .completed: .completed
            case .inProgress: .inProgress
            case .pending: .pending
            }
            return OpenClawChatLiveTurn.PlanStep(text: text, status: status)
        }
        let card = self.liveQuestion
        let question = card.flatMap { card in
            ChatPayloadDecoding.trimmedNonEmptyString(card.record.questions.first?.question) ??
                ChatPayloadDecoding.trimmedNonEmptyString(card.record.message)
        }
        _ = self.messages // A cached reply still observes the transcript.
        if self.cachedLiveReply == nil {
            let reply = self.conversationMessages.last { $0.role == "assistant" }
            self.cachedLiveReply = (reply?.id, reply.flatMap(Self.liveTurnReplyText))
        }
        return OpenClawChatLiveTurn(
            sessionKey: self.sessionKey,
            sessionTitle: self.currentSessionEntry().map(ChatSessionSidebarModel.displayName(for:)),
            isActive: self.hasBlockingRunActivity,
            phaseLabel: self.runWorkingLabel,
            steps: steps,
            plan: plan,
            question: question,
            questionID: card?.id,
            questionOptions: card.map { Self.liveTurnOptions($0.record) } ?? [],
            workingSubagents: self.activityChildren.rows.values.count { !ChatActivityChild.state(of: $0).isFinished },
            errorText: ChatPayloadDecoding.trimmedNonEmptyString(self.errorText),
            lastReply: self.cachedLiveReply?.text,
            lastReplyID: self.cachedLiveReply?.id)
    }

    /// The visible answer, without reasoning or markup, flattened to one paragraph.
    static func liveTurnReplyText(_ message: OpenClawChatMessage) -> String? {
        let raw = message.content
            .filter { $0.type == nil || $0.type == "text" }
            .compactMap(\.text)
            .joined(separator: "\n")
        let response = AssistantTextParser.visibleSegments(from: raw)
            .filter { $0.kind == .response }
            .map(\.text)
            .joined(separator: " ")
        let plain = response
            .replacingOccurrences(of: #"[`*#>]+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !plain.isEmpty else { return nil }
        return plain.count > 180 ? String(plain.prefix(180)) : plain
    }
}

extension OpenClawChatViewModel {
    /// The choices a single tap can answer: one question, one choice, exactly two options, nothing
    /// to type. Anything else is answered in the chat.
    static func liveTurnOptions(_ record: QuestionRecord) -> [String] {
        guard record.questions.count == 1, let question = record.questions.first,
              question.multiselect != true, question.issecret != true,
              question.presentation != "form",
              question.options.count == 2
        else { return [] }
        return question.options.map(\.label)
    }

    /// Answers the open question with one of its two choices, the way a tap on the card would.
    /// Returns false when the question is gone or already answered.
    @discardableResult
    public func answerLiveQuestion(id: String, optionNumber: Int) async -> Bool {
        guard let card = self.liveQuestion, card.id == id, card.status() == .pending,
              (1...2).contains(optionNumber), Self.liveTurnOptions(card.record).count == 2,
              let question = card.record.questions.first
        else { return false }
        let option = question.options[optionNumber - 1]
        if card.selectedOptions[question.questionid]?.contains(option.value ?? option.label) != true {
            guard card.toggleOption(questionID: question.questionid, optionNumber: optionNumber) else { return false }
        }
        await self.submitQuestion(card)
        return true
    }
}
