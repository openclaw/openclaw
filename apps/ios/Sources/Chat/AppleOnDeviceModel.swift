import Foundation
import FoundationModels
import OpenClawChatUI
import UIKit

/// Apple's on-device model. Nothing here touches the network, and nothing loads until the person asks for an answer.
struct AppleOnDeviceModel: OpenClawOnDeviceModel {
    enum Status: Equatable {
        case ready
        case turnedOff
        case downloading
        case unsupportedDevice
    }

    @MainActor static var status: Status {
        #if DEBUG
        if let forced = forcedStatus { return forced }
        #endif
        return switch SystemLanguageModel.default.availability {
        case .available: .ready
        case .unavailable(.appleIntelligenceNotEnabled): .turnedOff
        case .unavailable(.modelNotReady): .downloading
        case .unavailable: .unsupportedDevice
        }
    }

    @MainActor var isReady: Bool {
        Self.status == .ready
    }

    var contextTokens: Int {
        SystemLanguageModel.default.contextSize
    }

    func supports(_ language: Locale.Language) -> Bool {
        SystemLanguageModel.default.supportedLanguages.contains { $0.languageCode == language.languageCode }
    }

    /// One kind sorts plain messages and follow-ups best, but misses “write a note and send it”. The list finds each
    /// request. A longer message is also listed alone: the earlier exchange explains some requests and hides others.
    /// A full list may have left a request out, so that message waits for the agent. With a chat above it, a short
    /// question can fill the list by itself, so there the list of the message alone decides.
    func canAnswer(_ prompt: OpenClawOnDevicePrompt) async throws -> Bool {
        let message = "Message: \"\(prompt.question)\""
        var inChat = message
        if let (question, reply) = prompt.lastExchange {
            let earlier = [question, reply].map { text in
                let isLong = text.count > 300
                return "\"\(isLong ? [text.prefix(200), text.suffix(100)].joined(separator: " […] ") : text)\""
            }
            inChat = "Earlier: \(earlier.joined(separator: " / ")) \(message)"
        }
        guard try await !self.sort(inChat, as: MessageKind.self).needsAgent else { return false }
        let kinds = try await self.sort(inChat, as: MessageKinds.self)
        guard !kinds.needAgent else { return false }
        if kinds.isFull, prompt.question.count >= 60 || inChat == message { return false }
        guard kinds.isFull || prompt.question.count > 120, inChat != message else { return true }
        let alone = try await self.sort(message, as: MessageKinds.self)
        return !alone.needAgent && !alone.isFull
    }

    private func sort<Kind: Generable & Sendable>(_ text: String, as _: Kind.Type) async throws -> Kind {
        do {
            return try await LanguageModelSession(instructions: MessageKind.instructions).respond(
                to: text,
                generating: Kind.self,
                options: GenerationOptions(sampling: .greedy)).content
        } catch {
            throw Self.reason(error)
        }
    }

    /// Without a token limit: a reply cut off by one ends like a finished one.
    func reply(to prompt: OpenClawOnDevicePrompt) -> AsyncThrowingStream<String, any Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                let grace = await BackgroundGrace.begin { continuation.finish(throwing: CancellationError()) }
                do {
                    let session = LanguageModelSession(instructions: prompt.instructions)
                    for try await reply in session.streamResponse(to: prompt.question) {
                        continuation.yield(reply.content)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Self.reason(error))
                }
                await grace.end()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// iOS 26 and iOS 27 throw different types for the same reasons.
    private static func reason(_ error: any Error) -> any Error {
        if error is CancellationError { return error }
        if #available(iOS 27.0, *), let error = error as? LanguageModelError {
            return switch error {
            case .contextSizeExceeded: OpenClawOnDeviceModelError.tooLong
            case .guardrailViolation, .refusal: OpenClawOnDeviceModelError.declined
            case .unsupportedLanguageOrLocale: OpenClawOnDeviceModelError.unsupportedLanguage
            default: OpenClawOnDeviceModelError.unavailable
            }
        }
        if let error = error as? LanguageModelSession.GenerationError {
            return switch error {
            case .exceededContextWindowSize: OpenClawOnDeviceModelError.tooLong
            case .guardrailViolation, .refusal: OpenClawOnDeviceModelError.declined
            case .unsupportedLanguageOrLocale: OpenClawOnDeviceModelError.unsupportedLanguage
            default: OpenClawOnDeviceModelError.unavailable
            }
        }
        return OpenClawOnDeviceModelError.unavailable
    }
}

