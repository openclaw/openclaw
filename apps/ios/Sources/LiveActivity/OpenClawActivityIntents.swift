import AppIntents
import Foundation

/// Answers the activity's buttons in the app's process. The widget only declares the intents; the
/// app installs the handler at launch, so the extension never touches the Gateway.
@MainActor
enum OpenClawActivityIntentRouter {
    enum Command: Equatable {
        case approval(id: String, decision: OpenClawActivityDecision)
        case toggleMute
        case endCall
        case stopWork(sessionKey: String)
        case answerQuestion(id: String, optionNumber: Int)
    }

    static var handler: (@MainActor (Command) async -> Void)?

    static func perform(_ command: Command) async {
        await self.handler?(command)
    }
}

/// Allow once or Deny from the island or the Lock Screen. Works only after the iPhone is unlocked.
struct OpenClawActivityApprovalIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Respond to approval"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Approval")
    var approvalID: String

    @Parameter(title: "Decision")
    var decision: String

    init() {}

    init(approvalID: String, decision: OpenClawActivityDecision) {
        self.approvalID = approvalID
        self.decision = decision.rawValue
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        if let decision = OpenClawActivityDecision(rawValue: self.decision) {
            await OpenClawActivityIntentRouter.perform(.approval(id: self.approvalID, decision: decision))
        }
        return .result()
    }
}

struct OpenClawActivityMuteIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Mute or unmute"
    static let isDiscoverable = false

    @MainActor
    func perform() async throws -> some IntentResult {
        await OpenClawActivityIntentRouter.perform(.toggleMute)
        return .result()
    }
}

struct OpenClawActivityEndCallIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "End call"
    static let isDiscoverable = false

    @MainActor
    func perform() async throws -> some IntentResult {
        await OpenClawActivityIntentRouter.perform(.endCall)
        return .result()
    }
}

/// One of the question's two choices, sent as if tapped on the card in the chat. Works only after
/// the iPhone is unlocked.
struct OpenClawActivityAnswerIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Answer question"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Question")
    var questionID: String

    @Parameter(title: "Choice")
    var optionNumber: Int

    init() {}

    init(questionID: String, optionNumber: Int) {
        self.questionID = questionID
        self.optionNumber = optionNumber
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        await OpenClawActivityIntentRouter.perform(
            .answerQuestion(id: self.questionID, optionNumber: self.optionNumber))
        return .result()
    }
}

/// Stops the work the call started. The call stays on.
struct OpenClawActivityStopWorkIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Stop"
    static let isDiscoverable = false

    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Session")
    var sessionKey: String

    init() {}

    init(sessionKey: String) {
        self.sessionKey = sessionKey
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        await OpenClawActivityIntentRouter.perform(.stopWork(sessionKey: self.sessionKey))
        return .result()
    }
}

/// The URL a tap on the activity opens: the session it shows.
enum OpenClawActivityLink {
    static let host = "live-activity"

    static func url(sessionKey: String) -> URL? {
        var components = URLComponents()
        components.scheme = Bundle.main.object(forInfoDictionaryKey: "OpenClawURLScheme") as? String ?? "openclaw"
        components.host = self.host
        components.queryItems = [URLQueryItem(name: "session", value: sessionKey)]
        return components.url
    }

    static func sessionKey(from url: URL) -> String? {
        guard url.host == self.host,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let value = components.queryItems?.first(where: { $0.name == "session" })?.value?
                  .trimmingCharacters(in: .whitespacesAndNewlines),
                  !value.isEmpty
        else { return nil }
        return value
    }
}
