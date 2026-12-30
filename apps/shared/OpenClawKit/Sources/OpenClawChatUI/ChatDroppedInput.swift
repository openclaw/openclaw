import Foundation

enum ChatDroppedInput: String, CaseIterable, Sendable {
    case reset
    case revoked
    case restart = "restart-unrecoverable"
    case overflow
    case policy = "policy-refused"
    case failed

    private static let errorPrefix = "gateway_dropped:"

    init?(error: String?) {
        guard let error, error.hasPrefix(Self.errorPrefix) else { return nil }
        self.init(rawValue: String(error.dropFirst(Self.errorPrefix.count)))
    }

    var error: String {
        Self.errorPrefix + self.rawValue
    }

    var title: LocalizedStringResource {
        switch self {
        case .reset: LocalizedStringResource("This message did not run because the session was reset.")
        case .revoked: LocalizedStringResource("This message did not run because access was revoked.")
        case .restart: LocalizedStringResource("The Gateway restarted before this message ran.")
        case .overflow: LocalizedStringResource("The queue was full, so this message did not run.")
        case .policy: LocalizedStringResource("This message was blocked by a policy and did not run.")
        case .failed: LocalizedStringResource("This message could not be started.")
        }
    }
}
