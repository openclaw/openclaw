import Foundation
import OpenClawKit

/// How this Mac's OpenClaw ID connection state reads in the dashboard, alerts, Settings and the
/// status menu, and the one thing that fixes it. Display data only; the device store owns the state.
enum MacOpenClawIDConnectionIssue: Equatable {
    enum Action: String {
        case signInAgain, reconnect, tryAgain, removePairing, connectAnother, viewRequest, checkAccess,
             update, resumeTools, declineTools
    }

    /// The sign-in ended: signed out at OpenClaw ID, its refresh token revoked, or never renewed.
    case signInEnded(claw: String)
    /// Renewal failed for now; it retries on the next check without asking the person.
    case renewalUnavailable(claw: String)
    /// This Mac has no saved verification for the claw.
    case trustUnavailable(claw: String)
    /// The claw's own key signed the handover of its address to a new identity.
    case upgraded(claw: String, member: Bool, ranTools: Bool, requestEnded: Bool)
    /// The claw's own key signed the end of its link.
    case unlinked(claw: String)
    /// Discovery says the claw is gone, without evidence this Mac can verify.
    case unverified(claw: String)
    /// The claw's address uses a protocol this app does not implement. `retired`: the claw's own key
    /// also signed the end of the saved pairing, so it can be removed here.
    case updateRequired(claw: String, retired: Bool = false)
    /// A member request is with the claw's owner.
    case waitingForOwner(claw: String)
    /// New keys are saved, and their access is not confirmed.
    case accessUnconfirmed(claw: String)
    /// The claw did not answer.
    case clawUnreachable(claw: String)
    /// Connected again after an upgrade; the replaced pairing also ran tools.
    case toolsOff(claw: String)

    init?(_ error: Error, claw: String) {
        switch error {
        case OpenClawIDDeviceRouteError.signInRequired: self = .signInEnded(claw: claw)
        case OpenClawIDDeviceRouteError.renewalUnavailable: self = .renewalUnavailable(claw: claw)
        case OpenClawIDDeviceRouteError.trustUnavailable: self = .trustUnavailable(claw: claw)
        case OpenClawIDRetirementError.unverified: self = .unverified(claw: claw)
        case OpenClawIDRetirementError.updateRequired: self = .updateRequired(claw: claw)
        case OpenClawIDRetirementError.retired(.unlinked): self = .unlinked(claw: claw)
        case OpenClawIDRetirementError.retired(.upgraded):
            self = .upgraded(claw: claw, member: false, ranTools: false, requestEnded: false)
        case OpenClawIDNodeTransportError.closed, OpenClawIDNodeTransportError.deadline:
            self = .clawUnreachable(claw: claw)
        default: return nil
        }
    }

    /// The issue for this Mac's OpenClaw ID claw, if `error` is one.
    @MainActor
    static func current(_ error: Error, store: MacOpenClawIDDeviceStore = .shared) -> Self? {
        guard let issue = Self(error, claw: store.load()?.hostname ?? String(localized: "your claw")) else {
            return nil
        }
        return Self.blocking(store) ?? issue
    }

    /// What stops the saved pairing until the person acts. It survives a restart.
    @MainActor
    static func blocking(_ store: MacOpenClawIDDeviceStore) -> Self? {
        store.reconnect.observe()
        let device = store.load()
        let retirement = device.flatMap { store.reconnect.retirement(of: $0) }
        if device == nil || retirement != nil {
            if let pending = store.pendingRecovery() { return .accessUnconfirmed(claw: pending.hostname) }
            if let join = store.pendingJoin() { return .waitingForOwner(claw: join.hostname) }
        }
        guard let device, let retirement else { return nil }
        guard retirement.successorClawID != nil else { return .unlinked(claw: device.hostname) }
        guard retirement.unsupportedProtocol == nil else {
            return .updateRequired(claw: device.hostname, retired: true)
        }
        return .upgraded(
            claw: device.hostname,
            member: device.memberRole != nil || device.memberAccountID != nil,
            ranTools: device.nodeEnrollmentID != nil,
            requestEnded: store.reconnect.requestEnded(for: device.hostname))
    }

    /// What keeps the selected Gateway from connecting, when that Gateway is this Mac's OpenClaw ID claw.
    /// A saved pairing says nothing about any other Gateway the person selected.
    @MainActor
    static func ofPrimary(
        mode: AppState.ConnectionMode = AppStateStore.shared.connectionMode,
        remoteUrl: String = AppStateStore.shared.remoteUrl,
        transport: AppState.RemoteTransport = AppStateStore.shared.remoteTransport,
        store: MacOpenClawIDDeviceStore = .shared) -> Self?
    {
        store.reconnect.observe()
        guard transport == .direct, let hostname = store.load()?.hostname,
              MacOpenClawIDJoinCompletion.primaryIsJoinedClaw(mode: mode, remoteUrl: remoteUrl, serves: {
                  $0.host?.lowercased() == hostname.lowercased()
              })
        else { return nil }
        return Self.blocking(store) ?? store.reconnect.routeIssue
    }

