import Foundation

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
