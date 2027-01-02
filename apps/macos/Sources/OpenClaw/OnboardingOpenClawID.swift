import Foundation
import Observation

/// Native enrollment owns credentials and approval checks; views receive display data only.
/// Node approval and chat access are separate grants, never one six-digit ceremony.
@MainActor
protocol OnboardingOpenClawIDService {
    var unavailableReason: String? { get }
    var accountUnavailableReason: String? { get }
    func start(_ intent: OnboardingOpenClawIDIntent) async throws -> OnboardingOpenClawIDStep
    func perform(_ action: OnboardingOpenClawIDAction) async throws -> OnboardingOpenClawIDStep
    func withdrawApproval()
    func cancel()
}

extension OnboardingOpenClawIDService {
    func withdrawApproval() {}

    var accountUnavailableReason: String? {
        self.unavailableReason
    }
}

enum OnboardingOpenClawIDIntent {
    case makeReachable, connect, joinNode
    /// Replace the saved pairing of an upgraded claw, with that claw already chosen.
    case reconnect
}

enum OnboardingOpenClawIDAction {
    case resumeV2, discardV2
    case signIn, switchAccount, selectClaw(String), saveRecoveryKit, confirmRecoveryKit, requestNode, checkApproval,
         requestChat
    case pasteNodeInvitation(discoveryOrigin: String), cancelNode
    case approveFromDevice, askOwner, useRecoveryKit, chooseKitFile, retry, back
    /// Member join: open the invite step, read the copied invite link, send the request, or stop
    /// waiting and forget this Mac's request keys.
    case joinWithInvite, pasteInvite, requestJoin, cancelJoin
    case confirmCode(matches: Bool)
    /// The typed recovery code. It is passed straight to the enrollment and not kept in view state.
    case submitRecoveryKit(String)
}

struct OnboardingClaw: Identifiable, Equatable {
    let id: String
    let name: String
    let relationship: String
    let online: Bool?
}

enum OnboardingOpenClawIDStep: Equatable {
    enum Approver: Equatable {
        case ownerDevice, memberDevice, clawOwner
    }

    /// This Mac was already paired with the claw before its upgrade.
    enum Reconnecting: Equatable {
        case chat, chatAndTools
    }

    case signIn
    case nodeInvitation
    case nodeConnection(claw: String, connected: Bool)
    case claws(account: String, claws: [OnboardingClaw])
    // Recovery secrets stay in the service's custody, not in view state or diagnostics.
    case recoveryKit(hostname: String, saved: Bool)
    case addMac(claw: String, device: String, capabilities: String)
    case compareCode(claw: String, device: String, code: String, approvalURL: URL?)
    case chatAccess(claw: String, approvalURL: URL?)
    case connected(claw: String)
    case reachable(hostname: String)
    /// The OpenClaw ID sign-in window is open.
    case signingIn
    case requestV2(claw: String, member: Bool, reconnecting: Reconnecting? = nil)
    case compareV2(claw: String, code: String, approver: Approver)
    case kitV2(claw: String)
    case outstandingV2(claw: String)
    case pendingV2(claw: String)
    case connectedV2(claw: String)
    /// The owner picks how this Mac becomes their device.
    case chooseApproval(claw: String, device: String)
    /// A member adds this Mac to their account from another of their devices.
    case addMemberDevice(claw: String, device: String)
    /// The six digits are shown; the service waits for the approving device on its own, and opens
    /// its handoff only after the person confirmed the match here too. `member`: the approver is
    /// another of the member's devices, not an owner device.
    case deviceCompareCode(
        claw: String, device: String, code: String, approvalURL: URL?, confirmed: Bool, member: Bool)
    case recoveryKitEntry(claw: String)
    case ownerConnected(claw: String, device: String, approvedWith: String)
    /// A member joins with an owner's invite link.
    case inviteEntry
    /// The pasted invite is for `claw`; nothing is sent until the person asks to join.
    case memberRequest(claw: String, device: String, account: String)
    /// The request is with the claw; the service waits for an owner's approval on its own.
    case memberPending(claw: String, device: String, code: String? = nil)
    /// `role`: the invite's role; nil when another of the member's devices approved this Mac, which
    /// then has the account's role.
    case memberConnected(claw: String, device: String, role: String?)
    case problem(OnboardingOpenClawIDProblem)
}

enum OnboardingOpenClawIDProblem: Equatable {
    case clawOffline(claw: String)
    case denied(claw: String)
    case deviceLimit(claw: String)
    case expired(claw: String)
    case kitInvalid(claw: String)
    case notInvited(account: String)
    /// The copied text is not a working invite link, or Discovery does not know its claw.
    case inviteInvalid
    /// No owner decided on this Mac's request within the invite's seven days.
    case inviteExpired(claw: String)
    case signInFailed
    /// The upgraded claw is not among this account's claws.
    case notListed(claw: String, account: String, member: Bool)
    /// The claw's address uses a protocol this app does not implement.
    case updateRequired(claw: String)
}

