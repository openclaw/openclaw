import Foundation
import Observation
import OpenClawKit

/// The verified end of the saved pairing's claw. It explains the pairing; the pairing itself stays
/// until a new one is saved or the person removes it.
struct MacOpenClawIDRetirement: Equatable {
    let enrollmentID: UUID
    let kind: OpenClawIDRetirement
    /// A protocol Discovery named for the address that this app does not implement.
    var unsupportedProtocol: String?

    var successorClawID: String? {
        if case let .upgraded(successor) = self.kind { return successor }
        return nil
    }
}

/// What this Mac must remember to reconnect after its claw was upgraded or unlinked. It holds no
/// keys and no request secrets.
@MainActor
@Observable
final class MacOpenClawIDReconnectState {
    @ObservationIgnored private let defaults: UserDefaults
    private let retirementKey = "openclaw.mac.openClawID.retirement"
    private let toolsKey = "openclaw.mac.openClawID.resumeTools"
    private let requestKey = "openclaw.mac.openClawID.unfinishedRequest"
    private var revision = 0

    /// Why the last check of a pairing that is still saved failed, when it needs more than waiting.
    var routeIssue: MacOpenClawIDConnectionIssue?
    /// An access request is open in this process, so it has not ended yet.
    private(set) var requestIsOpen = false

    init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    func changed() {
        self.revision &+= 1
    }

    func observe() {
        _ = self.revision
    }

    func retirement(of device: MacOpenClawIDDevice) -> MacOpenClawIDRetirement? {
        _ = self.revision
        guard let fields = self.defaults.dictionary(forKey: self.retirementKey) as? [String: String],
              fields["enrollmentID"] == device.deviceEnrollmentID.uuidString else { return nil }
        let kind: OpenClawIDRetirement
        switch fields["kind"] {
        case "unlinked": kind = .unlinked
        case "upgraded":
            guard let successor = fields["successorClawID"] else { return nil }
            kind = .upgraded(successorClawID: successor)
        default: return nil
        }
        return .init(
            enrollmentID: device.deviceEnrollmentID, kind: kind, unsupportedProtocol: fields["unsupportedProtocol"])
    }

    func save(_ retirement: MacOpenClawIDRetirement) {
        var fields = ["enrollmentID": retirement.enrollmentID.uuidString]
        fields["kind"] = retirement.kind == .unlinked ? "unlinked" : "upgraded"
        fields["successorClawID"] = retirement.successorClawID
        fields["unsupportedProtocol"] = retirement.unsupportedProtocol
        self.defaults.set(fields, forKey: self.retirementKey)
        self.routeIssue = nil
        self.changed()
    }

    func clearRetirement() {
        self.defaults.removeObject(forKey: self.retirementKey)
        self.routeIssue = nil
        self.changed()
    }

    /// The replaced pairing ran tools, and the new one has not been asked about them yet.
    func offersTools(for device: MacOpenClawIDDevice) -> Bool {
        _ = self.revision
        return device.nodeEnrollmentID == nil && device.memberRole == nil && device.memberAccountID == nil &&
            self.defaults.string(forKey: self.toolsKey) == device.hostname
    }

    func setToolsOffer(hostname: String?) {
        if let hostname {
            self.defaults.set(hostname, forKey: self.toolsKey)
        } else {
            self.defaults.removeObject(forKey: self.toolsKey)
        }
        self.changed()
    }

    /// An access request for `hostname` started and ended without an answer.
    func requestEnded(for hostname: String) -> Bool {
        _ = self.revision
        return !self.requestIsOpen && self.defaults.string(forKey: self.requestKey) == hostname
    }

    func requestStarted(hostname: String) {
        self.requestIsOpen = true
        self.defaults.set(hostname, forKey: self.requestKey)
        self.changed()
    }

    /// The request is no longer open. `answered`: it was approved, declined or cancelled on purpose.
    func requestClosed(answered: Bool) {
        self.requestIsOpen = false
        if answered { self.defaults.removeObject(forKey: self.requestKey) }
        self.changed()
    }
}
