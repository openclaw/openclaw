import AppKit
import Foundation
import OpenClawKit

/// Accountless node enrollment. Account/owner signing and operator grants remain separate.
@MainActor
final class OnboardingNodeInvitationService: OnboardingOpenClawIDService {
    let unavailableReason: String?
    var accountUnavailableReason: String? {
        self.unavailableReason ?? """
        Native account sign-in is not available in this build. \
        You can use an owner-created node invitation instead.
        """
    }

    private let databaseURL: URL
    private let pendingStore: MacOpenClawIDDeviceStore?
    private let readInvitation: () throws -> String
    private let requiresV2: (String, String) -> Bool
    private let describeNode: () async throws -> OpenClawIDNodeEnrollmentDescription
    private let identityStore: (UUID) -> any OpenClawIDNodeIdentityStore
    private let http: any OpenClawIDNodeEnrollmentHTTP
    private let now: @Sendable () -> Int64
    private let install: (MacNodeOpenClawIDTarget) -> Void
    private let isConnected: (MacNodeOpenClawIDTarget) -> Bool
    private var invitation: String?
    private var invitationV2: OpenClawIDV2Invitation?
    private var pendingV2: (id: UUID, join: OpenClawIDV2Join)?
    private var origin: String?
    private var hostname: String?
    private var description: OpenClawIDNodeEnrollmentDescription?
    private var authority: MacNodeOpenClawIDRouteAuthority?
    private var enrollment: Task<MacNodeOpenClawIDTarget, Error>?
    private var installedTarget: MacNodeOpenClawIDTarget?

    convenience init() {
        self.init(
            databaseURL: MacNodeOpenClawIDSelectionStore.shared.databaseURL,
            pendingStore: .shared,
            unavailableReason: OpenClawIDNodeNativeEndpoint.isPackaged ? nil :
                "Node invitations are not available in this build because the native transport is not packaged.",
            readInvitation: {
                guard let link = NSPasteboard.general.string(forType: .string) else {
                    throw OpenClawIDNodeEnrollmentError.invalidLink
                }
                return link
            },
            requiresV2: { MacOpenClawIDDeviceStore.shared.requiresV2(hostname: $0, clawID: $1) },
            describeNode: { try await MacNodeModeCoordinator.shared.openClawIDEnrollmentDescription() },
            install: {
                MacNodeModeCoordinator.shared.selectOpenClawIDTarget($0)
                MacNodeModeCoordinator.shared.start()
            },
            isConnected: { MacNodeModeCoordinator.shared.isOpenClawIDTargetConnected($0) })
    }

