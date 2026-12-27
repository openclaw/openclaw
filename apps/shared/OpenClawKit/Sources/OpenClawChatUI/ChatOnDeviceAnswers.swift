import Foundation
import Observation
import OSLog

private let onDeviceLogger = Logger(subsystem: "ai.openclaw", category: "OnDeviceAnswers")

/// Answers queued messages with this device's own model, one at a time and only when asked.
/// Only a finished answer takes a message out of the queue; anything else leaves it for the Gateway.
@MainActor
@Observable
public final class OpenClawOnDeviceAnswers {
    public struct Answering: Equatable {
        public let commandID: String
        let gatewayID: String
        let sessionKey: String
        let agentID: String?
    }

    private struct Chat: Equatable {
        let gatewayID: String
        let sessionKey: String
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

    func turns(gatewayID: String, sessionKey: String, agentID: String?) -> [OpenClawOnDeviceTurn] {
        self.turns.filter {
            $0.gatewayID == gatewayID && $0.sessionKey == sessionKey && Self.mayMatch($0.agentID, agentID)
        }
    }

    /// Agents share the key of a global chat. An unknown agent matches any.
    private static func mayMatch(_ agentID: String?, _ other: String?) -> Bool {
        agentID == nil || other == nil || agentID == other
    }

    // MARK: - Saved answers

    public func restore(_ saved: OpenClawOnDeviceTurns) {
        self.loadedChat = Chat(gatewayID: saved.gatewayID, sessionKey: saved.sessionKey)
        self.turns = saved.turns
    }

    func load(sessionKey: String, store: OpenClawChatSQLiteTranscriptCache) {
        let chat = Chat(gatewayID: store.gatewayID, sessionKey: sessionKey)
        guard self.loadedChat != chat else { return }
        self.loadedChat = chat
        if !self.turns.isEmpty { self.turns = [] }
        Task {
            while self.loadedChat == chat {
                let generation = self.loadGeneration
                guard let saved = await store.loadOnDeviceTurns(sessionKey: sessionKey) else {
                    if self.loadedChat == chat { self.loadedChat = nil }
                    return
                }
                guard self.loadedChat == chat, !saved.isEmpty else { return }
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
        guard self.loadedChat == Chat(gatewayID: turn.gatewayID, sessionKey: turn.sessionKey) else { return }
        self.turns = (self.turns + [turn]).sorted { $0.askedAt < $1.askedAt }
        self.viewModel?.markTimelineChanged()
    }

    func removeAll(sessionKey: String, agentID: String?, store: OpenClawChatSQLiteTranscriptCache) {
        let gatewayID = store.gatewayID
        if let answering, answering.gatewayID == gatewayID, answering.sessionKey == sessionKey,
           Self.mayMatch(answering.agentID, agentID)
        {
            self.stop()
        }
        Task {
            await store.deleteOnDeviceTurns(sessionKey: sessionKey, agentID: agentID)
            self.loadGeneration += 1
            for turn in self.turns(gatewayID: gatewayID, sessionKey: sessionKey, agentID: agentID) {
                self.remove(turn.id)
            }
        }
    }

    /// The saved answers are already gone; a chat left on screen must not keep a copy.
    public func forget(gatewayID: String) {
        if self.answering?.gatewayID == gatewayID { self.stop() }
        self.loadGeneration += 1
        if self.loadedChat?.gatewayID == gatewayID { self.loadedChat = nil }
        self.turns.removeAll { $0.gatewayID == gatewayID }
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
        self.answering = Answering(
            commandID: commandID, gatewayID: store.gatewayID, sessionKey: sessionKey, agentID: agentID)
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
                        questionMessageID: messageID)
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
            self.viewModel?.onDeviceAnswerSettled(sessionKey: sessionKey, failure: failure)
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
        guard self.loadedChat == Chat(gatewayID: turn.gatewayID, sessionKey: turn.sessionKey) else { return }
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