extension OnboardingOpenClawIDStep {
    /// The code is shown and the service is waiting for the owner's decision.
    var isAwaitingApproval: Bool {
        switch self {
        case .deviceCompareCode, .memberPending: true
        default: false
        }
    }

    /// The join finished; completing it (primary connection, dashboard) may need a retry.
    var isJoined: Bool {
        switch self {
        case .ownerConnected, .memberConnected, .connectedV2: true
        default: false
        }
    }
}

@MainActor
@Observable
final class OnboardingOpenClawIDModel {
    private(set) var step: OnboardingOpenClawIDStep = .signIn
    private(set) var busy = false
    enum ApprovalProgress {
        case requesting, waiting, withdrawing
    }

    private(set) var approvalProgress: ApprovalProgress?
    private(set) var error: String?
    let unavailableReason: String?
    let accountUnavailableReason: String?
    @ObservationIgnored private let service: any OnboardingOpenClawIDService
    @ObservationIgnored private let onNodeConnected: (String) -> Void
    @ObservationIgnored private let onJoined: (String) throws -> Void
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var wait: Task<Void, Never>?

    init(
        service: any OnboardingOpenClawIDService,
        onNodeConnected: @escaping (String) -> Void = { _ in },
        onJoined: @escaping (String) throws -> Void = { try MacOpenClawIDJoinCompletion.finish(claw: $0) })
    {
        self.service = service
        self.onNodeConnected = onNodeConnected
        self.onJoined = onJoined
        self.unavailableReason = service.unavailableReason
        self.accountUnavailableReason = service.accountUnavailableReason
    }

    @discardableResult
    func begin(_ intent: OnboardingOpenClawIDIntent) -> Task<Void, Never>? {
        self.cancel()
        self.step = intent == .joinNode ? .nodeInvitation : .signIn
        guard self.unavailableReason == nil else { return nil }
        return self.run { try await self.service.start(intent) }
    }

    @discardableResult
    func perform(_ action: OnboardingOpenClawIDAction) -> Task<Void, Never>? {
        guard !self.busy, self.unavailableReason == nil else { return nil }
        self.wait?.cancel()
        self.wait = nil
        switch action {
        case .signIn, .switchAccount: self.step = .signingIn
        case .approveFromDevice, .askOwner:
            if case .requestV2 = self.step { self.approvalProgress = .requesting }
        case let .confirmCode(matches):
            if case .compareV2 = self.step { self.approvalProgress = matches ? .waiting : .withdrawing }
        default: break
        }
        if case .retry = action, self.step.isJoined {
            return self.run { self.step }
        }
        return self.run { try await self.service.perform(action) }
    }

    func withdrawApproval() {
        guard self.approvalProgress == .requesting || self.approvalProgress == .waiting else { return }
        self.approvalProgress = .withdrawing
        self.service.withdrawApproval()
    }

    func cancel() {
        self.task?.cancel()
        self.task = nil
        self.wait?.cancel()
        self.wait = nil
        self.service.cancel()
        self.busy = false
        self.approvalProgress = nil
        self.error = nil
        self.step = .signIn
    }

    private func run(_ operation: @escaping @MainActor () async throws -> OnboardingOpenClawIDStep)
        -> Task<Void, Never>
    {
        self.busy = true
        self.error = nil
        let task = Task { @MainActor in
            do {
                let step = try await operation()
                guard !Task.isCancelled else { return }
                try self.show(step)
            } catch {
                guard !Task.isCancelled else { return }
                // Service errors can carry sensitive response bodies; do not render them verbatim.
                self.error = "Setup did not finish. Try again or continue without OpenClaw ID."
            }
            self.busy = false
            self.approvalProgress = nil
        }
        self.task = task
        return task
    }

    private func show(_ step: OnboardingOpenClawIDStep) throws {
        self.step = step
        switch step {
        case let .nodeConnection(claw, true): self.onNodeConnected(claw)
        case let .connectedV2(claw): try self.onJoined(claw)
        case let .ownerConnected(claw, _, _), let .memberConnected(claw, _, _): try self.onJoined(claw)
        case .deviceCompareCode, .memberPending: self.awaitApproval()
        default: break
        }
    }

    /// Waits for the approving device or owner without blocking the sheet, so the person can still
    /// switch to the recovery kit or cancel a member request. Any other action cancels the wait.
    private func awaitApproval() {
        self.wait = Task { @MainActor in
            do {
                let step = try await self.service.perform(.checkApproval)
                guard !Task.isCancelled else { return }
                self.wait = nil
                try self.show(step)
            } catch {
                guard !Task.isCancelled else { return }
                self.wait = nil
                self.error = "Setup did not finish. Try again or continue without OpenClaw ID."
            }
        }
    }
}
