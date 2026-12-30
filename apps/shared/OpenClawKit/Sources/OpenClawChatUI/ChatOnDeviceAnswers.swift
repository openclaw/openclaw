import Foundation
import Observation
import OSLog

private let onDeviceLogger = Logger(subsystem: "ai.openclaw", category: "OnDeviceAnswers")

/// Answers queued messages with this device's own model, one at a time and only when asked.
/// Only a finished answer takes a message out of the queue; anything else leaves it for the Gateway.
@MainActor
@Observable
public final class OpenClawOnDeviceAnswers {
    public struct Answering {
        public let commandID: String
        let chat: Chat
        let answerMessageID = UUID()
    }

    struct Chat {
        let gatewayID: String
        let sessionKey: String
        var agentID: String?

        /// Gateway IDs are exact bytes. Equal Swift strings can still name two Gateways.
        func isOn(_ gatewayID: String) -> Bool {
            self.gatewayID.utf8.elementsEqual(gatewayID.utf8)
        }

        func hasSameKey(as other: Chat) -> Bool {
            self.sessionKey == other.sessionKey && self.isOn(other.gatewayID)
        }

        /// Agents share the key of a global chat. An unknown agent matches any.
        func matches(_ other: Chat) -> Bool {
            self.hasSameKey(as: other) &&
                (self.agentID == nil || other.agentID == nil || self.agentID == other.agentID)
        }
    }

    public var isEnabled = false {
        didSet { if !self.isEnabled { self.stop() } }
    }

    public private(set) var answering: Answering?
    public private(set) var liveText = ""
    private(set) var turns: [OpenClawOnDeviceTurn] = []
    /// Queued messages the model turned down for good.
    private(set) var refusals: [String: OpenClawOnDeviceModelError] = [:]

    let deviceName: String
    @ObservationIgnored private let model: any OpenClawOnDeviceModel
    @ObservationIgnored private let timeLimit: Duration
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var isOutOfTime = false
    @ObservationIgnored private var loadedChat: Chat?
    @ObservationIgnored private var loadGeneration = 0
    @ObservationIgnored weak var viewModel: OpenClawChatViewModel?

    public init(model: any OpenClawOnDeviceModel, deviceName: String, timeLimit: Duration = .seconds(90)) {
        self.model = model
        self.deviceName = deviceName
        self.timeLimit = timeLimit
    }

    var canStart: Bool {
        self.isEnabled && self.answering == nil && self.model.isReady
    }

    func isAnswering(_ commandID: String?) -> Bool {
        commandID != nil && self.answering?.commandID == commandID
    }

    var hasTurns: Bool {
        !self.turns.isEmpty
    }

    func turns(in chat: Chat) -> [OpenClawOnDeviceTurn] {
        self.turns.filter { $0.chat.matches(chat) }
    }

    private func isLoaded(_ chat: Chat) -> Bool {
        self.loadedChat?.hasSameKey(as: chat) == true
    }

    // MARK: - Saved answers

    public func restore(_ saved: OpenClawOnDeviceTurns) {
        self.loadedChat = Chat(gatewayID: saved.gatewayID, sessionKey: saved.sessionKey)
        self.turns = saved.turns
    }

    func load(sessionKey: String, store: OpenClawChatSQLiteTranscriptCache) {
        let chat = Chat(gatewayID: store.gatewayID, sessionKey: sessionKey)
        guard !self.isLoaded(chat) else { return }
        self.loadedChat = chat
        if !self.turns.isEmpty { self.turns = [] }
        Task {
            while self.isLoaded(chat) {
                let generation = self.loadGeneration
                guard let saved = await store.loadOnDeviceTurns(sessionKey: sessionKey) else {
                    if self.isLoaded(chat) { self.loadedChat = nil }
                    return
                }
                guard self.isLoaded(chat), !saved.isEmpty else { return }
                guard self.loadGeneration == generation else { continue }
                let known = Set(self.turns.map(\.id))
                self.turns = (saved.filter { !known.contains($0.id) } + self.turns).sorted { $0.askedAt < $1.askedAt }
                self.viewModel?.markTimelineChanged()
                return
            }
        }
    }

    func remove(_ turnID: String) {
        self.loadGeneration += 1
        self.turns.removeAll { $0.id == turnID }
        self.viewModel?.markTimelineChanged()
    }

    func putBack(_ turn: OpenClawOnDeviceTurn) {
        guard self.isLoaded(turn.chat) else { return }
        self.turns = (self.turns + [turn]).sorted { $0.askedAt < $1.askedAt }
        self.viewModel?.markTimelineChanged()
    }

    func removeAll(sessionKey: String, agentID: String?, store: OpenClawChatSQLiteTranscriptCache) {
        let chat = Chat(gatewayID: store.gatewayID, sessionKey: sessionKey, agentID: agentID)
        if self.answering?.chat.matches(chat) == true { self.stop() }
        Task {
            await store.deleteOnDeviceTurns(sessionKey: sessionKey, agentID: agentID)
            self.loadGeneration += 1
            for turn in self.turns(in: chat) {
                self.remove(turn.id)
            }
        }
    }

