import Foundation
import OpenClawChatUI

/// Answers for the shared chat fixture's multiplayer requests. Screenshots and UI tests only.
extension LocalFixtureChatStore {
    static var collaborationMethods: Set<String> {
        Set(self.collaborationAnswers.keys)
    }

    /// One entry per Gateway method the fixture answers.
    private static var collaborationAnswers: [String: @Sendable (OpenClawChatGatewayRequest) throws -> Data] {
        [
            "system-presence": { _ in Data(Self.sharedChatRoster.utf8) },
            "sessions.viewers.set": { _ in Data(#"{"sessionKeys":["agent:main:main"]}"#.utf8) },
            "session.typing": { _ in Data(#"{"ok":true,"broadcast":true}"#.utf8) },
            "session.suggestions.list": Self.suggestionsList,
            "session.suggestions.resolve": Self.resolveSuggestion,
            "users.mentionable": Self.mentionable,
            "session.members.listEvidence": { _ in Data(Self.sharedChatMembers.utf8) },
            "session.members.add": Self.memberChange,
            "session.members.setAccess": Self.memberChange,
        ]
    }

    /// `--openclaw-shared-chat-single-user`: the same chat on a Gateway only one person signs in to.
    static var sharedChatSingleUser: Bool {
        ProcessInfo.processInfo.arguments.contains("--openclaw-shared-chat-single-user")
    }

    /// You own the chat; obviyus can send, josh can suggest, Mariana and Priya can read.
    private static let sharedChatMembers = #"""
    {"sessionKey":"agent:main:main","role":"owner","allowedVisibilities":["shared"],
     "owner":{"type":"human","id":"fixture-you","label":"Victor"},
     "members":[{"identityId":"mock-user-obviyus","addedAt":1,"access":"send"},
      {"identityId":"mock-user-josh","addedAt":1,"access":"suggest"},
      {"identityId":"mock-user-mariana","addedAt":1,"access":"read"},
      {"identityId":"mock-user-priya","addedAt":1,"access":"read"}],
     "identities":[{"type":"human","id":"mock-user-obviyus","label":"obviyus"},
      {"type":"human","id":"mock-user-josh","label":"josh"},
      {"type":"human","id":"mock-user-mariana","label":"Mariana Albuquerque Fontes"},
      {"type":"human","id":"mock-user-priya","label":"Priya"},
      {"type":"human","id":"mock-user-sam","label":"Sam Okafor"}]}
    """#

    /// The Gateway takes every access change.
    private static func memberChange(_ request: OpenClawChatGatewayRequest) throws -> Data {
        let identity = request.params["identityId"]?.value as? String ?? ""
        return Data(#"{"ok":true,"sessionKey":"agent:main:main","identityId":"\#(identity)"}"#.utf8)
    }

    /// You, obviyus, josh and Mariana have the chat open.
    private static var sharedChatRoster: String {
        let people = [
            ("fixture-conn", "fixture-you", "Victor"),
            ("fixture-obviyus", "mock-user-obviyus", "obviyus"),
            ("fixture-josh", "mock-user-josh", "josh"),
            ("fixture-mariana", "mock-user-mariana", "Mariana Albuquerque Fontes"),
        ]
        let rows = people.map { connection, profile, name in
            #"{"ts":1,"connectionId":"\#(connection)","watchedSessions":["agent:main:main"],"user":"#
                + #"{"id":"\#(profile)","identity":{"type":"profile","id":"\#(profile)"},"name":"\#(name)"}}"#
        }
        return "[" + rows.joined(separator: ",") + "]"
    }

    /// `--openclaw-shared-chat-typing <n>`: the first n of obviyus, josh and Mariana keep typing.
    func startSharedChatTyping() {
        let arguments = ProcessInfo.processInfo.arguments
        guard Self.sharedChatFixture, !self.sharedChatTypingStarted,
              let flag = arguments.firstIndex(of: "--openclaw-shared-chat-typing"), flag + 1 < arguments.count,
              let count = Int(arguments[flag + 1])
        else { return }
        self.sharedChatTypingStarted = true
        let typists = [("mock-user-obviyus", "obviyus"), ("mock-user-josh", "josh"), ("mock-user-mariana", "Mariana")]
        let sessionID = try? self.history(sessionKey: "main").sessionId
        Task {
            // The Gateway repeats a typing signal while the person keeps typing.
            while true {
                for (id, name) in typists.prefix(count) {
                    let wire = #"{"sessionKey":"agent:main:main","sessionId":"\#(sessionID ?? "")","agentId":"main","#
                        + #""actor":{"type":"profile","id":"\#(id)","label":"\#(name)"},"typing":true,"ts":1}"#
                    if let event = try? JSONDecoder().decode(OpenClawSessionTypingEvent.self, from: Data(wire.utf8)) {
                        self.publish(.sessionTyping(event))
                    }
                }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    /// josh, obviyus and Mariana, filtered by the typed name.
    private static func mentionable(_ request: OpenClawChatGatewayRequest) throws -> Data {
        let query = (request.params["query"]?.value as? String ?? "").lowercased()
        let people = [
            ("mock-user-josh", "josh"),
            ("mock-user-obviyus", "obviyus"),
            ("mock-user-mariana", "Mariana Albuquerque Fontes"),
        ]
        let users = people.filter { query.isEmpty || $0.1.lowercased().hasPrefix(query) }.map {
            #"{"profileId":"\#($0.0)","displayName":"\#($0.1)","online":true}"#
        }
        return Data(#"{"users":[\#(users.joined(separator: ","))],"truncated":false}"#.utf8)
    }

    func collaborationResponse(_ request: OpenClawChatGatewayRequest) async throws -> Data {
        guard let answer = Self.collaborationAnswers[request.method] else { throw URLError(.unsupportedURL) }
        // `--openclaw-slow-suggestion-fixture`: the Gateway takes a few seconds to decide a suggestion,
        // so the tapped action's spinner can be captured.
        if request.method == "session.suggestions.resolve",
           ProcessInfo.processInfo.arguments.contains("--openclaw-slow-suggestion-fixture")
        {
            try await Task.sleep(for: .seconds(6))
        }
        return try answer(request)
    }
}