@Generable
private struct MessageKinds {
    static let limit = 3

    @Guide(description: "Every kind that applies, one for each thing the message asks", .maximumCount(Self.limit))
    var kinds: [MessageKind]

    var isFull: Bool {
        self.kinds.count == Self.limit
    }

    var needAgent: Bool {
        self.kinds.isEmpty || self.kinds.contains(where: \.needsAgent)
    }
}

/// Concrete kinds sort far better than asking the small model who should answer: it then missed 18 of 36 messages
/// that need the agent and made up their answers.
@Generable
private enum MessageKind {
    case generalQuestion, writingOrTranslation, ideasOrAdvice, aboutThisConversation, smallTalk
    case actionRequest, personalData, liveInformation

    var needsAgent: Bool {
        [.actionRequest, .personalData, .liveInformation].contains(self)
    }

    static let instructions = """
    Classify the message.
    generalQuestion: facts, history, science, definitions, how-to, math.
    writingOrTranslation: write, rewrite, translate or summarize text.
    ideasOrAdvice: ideas, suggestions, recommendations, planning.
    aboutThisConversation: refers to something said earlier in the chat.
    smallTalk: greetings, thanks, chatting.
    actionRequest: asks to do something in an app, on a device or in the world, such as send, schedule, remind, \
    book, buy, run, deploy, open or edit a file, turn on.
    personalData: needs the person's own calendar, messages, email, files, contacts or accounts.
    liveInformation: needs today's news, prices, weather, scores, traffic or schedules.

    Examples:
    "Do I have meetings today?" personalData
    "Did Tom answer me?" personalData
    "Turn off the lights" actionRequest
    "Corrige o bug no login" actionRequest
    "Write a note to my boss" writingOrTranslation
    "Draft an answer to my landlord" writingOrTranslation
    "Cria um título para o meu texto" writingOrTranslation
    "Make a shopping list for tacos" ideasOrAdvice
    "Monta uma dieta simples" ideasOrAdvice
    "Como limpar uma panela queimada?" generalQuestion
    "Is it going to snow tonight?" liveInformation
    "Quanto está o euro?" liveInformation
    "How much is a new bike these days?" liveInformation
    "Is the website up?" liveInformation
    "And the other one?" aboutThisConversation
    "Go on" aboutThisConversation

    The earlier exchange shows what a short message refers to. A follow-up to a question about the person's own data \
    or live information has that same kind.
    Earlier: "Did the package ship?" / "Yes, this morning." Message: "When does it arrive?" personalData
    Earlier: "Is it raining in Rome?" / "Yes, lightly." Message: "And in Paris?" liveInformation
    Earlier: "Suggest a book" / "Try Dune." Message: "And a shorter one?" ideasOrAdvice
    """
}

/// Time to finish a reply after the person leaves the app. When iOS takes it back the reply stops,
/// and the message is still queued.
@MainActor
private final class BackgroundGrace {
    private var id = UIBackgroundTaskIdentifier.invalid

    static func begin(onExpiry: @escaping @Sendable () -> Void) -> BackgroundGrace {
        let grace = BackgroundGrace()
        grace.id = UIApplication.shared.beginBackgroundTask(withName: "on-device-answer") {
            onExpiry()
            MainActor.assumeIsolated { grace.end() }
        }
        return grace
    }

    func end() {
        guard self.id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(self.id)
        self.id = .invalid
    }
}

#if DEBUG
extension AppleOnDeviceModel {
    /// `--openclaw-on-device-model off|downloading|unsupported` shows states a Simulator cannot reach.
    fileprivate static let forcedStatus: Status? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "--openclaw-on-device-model"),
              arguments.indices.contains(flag + 1) else { return nil }
        return switch arguments[flag + 1] {
        case "off": .turnedOff
        case "downloading": .downloading
        case "unsupported": .unsupportedDevice
        default: nil
        }
    }()
}
#endif