    /// The state Settings and the status menu show without a failed request in hand.
    @MainActor
    static func visible(_ store: MacOpenClawIDDeviceStore) -> Self? {
        if let blocking = blocking(store) { return blocking }
        guard let device = store.load() else { return nil }
        if let issue = store.reconnect.routeIssue { return issue }
        return store.reconnect.offersTools(for: device) ? .toolsOff(claw: device.hostname) : nil
    }

    /// A step to finish rather than something that went wrong.
    var isNextStep: Bool {
        switch self {
        case .upgraded, .waitingForOwner, .accessUnconfirmed, .updateRequired, .toolsOff: true
        default: false
        }
    }

    var offersSignIn: Bool {
        self.action == .signInAgain
    }

    var action: Action {
        switch self {
        case .signInEnded: .signInAgain
        case .upgraded: .reconnect
        case .unlinked: .removePairing
        case .updateRequired: .update
        case .waitingForOwner: .viewRequest
        case .accessUnconfirmed: .checkAccess
        case .toolsOff: .resumeTools
        case .renewalUnavailable, .trustUnavailable, .unverified, .clawUnreachable: .tryAgain
        }
    }

    var secondaryAction: Action? {
        switch self {
        case .upgraded, .updateRequired(_, retired: true): .removePairing
        case .unlinked: .connectAnother
        case .toolsOff: .declineTools
        default: nil
        }
    }

    func label(_ action: Action) -> String {
        switch action {
        case .signInAgain: String(localized: "Sign In…")
        case .reconnect: String(localized: "Sign In to Reconnect…")
        case .tryAgain: String(localized: "Try Again")
        case .removePairing:
            if case .unlinked = self {
                String(localized: "Remove Saved Pairing…")
            } else {
                String(localized: "Remove This Mac…")
            }
        case .connectAnother: String(localized: "Connect to Another Claw…")
        case .viewRequest: String(localized: "View Request…")
        case .checkAccess: String(localized: "Check Access…")
        case .update: String(localized: "Check for Updates…")
        case .resumeTools: String(localized: "Turn On Tools…")
        case .declineTools: String(localized: "Not Now")
        }
    }

    var title: String {
        switch self {
        case .signInEnded: String(localized: "Sign in to reconnect")
        case .renewalUnavailable: String(localized: "Can’t reach OpenClaw ID")
        case .trustUnavailable: String(localized: "Connection needs setup")
        case .upgraded: String(localized: "This claw upgraded its security")
        case .unlinked: String(localized: "This claw was unlinked")
        case .unverified: String(localized: "Couldn’t verify this claw’s status")
        case .updateRequired: String(localized: "Update OpenClaw to reconnect")
        case .waitingForOwner: String(localized: "Waiting for approval")
        case .accessUnconfirmed: String(localized: "Finish reconnecting this Mac")
        case let .clawUnreachable(claw): String(format: String(localized: "Can’t reach %@"), claw)
        case .toolsOff: String(localized: "Turn tools back on?")
        }
    }

    /// Lines after the message: what else the person should know before acting.
    var details: [String] {
        guard case let .upgraded(claw, _, ranTools, requestEnded) = self else { return [] }
        var lines: [String] = []
        if requestEnded { lines.append(String(localized: "Your last request expired. Start a new one.")) }
        if ranTools {
            lines.append(String(
                format: String(localized: """
                This Mac also ran tools for %@. You can turn them back on after it’s approved.
                """),
                claw))
        }
        return lines
    }

    var message: String {
        switch self {
        case let .upgraded(claw, member, _, _):
            String(
                format: member
                    ? String(localized: """
                    Sign in to reconnect this Mac to %@. If the owner hasn’t added you back, you’ll need a new \
                    invite from them.
                    """)
                    : String(localized: """
                    Sign in to reconnect this Mac to %@. Then approve it from your claw or a device that’s \
                    already connected, or use your new recovery kit.
                    """),
                claw)
        case let .unlinked(claw):
            String(
                format: String(localized: """
                The owner unlinked %@ from OpenClaw ID, so this Mac can’t reach it anymore. Remove the saved \
                pairing or connect to another claw.
                """),
                claw)
        case let .unverified(claw):
            String(
                format: String(localized: """
                OpenClaw ID says %@ is no longer available, but this Mac couldn’t confirm that came from your \
                claw. Nothing on this Mac was changed.
                """),
                claw)
        case let .updateRequired(claw, _):
            String(
                format: String(localized: """
                %@ uses a newer version of OpenClaw ID than this app supports. This Mac’s saved pairing is kept.
                """),
                claw)
        case let .waitingForOwner(claw):
            String(format: String(localized: "An owner of %@ needs to approve this Mac."), claw)
        case let .accessUnconfirmed(claw):
            String(
                format: String(localized: """
                This Mac saved its new keys for %@ but hasn’t confirmed access yet. Sign in to check.
                """),
                claw)
        case .clawUnreachable:
            String(localized: "Make sure the computer running it is on and connected. OpenClaw keeps trying.")
        case let .toolsOff(claw):
            String(
                format: String(localized: """
                This Mac ran tools for %@ before the upgrade. Your assistant can’t use this Mac until you turn \
                them back on.
                """),
                claw)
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
