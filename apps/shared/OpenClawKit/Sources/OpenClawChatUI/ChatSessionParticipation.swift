import Foundation

/// A person as session sharing names them: suggestion authors, members, typists.
public struct OpenClawSessionPerson: Codable, Sendable, Equatable, Hashable {
    public let id: String
    public let label: String?
    public let avatarUrl: String?

    public init(id: String, label: String? = nil, avatarUrl: String? = nil) {
        self.id = id
        self.label = label
        self.avatarUrl = avatarUrl
    }

    var displayName: String {
        ChatPayloadDecoding.trimmedNonEmptyString(self.label) ?? self.id
    }
}

/// Your own turn waits for the session creator's approval (`session.approval`, phase `participant`).
/// It carries no command and no way to decide; only the creator sees those.
public struct OpenClawSessionParticipantApproval: Codable, Sendable, Equatable {
    public let sessionKey: String
    public let approvalId: String
    public let runId: String
    public let participantId: String
    public let status: String
    public let expiresAtMs: Double
    public let updatedAtMs: Double

    var isPending: Bool {
        self.status == "pending"
    }
}

/// A collaborator's proposal for the session owner to send, queue, edit or dismiss.
public struct OpenClawSessionSuggestion: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let sessionKey: String
    public let agentId: String
    public let author: OpenClawSessionPerson
    public let text: String
    public let createdAt: Double
    public let state: String

    var isPending: Bool {
        self.state == "pending"
    }
}

public struct OpenClawSessionSuggestionEvent: Codable, Sendable, Equatable {
    public let action: String
    public let suggestion: OpenClawSessionSuggestion
}

struct OpenClawSessionSuggestionResult: Decodable {
    let suggestion: OpenClawSessionSuggestion
}

struct OpenClawSessionSuggestionsList: Decodable {
    let suggestions: [OpenClawSessionSuggestion]
    let role: String?
}

/// What the chat holds of the session's suggestions: pending ones, oldest first, for the
/// session the list was read for.
struct ChatSessionSuggestionsState {
    var target: OpenClawChatSessionTarget?
    var addLease: OpenClawChatCollaborationRouteLease?
    var isAdding = false
    var pending: [OpenClawSessionSuggestion] = []
    /// Your role in the session; only an owner or admin decides suggestions.
    var role: String?
    /// Suggestions with a decision on its way, so a second tap cannot send one twice.
    var resolving: Set<String> = []

    var canResolve: Bool {
        Self.canResolve(role: self.role)
    }

    static func canResolve(role: String?) -> Bool {
        role == "owner" || role == "admin"
    }

    mutating func apply(_ suggestion: OpenClawSessionSuggestion) {
        self.pending.removeAll { $0.id == suggestion.id }
        if suggestion.isPending {
            self.pending.append(suggestion)
            self.pending.sort { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
        }
    }
}
