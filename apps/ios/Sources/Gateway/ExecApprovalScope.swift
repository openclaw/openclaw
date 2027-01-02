import Foundation
import OpenClawProtocol

enum ExecApprovalScope: Codable, Equatable {
    case standingGrant(automation: String, command: String, expiresInDays: Int?)
    case messageSend(target: String, recipientCount: Int)
    case payment(amount: String, currency: String, target: String)
    case externalPost(target: String)

    init(_ scope: ApprovalScope, execCommand: String? = nil) {
        switch scope {
        case let .standingGrant(value):
            self = .standingGrant(
                automation: value.automation,
                command: execCommand ?? value.command,
                expiresInDays: value.expiresindays)
        case let .messageSend(value):
            self = .messageSend(target: value.target, recipientCount: value.recipientcount)
        case let .payment(value):
            self = .payment(amount: value.amount, currency: value.currency, target: value.target)
        case let .externalPost(value):
            self = .externalPost(target: value.target)
        }
    }

    init?(_ scope: PluginApprovalPresentationScope) {
        switch scope {
        case let .messageSend(value):
            self.init(ApprovalScope.messageSend(value))
        case let .payment(value):
            self.init(ApprovalScope.payment(value))
        case let .externalPost(value):
            self.init(ApprovalScope.externalPost(value))
        case let .standingGrant(value):
            self.init(ApprovalScope.standingGrant(value))
        case .participantSessionGrant:
            return nil
        }
    }

    var summary: String {
        self.summary(offersAlways: true)
    }

    func summary(offersAlways: Bool) -> String {
        switch self {
        case let .standingGrant(automation, _, expiresInDays):
            if let expiresInDays {
                String(
                    format: offersAlways
                        ? String(localized:
                            "Always allow runs this exact command for \"%@\" without asking, for %lld days (revocable)")
                        : String(localized: "Job “%@” · Standing grant term: %lld days (revocable)"),
                    automation,
                    Int64(expiresInDays))
            } else {
                String(
                    format: offersAlways
                        ? String(localized:
                            "Always allow runs this exact command for \"%@\" without asking, until revoked (revocable)")
                        : String(localized: "Job “%@” · Standing grant term: until revoked"),
                    automation)
            }
        case let .messageSend(target, recipientCount):
            String(
                format: String(localized: "Sends to %lld recipient(s) via %@"),
                Int64(recipientCount),
                target)
        case let .payment(amount, currency, target):
            String(format: String(localized: "Pays %@ %@ to %@"), amount, currency, target)
        case let .externalPost(target):
            String(format: String(localized: "Posts externally to %@"), target)
        }
    }

    var command: String? {
        guard case let .standingGrant(_, command, _) = self else { return nil }
        return command
    }
}