    init(
        databaseURL: URL,
        pendingStore: MacOpenClawIDDeviceStore? = nil,
        unavailableReason: String? = nil,
        readInvitation: @escaping () throws -> String,
        requiresV2: @escaping (String, String) -> Bool = { _, _ in false },
        describeNode: @escaping () async throws -> OpenClawIDNodeEnrollmentDescription,
        identityStore: @escaping (UUID) -> any OpenClawIDNodeIdentityStore = {
            OpenClawIDNodeIdentityKeychainStore(enrollmentID: $0)
        },
        http: any OpenClawIDNodeEnrollmentHTTP = OpenClawIDNodeEnrollmentURLSession(),
        now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) },
        install: @escaping (MacNodeOpenClawIDTarget) -> Void,
        isConnected: @escaping (MacNodeOpenClawIDTarget) -> Bool)
    {
        self.databaseURL = databaseURL
        self.pendingStore = pendingStore
        self.unavailableReason = unavailableReason
        self.readInvitation = readInvitation
        self.requiresV2 = requiresV2
        self.describeNode = describeNode
        self.identityStore = identityStore
        self.http = http
        self.now = now
        self.install = install
        self.isConnected = isConnected
    }

    func start(_ intent: OnboardingOpenClawIDIntent) async throws -> OnboardingOpenClawIDStep {
        self.cancel()
        switch intent {
        case .joinNode:
            guard let pending = try self.pendingStore?.pendingNode() else { return .nodeInvitation }
            let description = try pending.join.nodeDescription()
            self.authority = MacNodeOpenClawIDRouteAuthority()
            self.pendingV2 = (pending.id, pending.join)
            self.origin = pending.origin.absoluteString
            self.description = description
            self.hostname = pending.join.hostname
            return .compareCode(
                claw: pending.join.hostname, device: description.displayName, code: pending.join.code, approvalURL: nil)
        case .connect, .reconnect: return .signIn
        case .makeReachable: throw CocoaError(.featureUnsupported)
        }
    }

    func perform(_ action: OnboardingOpenClawIDAction) async throws -> OnboardingOpenClawIDStep {
        switch action {
        case .cancelNode:
            if let pendingV2, self.installedTarget == nil { self.pendingStore?.clearPendingNode(pendingV2.id) }
            self.cancel()
            return .nodeInvitation
        case let .pasteNodeInvitation(discoveryOrigin):
            self.cancel()
            let authority = MacNodeOpenClawIDRouteAuthority()
            self.authority = authority
            // An entered origin wins over the one the owner's invitation carries.
            let entered = discoveryOrigin.isEmpty
                ? nil : try OpenClawIDNodeEnrollmentLink.discoveryOrigin(discoveryOrigin)
            let invitation = try self.readInvitation()
            if let link = try? OpenClawIDV2Invitation(invitation, kind: .node) {
                guard let origin = entered ?? MacOpenClawIDConfiguration.current()?.discoveryOrigin else {
                    throw OpenClawIDNodeEnrollmentError.discoveryOriginRequired
                }
                let description = try await self.describeNode()
                try authority.check()
                self.invitationV2 = link
                self.origin = origin.absoluteString
                self.hostname = link.hostname
                self.description = description
                return .addMac(
                    claw: link.hostname,
                    device: description.displayName,
                    capabilities: description.commands.joined(separator: ", "))
            }
            let link = try OpenClawIDNodeEnrollmentLink(invitation)
            guard !self.requiresV2(link.hostname, link.clawID) else {
                throw OpenClawIDNodeEnrollmentError.unsupportedVersion
            }
            guard let origin = entered ?? link.discoveryOrigin else {
                throw OpenClawIDNodeEnrollmentError.discoveryOriginRequired
            }
            let description = try await self.describeNode()
            try authority.check()
            self.invitation = invitation
            self.origin = origin.absoluteString
            self.hostname = link.hostname
            self.description = description
            return .addMac(
                claw: link.hostname,
                device: description.displayName,
                capabilities: description.commands.joined(separator: ", "))
        case .requestNode where self.invitationV2 != nil || self.pendingV2 != nil:
            return try await self.requestV2()
        case .requestNode:
            guard self.enrollment == nil, let invitation = self.invitation, let origin = self.origin,
                  let hostname = self.hostname, let description = self.description,
                  let authority = self.authority else { throw OpenClawIDNodeEnrollmentError.invalidLink }
            try authority.check()
            self.invitation = nil
            let id = UUID()
            let identityStore = self.identityStore(id)
            let databaseURL = self.databaseURL
            let http = self.http
            let now = self.now
            let codes = AsyncThrowingStream<String, Error>.makeStream()
            self.enrollment = Task {
                let store = OpenClawIDNodeNativeTrustStore(
                    databaseURL: databaseURL, enrollmentID: id, assertCurrent: { try authority.check() })
                do {
                    try authority.check()
                    let identity = try await OpenClawIDNodeIdentity.loadOrCreate(store: identityStore)
                    try authority.check()
                    let client = OpenClawIDNodeEnrollmentClient(http: http, trustStore: store, now: now)
                    _ = try await client.enroll(
                        joinLink: invitation,
                        discoveryOrigin: origin,
                        identity: identity,
                        description: description,
                        onVerificationCode: { code in
                            codes.continuation.yield(code)
                            codes.continuation.finish()
                        })
                    try authority.check()
                    await store.close()
                    return MacNodeOpenClawIDTarget(
                        hostname: hostname, enrollmentID: id, databaseURL: databaseURL, identityStore: identityStore)
                } catch {
                    codes.continuation.finish(throwing: error)
                    await store.close()
                    throw error
                }
            }
            var iterator = codes.stream.makeAsyncIterator()
            guard let code = try await iterator.next() else { throw CancellationError() }
            try authority.check()
            return .compareCode(claw: hostname, device: description.displayName, code: code, approvalURL: nil)
        case .checkApproval where self.pendingV2 != nil:
            return try await self.checkV2()
        case .checkApproval:
            guard let enrollment = self.enrollment, let authority = self.authority else {
                throw OpenClawIDNodeEnrollmentError.notAdmitted
            }
            let target = try await enrollment.value
            // No await between current-attempt validation and the coordinator's installation.
            try authority.check()
            if self.installedTarget == nil {
                self.install(target)
                self.installedTarget = target
            }
            return .nodeConnection(claw: target.hostname, connected: self.isConnected(target))
        default:
            throw CocoaError(.featureUnsupported)
        }
    }

    private func requestV2() async throws -> OnboardingOpenClawIDStep {
        guard let authority, let origin, let description else { throw OpenClawIDNodeEnrollmentError.invalidLink }
        try authority.check()
        if let invitationV2 {
            self.pendingV2 = try (UUID(), OpenClawIDV2Join(invitation: invitationV2, node: description))
            self.invitationV2 = nil
        }
        guard let pending = self.pendingV2 else { throw OpenClawIDNodeEnrollmentError.invalidLink }
        let discoveryOrigin = try OpenClawIDNodeEnrollmentLink.discoveryOrigin(origin)
        let discovery = OpenClawIDDiscoveryAccount(origin: discoveryOrigin, http: self.http, now: self.now)
        var request = pending.join
        if !request.submitted {
            try self.pendingStore?.stageNode(.init(id: pending.id, origin: discoveryOrigin, join: request))
            request = try await request.submit(discovery: discovery, idToken: nil)
            try authority.check()
            try self.pendingStore?.stageNode(.init(id: pending.id, origin: discoveryOrigin, join: request))
        }
        self.pendingV2 = (pending.id, request)
        return .compareCode(
            claw: request.hostname,
            device: description.displayName,
            code: request.code,
            approvalURL: nil)
    }

    private func checkV2() async throws -> OnboardingOpenClawIDStep {
        guard let authority, let pending = self.pendingV2, let origin, let description else {
            throw OpenClawIDNodeEnrollmentError.notAdmitted
        }
        try authority.check()
        if let target = self.installedTarget {
            return .nodeConnection(claw: target.hostname, connected: self.isConnected(target))
        }
        let discoveryOrigin = try OpenClawIDNodeEnrollmentLink.discoveryOrigin(origin)
        guard let relay = MacOpenClawIDConfiguration.current()?.relayURL else {
            throw OpenClawIDNodeEnrollmentError.unavailable
        }
        let request = pending.join
        guard request.submitted else { return try await self.requestV2() }
        let approved = try await request.finish(
            id: pending.id,
            discovery: .init(origin: discoveryOrigin, http: self.http, now: self.now),
            session: nil,
            relayURL: relay,
            databaseURL: self.databaseURL)
        do {
            try authority.check()
        } catch {
            if approved != nil { OpenClawIDV2Credential.forget(enrollmentID: pending.id) }
            throw error
        }
        guard let approved else {
            return .compareCode(
                claw: request.hostname, device: description.displayName, code: request.code, approvalURL: nil)
        }
        let target = MacNodeOpenClawIDTarget(
            hostname: approved.hostname,
            enrollmentID: pending.id,
            databaseURL: self.databaseURL,
            identityStore: self.identityStore(pending.id),
            clawID: approved.clawID,
            discoveryOrigin: discoveryOrigin)
        self.install(target)
        self.pendingStore?.clearPendingNode(pending.id)
        self.installedTarget = target
        return .nodeConnection(claw: target.hostname, connected: self.isConnected(target))
    }

    func cancel() {
        self.authority?.revoke()
        self.enrollment?.cancel()
        self.enrollment = nil
        self.authority = nil
        self.invitation = nil
        self.invitationV2 = nil
        self.pendingV2 = nil
        self.origin = nil
        self.hostname = nil
        self.description = nil
        // A completed installation belongs to the coordinator, not this presentation's lifetime.
        self.installedTarget = nil
    }
}
