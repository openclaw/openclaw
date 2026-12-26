import Foundation
import NaturalLanguage

/// The language model built into this device. The app supplies Apple's; tests supply a scripted one.
public protocol OpenClawOnDeviceModel: Sendable {
    /// Read only while the person has the feature on and the chat is offline.
    @MainActor var isReady: Bool { get }
    var contextTokens: Int { get }
    func supports(_ language: Locale.Language) -> Bool
    /// False when the message asks for an action, the person's own data or live information.
    func canAnswer(_ prompt: OpenClawOnDevicePrompt) async throws -> Bool
    /// Yields the whole reply so far. Finishing without an error means the reply is complete.
    func reply(to prompt: OpenClawOnDevicePrompt) -> AsyncThrowingStream<String, any Error>
}

public enum OpenClawOnDeviceModelError: Error, Equatable {
    case tooLong
    case needsAgent
    case declined
    case unsupportedLanguage
    case unavailable
    case timedOut
    case notSaved

    var isFinal: Bool {
        switch self {
        case .tooLong, .needsAgent, .declined, .unsupportedLanguage: true
        case .unavailable, .timedOut, .notSaved: false
        }
    }
}

public struct OpenClawOnDevicePrompt: Equatable, Sendable {
    struct Message: Equatable, Sendable {
        enum Role: String, Sendable {
            case person = "User"
            case reply = "Reply"
        }

        let role: Role
        let text: String

        var line: String {
            "\(self.role.rawValue): \(self.text)"
        }
    }

    public let instructions: String
    public let question: String
    let history: [Message]
    let readWholeChat: Bool

    /// What a short message such as “And tomorrow?” refers to.
    public var lastExchange: (question: String, reply: String)? {
        guard let reply = self.history.last(where: { $0.role == .reply })?.text,
              let question = self.history.last(where: { $0.role == .person })?.text else { return nil }
        return (question, reply)
    }

    static let reservedReplyTokens = 1000
    static let maximumHistoryTokens = 3000
    private static let smallestUsefulExcerpt = 100

    /// Takes the newest messages that fit. The oldest one taken may be cut; anything left out is reported.
    static func make(
        question: String,
        history: [Message],
        historyIsComplete: Bool,
        contextTokens: Int,
        historyScale: Double = 1) -> Self
    {
        let fixed = self.estimatedTokens(self.instructions(history: [], readWholeChat: false))
        var room = min(
            self.maximumHistoryTokens,
            contextTokens - self.reservedReplyTokens - fixed - self.estimatedTokens(question))
        room = Int(Double(room) * historyScale)
        var taken: [Message] = []
        var isWhole = historyIsComplete
        for message in history.reversed() {
            let cost = self.estimatedTokens(message.line)
            if cost <= room {
                taken.append(message)
                room -= cost
                continue
            }
            isWhole = false
            if room >= self.smallestUsefulExcerpt {
                let count = message.text.count * room / cost
                taken.append(Message(role: message.role, text: message.text.prefix(count) + " […]"))
            }
            break
        }
        taken.reverse()
        return Self(
            instructions: self.instructions(history: taken, readWholeChat: isWhole),
            question: question,
            history: taken,
            readWholeChat: isWhole)
    }

    /// Measured with Apple's tokenizer: prose is 4.7 to 6 bytes a token, code 2.2. An overflow retries with less.
    static func estimatedTokens(_ text: String) -> Int {
        text.utf8.count / 3 + 4
    }

    /// Model-facing, so not localized. The chat is quoted because, given as the model's own turns, the small model
    /// repeats an earlier reply word for word and claims to have done the agent's work.
    static func instructions(history: [Message], readWholeChat: Bool) -> String {
        var text = """
        You are a helpful assistant. Answer the last message in the language it is written in.
        Give a useful answer in a short paragraph or list. When asked to write something, write all of it.
        Use general knowledge. If you are not sure of a fact, say so.
        """
        if !readWholeChat {
            text += "\nYou can only see the end of the chat. If the user asks about something you can't see, say so."
        }
        if !history.isEmpty {
            text += "\nEarlier in this chat, between the user and their agent:\n" +
                history.map(\.line).joined(separator: "\n")
        }
        return text
    }

    /// Apple's model answers some languages it does not support, with confident nonsense, instead of refusing.
    static func unsupportedLanguage(in text: String, model: some OpenClawOnDeviceModel) -> Bool {
        let recognizer = NLLanguageRecognizer()
        recognizer.processString(text)
        guard let best = recognizer.languageHypotheses(withMaximum: 1).first, best.value > 0.8,
              text.count >= 12 else { return false }
        return !model.supports(Locale.Language(identifier: best.key.rawValue))
    }
}