    /// The saved answers are already gone; a chat left on screen must not keep a copy. Nil forgets every Gateway.
    public func forget(gatewayID: String?) {
        func isForgotten(_ chat: Chat) -> Bool {
            gatewayID.map(chat.isOn) ?? true
        }
        if let answering, isForgotten(answering.chat) { self.stop() }
        self.loadGeneration += 1
        if let loadedChat, isForgotten(loadedChat) { self.loadedChat = nil }
        self.turns.removeAll { isForgotten($0.chat) }
        self.viewModel?.markTimelineChanged()
    }

    // MARK: - Answering

    func answer(
        commandID: String,
        messageID: UUID,
        afterMessageID: String,
        sessionKey: String,
        agentID: String?,
        store: OpenClawChatSQLiteTranscriptCache,
        makePrompt: @escaping @MainActor (OnDeviceQuestion, _ contextTokens: Int, _ historyScale: Double)
            -> OpenClawOnDevicePrompt)
    {
        guard self.canStart else { return }
        self.liveText = ""
        let chat = Chat(gatewayID: store.gatewayID, sessionKey: sessionKey, agentID: agentID)
        let answering = Answering(commandID: commandID, chat: chat)
        self.answering = answering
        self.isOutOfTime = false
        let task = Task {
            var failure: (any Error)?
            var turn: OpenClawOnDeviceTurn?
            if let question = await store.holdForOnDeviceAnswer(id: commandID) {
                do {
                    let (text, prompt) = try await self.write(question, makePrompt: makePrompt)
                    turn = OpenClawOnDeviceTurn(
                        gatewayID: store.gatewayID,
                        id: question.id,
                        sessionKey: question.sessionKey,
                        agentID: question.agentID,
                        question: question.text,
                        replyToID: question.replyToID,
                        answer: text,
                        askedAt: question.askedAt,
                        afterMessageID: afterMessageID,
                        readWholeChat: prompt.readWholeChat,
                        questionMessageID: messageID,
                        answerMessageID: answering.answerMessageID)
                } catch {
                    failure = self.isOutOfTime ? OpenClawOnDeviceModelError.timedOut : error
                }
            }
            do {
                if let turn, try await store.finishOnDeviceAnswer(turn) {
                    self.show(turn)
                    await store.announceOnDeviceAnswer(id: turn.id)
                }
            } catch {
                failure = Task.isCancelled ? CancellationError() : OpenClawOnDeviceModelError.notSaved
            }
            await store.releaseOnDeviceHold(id: commandID)
            if let reason = failure as? OpenClawOnDeviceModelError, reason.isFinal {
                self.refusals[commandID] = reason
                failure = nil
            }
            self.answering = nil
            self.liveText = ""
            self.task = nil
            self.viewModel?.onDeviceAnswerSettled(in: chat, failure: failure)
        }
        self.task = task
        Task { [timeLimit] in
            try? await Task.sleep(for: timeLimit)
            guard self.task == task else { return }
            self.isOutOfTime = true
            task.cancel()
        }
    }

    public func stop() {
        self.task?.cancel()
    }

    private func show(_ turn: OpenClawOnDeviceTurn) {
        guard self.isLoaded(turn.chat) else { return }
        self.turns.append(turn)
        self.turns.sort { $0.askedAt < $1.askedAt }
    }

    private func write(
        _ question: OnDeviceQuestion,
        makePrompt: @MainActor (OnDeviceQuestion, Int, Double) -> OpenClawOnDevicePrompt) async throws
        -> (String, OpenClawOnDevicePrompt)
    {
        if OpenClawOnDevicePrompt.unsupportedLanguage(in: question.text, model: self.model) {
            throw OpenClawOnDeviceModelError.unsupportedLanguage
        }
        let contextTokens = self.model.contextTokens
        let prompt = makePrompt(question, contextTokens, 1)
        guard try await self.model.canAnswer(prompt) else { throw OpenClawOnDeviceModelError.needsAgent }
        do {
            return try await (self.stream(prompt), prompt)
        } catch let error as OpenClawOnDeviceModelError
            where !prompt.history.isEmpty && (error == .tooLong || error == .declined)
        {
            // One refused message in the chat would otherwise refuse every later question.
            let shorter = makePrompt(question, contextTokens, error == .tooLong ? 0.5 : 0)
            self.liveText = ""
            return try await (self.stream(shorter), shorter)
        }
    }

    private func stream(_ prompt: OpenClawOnDevicePrompt) async throws -> String {
        let started = ContinuousClock.now
        for try await text in self.model.reply(to: prompt) {
            self.liveText = text
        }
        try Task.checkCancellation()
        let text = self.liveText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw OpenClawOnDeviceModelError.unavailable }
        onDeviceLogger.info("""
        answered chars=\(text.count, privacy: .public) history=\(prompt.history.count, privacy: .public) \
        whole=\(prompt.readWholeChat, privacy: .public) \
        elapsed=\(String(describing: ContinuousClock.now - started), privacy: .public)
        """)
        return text
    }
}

extension OpenClawOnDeviceTurn {
    fileprivate var chat: OpenClawOnDeviceAnswers.Chat {
        .init(gatewayID: self.gatewayID, sessionKey: self.sessionKey, agentID: self.agentID)
    }
}
