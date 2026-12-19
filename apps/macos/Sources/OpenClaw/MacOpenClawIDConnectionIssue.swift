import Foundation
import OpenClawKit

/// How a failed OpenClaw ID route reads in the dashboard, alerts, Settings and connection status,
/// and whether signing in again fixes it. Display data only; the device store owns the state.
enum MacOpenClawIDConnectionIssue: Equatable {
    /// The sign-in ended: signed out at OpenClaw ID, its refresh token revoked, or never renewed.
    case signInEnded(claw: String)
    /// Renewal failed for now; it retries on the next check without asking the person.
    case renewalUnavailable(claw: String)
    /// This Mac has no saved verification for the claw.
    case trustUnavailable(claw: String)

    init?(_ error: Error, claw: String) {
        switch error {
        case OpenClawIDDeviceRouteError.signInRequired: self = .signInEnded(claw: claw)
        case OpenClawIDDeviceRouteError.renewalUnavailable: self = .renewalUnavailable(claw: claw)
        case OpenClawIDDeviceRouteError.trustUnavailable: self = .trustUnavailable(claw: claw)
        default: return nil
        }
    }

    /// The issue for this Mac's OpenClaw ID claw, if `error` is one.
    @MainActor
    static func current(_ error: Error) -> Self? {
        guard error is OpenClawIDDeviceRouteError else { return nil }
        return Self(error, claw: MacOpenClawIDDeviceStore.shared.load()?.hostname ?? String(localized: "your claw"))
    }

    var offersSignIn: Bool {
        if case .signInEnded = self { return true }
        return false
    }

    var title: String {
        switch self {
        case .signInEnded: String(localized: "Sign in to reconnect")
        case .renewalUnavailable: String(localized: "Can’t reach OpenClaw ID")
        case .trustUnavailable: String(localized: "Connection needs setup")
        }
    }

    var message: String {
        switch self {
        case let .signInEnded(claw):
            String(
                format: String(localized: "Your OpenClaw ID sign-in has ended. Sign in again to reconnect to %@."),
                claw)
        case let .renewalUnavailable(claw):
            String(
                format: String(localized: """
                OpenClaw can’t renew your OpenClaw ID sign-in right now. It keeps trying and reconnects to %@ \
                when OpenClaw ID is reachable.
                """),
                claw)
        case let .trustUnavailable(claw):
            String(
                format: String(localized: """
                This Mac’s saved connection to %@ is incomplete. Open Connection settings to set it up again.
                """),
                claw)
        }
    }

    /// Why a sign-in started from one of these surfaces did not finish, or nil when the person
    /// cancelled it.
    static func signInFailure(_ error: Error) -> String? {
        switch error {
        case MacOpenClawIDSignInError.cancelled, is CancellationError:
            nil
        case let MacOpenClawIDSignInAgainError.differentAccount(claw):
            String(
                format: String(localized: "Sign in with the OpenClaw ID account this Mac joined %@ with."),
                claw)
        default:
            String(localized: "Sign-in didn’t finish. Check your connection, then try again.")
        }
    }
}
