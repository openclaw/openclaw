import Foundation
import OpenClawKit

/// This Mac as an OpenClaw ID device of one claw. Preferences select it; D, W and W_node live in
/// their own Keychain items and the pin and restart inputs in the native trust store.
struct MacOpenClawIDDevice: Equatable {
    enum Approval: String { case device, recoveryKit, invite, recoveryV2 }

    let hostname: String
    let clawID: String
    let discoveryOrigin: URL
    /// Selects D, W and the device's trust row.
    var deviceEnrollmentID: UUID
    /// Selects W_node and its trust row while this Mac runs tools for the claw.
    var nodeEnrollmentID: UUID?
    let approvedWith: Approval
    /// The invite's role when this Mac joined as a member; nil for an owner device. Members have
    /// no node and none of the owner's device actions.
    var memberRole: String?
    /// The OpenClaw ID account a member device joined for. Only its Discovery session can tell that
    /// the claw no longer lists this member; another account's session is asked to sign in again.
    var memberAccountID: String?
    var ownerAccountID: String?

    func sameOperator(as other: Self) -> Bool {
        var candidate = other
        candidate.nodeEnrollmentID = self.nodeEnrollmentID
        return candidate == self
    }

    var admission: OpenClawIDAdmission {
        self.memberRole == nil ? .owner : .member
    }
}

enum MacOpenClawIDSignInAgainError: Error, Equatable {
    case differentAccount(claw: String)
}

/// A member join waiting for an owner's approval. D and W are already in the Keychain under
/// `deviceEnrollmentID`; the redemption is with the claw's Gateway.
struct MacOpenClawIDPendingJoin: Equatable {
    let hostname: String
    let clawID: String
    let rootFingerprint: String
    let discoveryOrigin: URL
    let deviceEnrollmentID: UUID
    /// The OpenClaw ID account the request was sent for; another account's sign-in does not resume it.
    let accountID: String
    let requestedAt: Date
    var comparisonCode: String?

    /// A redemption no owner decided on expires at the Gateway after seven days.
    func expired(now: Date = Date()) -> Bool {
        now.timeIntervalSince(self.requestedAt) >= 7 * 86400
    }
}

/// Owns which claw this Mac is an owner or member device of, its Discovery session and the Keychain keys.
/// The node worker only ever receives W_node through the node coordinator's selection.
@MainActor
final class MacOpenClawIDDeviceStore {
    static let shared = MacOpenClawIDDeviceStore(
        defaults: AppDefaults.standard,
        databaseURL: MacNodeOpenClawIDSelectionStore.shared.databaseURL)

    private var localRemoval: UUID?
    private var signingIn: Task<Void, Error>?
    private var rejectedAccount = false
    private let defaults: UserDefaults
    private let removalKey = "openclaw.mac.openClawID.lastRemoval"
    private let pendingKey = "openclaw.mac.openClawID.pendingJoin"
    private let key = "openclaw.mac.openClawID.device"
    let databaseURL: URL

    private let sessionStorage: any OpenClawIDSessionStorage
    private let renewal: OpenClawIDSessionRenewal?
    let http: any OpenClawIDNodeEnrollmentHTTP
    let reconnect: MacOpenClawIDReconnectState

    init(
        defaults: UserDefaults,
        databaseURL: URL,
        sessionStorage: any OpenClawIDSessionStorage = OpenClawIDSessionKeychainStore(
            service: AppProfile.current.keychainService(base: "ai.openclaw.openclaw-id-session")),
        configuration: MacOpenClawIDConfiguration? = .current(),
        http: any OpenClawIDNodeEnrollmentHTTP = OpenClawIDNodeEnrollmentURLSession())
    {
        self.defaults = defaults
        self.databaseURL = databaseURL
        self.sessionStorage = sessionStorage
        self.http = http
        self.reconnect = MacOpenClawIDReconnectState(defaults: defaults)
        self.renewal = configuration.map {
            OpenClawIDSessionRenewal(
                storage: sessionStorage,
                issuer: OpenClawIDIssuer(issuer: $0.issuer, clientID: $0.clientID, http: http),
                discovery: OpenClawIDDiscoveryAccount(origin: $0.discoveryOrigin, http: http))
        }
    }

    private let pendingRecoveryKey = "openclaw.mac.openClawID.pendingRecovery"

    func load() -> MacOpenClawIDDevice? {
        self.readDevice(self.key)
    }

    func pendingRecovery() -> MacOpenClawIDDevice? {
        guard let pending = self.readDevice(self.pendingRecoveryKey), pending.approvedWith == .recoveryV2,
              pending.deviceEnrollmentID != self.load()?.deviceEnrollmentID else { return nil }
        return pending
    }

    func stageRecovery(_ device: MacOpenClawIDDevice, replacing previousID: UUID? = nil) throws {
        try Task.checkCancellation()
        let pending = self.pendingRecovery()
        guard device.approvedWith == .recoveryV2, pending?.deviceEnrollmentID == previousID,
              device.deviceEnrollmentID != previousID else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        if let pending {
            guard pending.hostname == device.hostname, pending.clawID == device.clawID,
                  pending.discoveryOrigin == device.discoveryOrigin
            else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        }
        self.writeDevice(device, key: self.pendingRecoveryKey)
        self.reconnect.requestClosed(answered: true)
        if let previousID { OpenClawIDV2Credential.forget(enrollmentID: previousID) }
    }

    func clearPendingRecovery(_ id: UUID) {
        guard self.readDevice(self.pendingRecoveryKey)?.deviceEnrollmentID == id else { return }
        self.defaults.removeObject(forKey: self.pendingRecoveryKey)
        self.reconnect.changed()
        if self.load()?.deviceEnrollmentID != id { OpenClawIDV2Credential.forget(enrollmentID: id) }
    }

    private func readDevice(_ key: String) -> MacOpenClawIDDevice? {
        guard let fields = self.defaults.dictionary(forKey: key) as? [String: String],
              let hostname = fields["hostname"], let clawID = fields["clawID"],
              let origin = fields["discoveryOrigin"].flatMap(URL.init(string:)),
              let device = fields["deviceEnrollmentID"].flatMap(UUID.init(uuidString:)),
              let approval = fields["approvedWith"].flatMap(MacOpenClawIDDevice.Approval.init(rawValue:))
        else { return nil }
        return .init(
            hostname: hostname,
            clawID: clawID,
            discoveryOrigin: origin,
            deviceEnrollmentID: device,
            nodeEnrollmentID: fields["nodeEnrollmentID"].flatMap(UUID.init(uuidString:)),
            approvedWith: approval,
            memberRole: fields["memberRole"],
            memberAccountID: fields["memberAccountID"],
            ownerAccountID: fields["ownerAccountID"])
    }

    func requiresV2(hostname: String, clawID: String) -> Bool {
        self.v2Devices.contains { $0.hostname == hostname || $0.clawID == clawID } ||
            self.upgradedDevice?.hostname == hostname
    }

    var holdsV2: Bool {
        !self.v2Devices.isEmpty || self.upgradedDevice != nil
    }

    /// The saved v1 pairing whose claw handed its address to a v2 claw.
    var upgradedDevice: MacOpenClawIDDevice? {
        self.load().flatMap { self.reconnect.retirement(of: $0)?.successorClawID == nil ? nil : $0 }
    }

    func retirement() -> MacOpenClawIDRetirement? {
        self.load().flatMap { self.reconnect.retirement(of: $0) }
    }

    /// Records a retirement the claw's pinned key signed. The pairing and its keys stay saved.
    func recordRetirement(_ kind: OpenClawIDRetirement, of device: MacOpenClawIDDevice) async {
        guard self.load()?.deviceEnrollmentID == device.deviceEnrollmentID else { return }
        self.reconnect.save(.init(enrollmentID: device.deviceEnrollmentID, kind: kind))
        await self.refreshAddressProtocol()
    }

    /// Asks Discovery which protocol serves an upgraded claw's address. The answer is unsigned: it
    /// only decides whether to ask for an app update.
    func refreshAddressProtocol() async {
        guard let device = self.upgradedDevice else { return }
        let discovery = OpenClawIDDiscoveryAccount(origin: device.discoveryOrigin, http: self.http)
        guard let answer = try? await discovery.hostnameProtocol(device.hostname),
              let current = self.load(), current.deviceEnrollmentID == device.deviceEnrollmentID,
              var retirement = self.reconnect.retirement(of: current) else { return }
        if case let .unsupported(name) = answer {
            retirement.unsupportedProtocol = name
        } else {
            retirement.unsupportedProtocol = nil
        }
        self.reconnect.save(retirement)
    }

    private var v2Devices: [MacOpenClawIDDevice] {
        [self.load(), self.pendingRecovery()].compactMap(\.self).filter { $0.approvedWith == .recoveryV2 }
    }

    func save(_ device: MacOpenClawIDDevice?) {
        guard let device else {
            self.defaults.removeObject(forKey: self.key)
            self.reconnect.clearRetirement()
            self.reconnect.setToolsOffer(hostname: nil)
            return
        }
        if let replaced = self.upgradedDevice, replaced.deviceEnrollmentID != device.deviceEnrollmentID {
            let resumesTools = replaced.nodeEnrollmentID != nil && replaced.hostname == device.hostname
            self.reconnect.setToolsOffer(hostname: resumesTools ? device.hostname : nil)
        }
        if let previous = self.load(), previous.deviceEnrollmentID != device.deviceEnrollmentID {
            self.reconnect.clearRetirement()
        }
        if device.nodeEnrollmentID != nil { self.reconnect.setToolsOffer(hostname: nil) }
        self.writeDevice(device, key: self.key)
        self.clearRemoval()
        self.reconnect.changed()
    }

    private func writeDevice(_ device: MacOpenClawIDDevice, key: String) {
        var fields = [
            "hostname": device.hostname,
            "clawID": device.clawID,
            "discoveryOrigin": device.discoveryOrigin.absoluteString,
            "deviceEnrollmentID": device.deviceEnrollmentID.uuidString,
            "approvedWith": device.approvedWith.rawValue,
        ]
        fields["nodeEnrollmentID"] = device.nodeEnrollmentID?.uuidString
        fields["memberRole"] = device.memberRole
        fields["memberAccountID"] = device.memberAccountID
        fields["ownerAccountID"] = device.ownerAccountID
        self.defaults.set(fields, forKey: key)
    }

    func pendingJoin() -> MacOpenClawIDPendingJoin? {
        guard let fields = self.defaults.dictionary(forKey: self.pendingKey),
              let hostname = fields["hostname"] as? String, let clawID = fields["clawID"] as? String,
              let root = fields["rootFingerprint"] as? String,
              let origin = (fields["discoveryOrigin"] as? String).flatMap(URL.init(string:)),
              let device = (fields["deviceEnrollmentID"] as? String).flatMap(UUID.init(uuidString:)),
              let account = fields["accountID"] as? String, let requested = fields["requestedAt"] as? Double
        else { return nil }
        return .init(
            hostname: hostname,
            clawID: clawID,
            rootFingerprint: root,
            discoveryOrigin: origin,
            deviceEnrollmentID: device,
            accountID: account,
            requestedAt: Date(timeIntervalSince1970: requested),
            comparisonCode: fields["comparisonCode"] as? String)
    }

    func savePendingJoin(_ join: MacOpenClawIDPendingJoin?) {
        defer { self.reconnect.changed() }
        guard let join else {
            self.defaults.removeObject(forKey: self.pendingKey)
            return
        }
        var fields: [String: Any] = [
            "hostname": join.hostname, "clawID": join.clawID, "rootFingerprint": join.rootFingerprint,
            "discoveryOrigin": join.discoveryOrigin.absoluteString,
            "deviceEnrollmentID": join.deviceEnrollmentID.uuidString, "accountID": join.accountID,
            "requestedAt": join.requestedAt.timeIntervalSince1970,
        ]
        fields["comparisonCode"] = join.comparisonCode
        self.defaults.set(fields, forKey: self.pendingKey)
    }

    struct PendingNode {
        let id: UUID
        let origin: URL
        let join: OpenClawIDV2Join
    }

    private func pendingNodeKey(owner: UUID?) -> String {
        owner.map { "openclaw.mac.openClawID.pendingTools." + $0.uuidString } ?? "openclaw.mac.openClawID.pendingNode"
    }

    func stageNode(_ node: PendingNode, owner: UUID? = nil) throws {
        let key = self.pendingNodeKey(owner: owner)
        let current = self.defaults.dictionary(forKey: key)?["id"] as? String
        guard current == nil || current == node.id.uuidString else { throw OpenClawIDNodeEnrollmentError.notAdmitted }
        try node.join.savePending(id: node.id, origin: node.origin)
        self.defaults.set(["id": node.id.uuidString, "origin": node.origin.absoluteString], forKey: key)
    }

    func pendingNode(owner: UUID? = nil) throws -> PendingNode? {
        let key = self.pendingNodeKey(owner: owner)
        guard let fields = self.defaults.dictionary(forKey: key) as? [String: String],
              let id = fields["id"].flatMap(UUID.init(uuidString:)), let text = fields["origin"] else { return nil }
        let origin = try OpenClawIDNodeEnrollmentLink.discoveryOrigin(text)
        let join = try OpenClawIDV2Join.resume(id: id, origin: origin)
        _ = try join.nodeDescription()
        return .init(id: id, origin: origin, join: join)
    }

    func clearPendingNode(_ id: UUID, owner: UUID? = nil) {
        let key = self.pendingNodeKey(owner: owner)
        guard self.defaults.dictionary(forKey: key)?["id"] as? String == id.uuidString else { return }
        self.defaults.removeObject(forKey: key)
        OpenClawIDV2Join.forgetPending(id: id)
    }

    func movePendingTools(from previous: UUID, to next: UUID) {
        let key = self.pendingNodeKey(owner: previous)
        guard let fields = self.defaults.dictionary(forKey: key) else { return }
        self.defaults.set(fields, forKey: self.pendingNodeKey(owner: next))
        self.defaults.removeObject(forKey: key)
    }

    func lastRemoval() -> MacOpenClawIDRemoval? {
        guard let fields = self.defaults.dictionary(forKey: self.removalKey),
              let hostname = fields["hostname"] as? String,
              let timestamp = fields["timestamp"] as? Double,
              let origin = (fields["origin"] as? String).flatMap(MacOpenClawIDRemoval.Origin.init(rawValue:))
        else { return nil }
        return .init(
            hostname: hostname,
            date: Date(timeIntervalSince1970: timestamp),
            origin: origin,
            member: fields["member"] as? Bool ?? false)
    }

    func clearRemoval() {
        self.defaults.removeObject(forKey: self.removalKey)
    }

    /// Retain the local intent while the signed revocation and its lost-response verification run.
    func beginLocalRemoval(_ device: MacOpenClawIDDevice) {
        self.localRemoval = device.deviceEnrollmentID
    }

    func endLocalRemoval(_ device: MacOpenClawIDDevice) {
        if self.localRemoval == device.deviceEnrollmentID { self.localRemoval = nil }
    }

    /// Both local removal and a verified remote removal retire the same device-local state.
    func remove(
        _ device: MacOpenClawIDDevice,
        origin: MacOpenClawIDRemoval.Origin,
        now: Date = Date(),
        stopRoute: () -> Void = { MacOpenClawIDOperatorRoute.shared.stop() },
        deselectNode: (() -> Void)? = nil,
        forgetKeys: ((MacOpenClawIDDevice) async -> Void)? = nil,
        clearPrimary: (() -> Void)? = nil) async
    {
        guard let current = self.load(), current.deviceEnrollmentID == device.deviceEnrollmentID else { return }
        let device = current
        let removal = MacOpenClawIDRemoval(
            hostname: device.hostname,
            date: now,
            origin: self.localRemoval == device.deviceEnrollmentID ? .here : origin,
            member: device.memberRole != nil)
        self.defaults.set([
            "hostname": removal.hostname, "shortName": removal.shortName,
            "timestamp": removal.date.timeIntervalSince1970, "origin": removal.origin.rawValue,
            "member": removal.member,
        ], forKey: self.removalKey)
        stopRoute()
        if let deselectNode {
            deselectNode()
        } else if let nodeID = device.nodeEnrollmentID {
            MacNodeModeCoordinator.shared.deselectOpenClawIDTarget(enrollmentID: nodeID)
        }
        if let pending = try? self.pendingNode(owner: device.deviceEnrollmentID) {
            self.clearPendingNode(pending.id, owner: device.deviceEnrollmentID)
        }
        self.save(nil)
        if let clearPrimary {
            clearPrimary()
        } else {
            try? MacOpenClawIDJoinCompletion.deselectPrimary(device.hostname)
        }
        if let forgetKeys {
            await forgetKeys(device)
        } else {
            await self.signOut()
            await self.forgetKeys(device)
        }
    }

    /// Removes a pairing whose claw signed its own retirement. No claw is left to tell, so this is local.
    func removeRetired(_ device: MacOpenClawIDDevice) async {
        guard let current = self.load(), current.deviceEnrollmentID == device.deviceEnrollmentID,
              self.reconnect.retirement(of: current) != nil else { return }
        await self.remove(current, origin: .here)
    }

    /// The node coordinator's selection for this device's W_node, if it runs tools.
    func nodeTarget(_ device: MacOpenClawIDDevice) -> MacNodeOpenClawIDTarget? {
        guard device.memberRole == nil, device.memberAccountID == nil else { return nil }
        return device.nodeEnrollmentID.map {
            MacNodeOpenClawIDTarget(
                hostname: device.hostname,
                enrollmentID: $0,
                databaseURL: self.databaseURL,
                identityStore: OpenClawIDNodeIdentityKeychainStore(enrollmentID: $0, purpose: .node),
                clawID: device.approvedWith == .recoveryV2 ? device.clawID : nil,
                discoveryOrigin: device.approvedWith == .recoveryV2 ? device.discoveryOrigin : nil)
        }
    }

    /// What the operator route dials with: W, re-verified against the pin before every dial. The
    /// node key and Discovery session are read again for each verification, so turning tools on or
    /// off, or signing in again, takes effect without replacing the route.
    func operatorEnrollment() -> MacOpenClawIDOperatorEnrollment? {
        guard let device = self.load() else { return nil }
        let databaseURL = self.databaseURL
        return .init(id: device.deviceEnrollmentID, hostname: device.hostname) {
            if device.approvedWith == .recoveryV2 {
                let store = OpenClawIDNodeNativeTrustStore(
                    databaseURL: databaseURL,
                    enrollmentID: device.deviceEnrollmentID,
                    assertCurrent: {})
                let enrolled = try await OpenClawIDV2Credential.restore(
                    enrollmentID: device.deviceEnrollmentID,
                    hostname: device.hostname,
                    clawID: device.clawID,
                    discoveryOrigin: device.discoveryOrigin,
                    store: store)
                await store.close()
                guard enrolled.matchesOperator(memberAccountID: device.memberAccountID),
                      (device.memberRole == nil) == (device.memberAccountID == nil)
                else {
                    throw OpenClawIDNodeEnrollmentError.notAdmitted
                }
                let route = await MacOpenClawIDV2Route(store: self, device: device, channel: enrolled.channel)
                return MacOpenClawIDOperatorCredential(
                    identity: enrolled.identity,
                    verifiedTarget: { (enrolled.serverKey, enrolled.relayURL) },
                    close: {},
                    verifiedChannel: {
                        do {
                            let channel = try await route.resolve()
                            await self.recordRouteCheck(nil, of: route.device)
                            return channel
                        } catch {
                            await self.recordRouteCheck(error, of: route.device)
                            throw error
                        }
                    },
                    signMembership: { statement in
                        try route.requireSelected()
                        return try enrolled.channel.dashboardMembershipProof(statement)
                    })
            }
            let peer = try await OpenClawIDNodeIdentity.loadOrCreate(store: OpenClawIDNodeIdentityKeychainStore(
                enrollmentID: device.deviceEnrollmentID, purpose: .devicePeer))
            let store = OpenClawIDNodeNativeTrustStore(
                databaseURL: databaseURL, enrollmentID: device.deviceEnrollmentID, assertCurrent: {})
            return MacOpenClawIDOperatorCredential(
                identity: peer,
                verifiedTarget: {
                    let nodeID = await MainActor.run { self.load()?.nodeEnrollmentID }
                    return try await self.checkPairing(device, peer: peer, store: store) {
                        try await nodeID.asyncMap {
                            try await OpenClawIDNodeIdentity.loadOrCreate(
                                store: OpenClawIDNodeIdentityKeychainStore(enrollmentID: $0, purpose: .node))
                        }
                    }
                },
                close: { await store.close() })
        }
    }

    /// Re-verifies a v1 pairing with Discovery. One whose claw signed its retirement is never asked again.
    nonisolated func checkPairing(
        _ device: MacOpenClawIDDevice,
        peer: OpenClawIDNodeIdentity,
        store: any OpenClawIDNodeTrustStore,
        node: @Sendable () async throws -> OpenClawIDNodeIdentity?) async throws -> (serverKey: String, relayURL: URL)
    {
        if let retirement = await self.retirement(), retirement.enrollmentID == device.deviceEnrollmentID {
            throw OpenClawIDRetirementError.retired(retirement.kind)
        }
        var used: OpenClawIDDiscoverySession?
        do {
            let target = try await OpenClawIDDeviceRoute.refresh(
                hostname: device.hostname,
                discoveryOrigin: device.discoveryOrigin,
                peer: peer,
                admission: device.admission,
                node: node(),
                session: {
                    used = try await self.renewedSession(for: device)
                    return used
                },
                store: store,
                http: self.http)
            await self.recordRouteCheck(nil, of: device)
            return (target.serverKey, target.relayURL)
        } catch let error as OpenClawIDRetirementError {
            await self.recordRouteCheck(error, of: device)
            throw error
        } catch let error as OpenClawIDNodeEnrollmentError where error == .notAdmitted || error == .ownerReset {
            await self.remove(device, origin: .elsewhere)
            throw error
        } catch OpenClawIDNodeEnrollmentError.discoveryRejected(401) {
            if let used { _ = await self.renewal?.refused(used) }
            throw OpenClawIDNodeEnrollmentError.discoveryRejected(401)
        }
    }

    /// Keeps what a route check learned about the saved pairing. Nothing here removes it.
    func recordRouteCheck(_ error: Error?, of device: MacOpenClawIDDevice) async {
        // A check of a pairing that was replaced meanwhile says nothing about the one saved now.
        guard self.load()?.deviceEnrollmentID == device.deviceEnrollmentID else { return }
        switch error {
        case let OpenClawIDRetirementError.retired(kind)?:
            await self.recordRetirement(kind, of: device)
        case OpenClawIDRetirementError.unverified?:
            self.reconnect.routeIssue = .unverified(claw: device.hostname)
        case OpenClawIDRetirementError.updateRequired?:
            self.reconnect.routeIssue = .updateRequired(claw: device.hostname)
        case nil:
            self.reconnect.routeIssue = nil
        default: break
        }
    }

    /// D for this device's own membership writes; it never crosses the node bridge.
    func deviceKey(_ device: MacOpenClawIDDevice) async throws -> OpenClawIDNodeIdentity {
        guard device.approvedWith != .recoveryV2 else { throw OpenClawIDNodeEnrollmentError.unsupportedVersion }
        return try await OpenClawIDNodeIdentity.loadOrCreate(store: OpenClawIDNodeIdentityKeychainStore(
            enrollmentID: device.deviceEnrollmentID, purpose: .device))
    }

    /// Deletes only the retired enrollment's keys, not a newly joined device's preferences.
    private func forgetKeys(_ device: MacOpenClawIDDevice) async {
        await Self.forgetKeys(device: device.deviceEnrollmentID, node: device.nodeEnrollmentID)
    }

    /// Deletes D and W (and W_node) of one enrollment from the Keychain.
    static func forgetKeys(device: UUID, node: UUID? = nil) async {
        OpenClawIDV2Credential.forget(enrollmentID: device)
        var stores = [
            OpenClawIDNodeIdentityKeychainStore(enrollmentID: device, purpose: .device),
            OpenClawIDNodeIdentityKeychainStore(enrollmentID: device, purpose: .devicePeer),
        ]
        if let node {
            OpenClawIDV2Credential.forget(enrollmentID: node)
            stores.append(OpenClawIDNodeIdentityKeychainStore(enrollmentID: node, purpose: .node))
        }
        for store in stores {
            try? await store.delete()
        }
    }

    // MARK: Discovery session (Keychain, device-only; it authenticates the person to Discovery only)

    func session() -> OpenClawIDDiscoverySession? {
        guard let session = self.sessionStorage.load(), session.expiresAt > Int64(Date().timeIntervalSince1970)
        else { return nil }
        return session
    }

    func session(for device: MacOpenClawIDDevice) -> OpenClawIDDiscoverySession? {
        self.session().flatMap { Self.readable($0, by: device) }
    }

    /// Like `session(for:)`, renewing the saved session first when it is missing or about to end.
    /// Throws `renewalUnavailable` while a saved refresh token can still renew it later.
    func renewedSession(for device: MacOpenClawIDDevice) async throws -> OpenClawIDDiscoverySession? {
        guard let renewal = self.renewal else { return self.session(for: device) }
        let now = Int64(Date().timeIntervalSince1970)
        if let session = await renewal.session().flatMap({ Self.readable($0, by: device) }),
           session.expiresAt > now + OpenClawIDDeviceRoute.minimumSessionLifetime
        {
            return session
        }
        guard self.signInEnded(for: device) else { throw OpenClawIDDeviceRouteError.renewalUnavailable }
        return nil
    }

    /// Whether only a new sign-in lets `device` re-read its claw. A v1 owner device with a node key
    /// reads the claw without a session; a v2 device always reads it with a session.
    func needsSignIn(_ device: MacOpenClawIDDevice) -> Bool {
        (device.approvedWith == .recoveryV2 || device.nodeEnrollmentID == nil) && self.signInEnded(for: device)
    }

    private func signInEnded(for device: MacOpenClawIDDevice) -> Bool {
        Self.signInEnded(saved: self.sessionStorage.load(), device: device, now: Int64(Date().timeIntervalSince1970))
    }

    /// Renewal deletes the saved session once the issuer refuses its refresh token and keeps it
    /// through an outage, so a saved refresh token means the sign-in has not ended.
    nonisolated static func signInEnded(
        saved: OpenClawIDDiscoverySession?,
        device: MacOpenClawIDDevice,
        now: Int64) -> Bool
    {
        guard let saved = saved.flatMap({ Self.readable($0, by: device) }) else { return true }
        return saved.refreshToken == nil && saved.expiresAt <= now + OpenClawIDDeviceRoute.minimumSessionLifetime
    }

    /// Signs the person in again for this device's claw and reconnects. A sign-in already running
    /// is joined rather than started twice.
    func signInAgain() async throws {
        try await self.signInAgain(authenticate: { freshLogin in
            guard let configuration = MacOpenClawIDConfiguration.current() else {
                throw OpenClawIDDeviceRouteError.signInRequired
            }
            let tokens = try await MacOpenClawIDSignIn(configuration: configuration).signIn(freshLogin: freshLogin)
            return try await OpenClawIDDiscoveryAccount(origin: configuration.discoveryOrigin)
                .createSession(idToken: tokens.idToken, refreshToken: tokens.refreshToken)
        }, reconnect: {
            MacOpenClawIDOperatorRoute.shared.stop()
            await GatewayEndpointStore.shared.refresh()
        })
    }

    func signInAgain(
        authenticate: @escaping @MainActor (Bool) async throws -> OpenClawIDDiscoverySession,
        reconnect: @escaping @MainActor () async -> Void) async throws
    {
        if let signingIn = self.signingIn { return try await signingIn.value }
        let task = Task { @MainActor in
            defer { self.signingIn = nil }
            let session = try await authenticate(self.rejectedAccount)
            if let device = self.load(), Self.readable(session, by: device) == nil {
                self.rejectedAccount = true
                throw MacOpenClawIDSignInAgainError.differentAccount(claw: device.hostname)
            }
            self.rejectedAccount = false
            self.saveSession(session)
            await reconnect()
        }
        self.signingIn = task
        try await task.value
    }

    func renewalDeferred(afterRefusalOf session: OpenClawIDDiscoverySession) async -> Bool {
        guard let renewal = self.renewal, await renewal.refused(session) == nil,
              let saved = self.sessionStorage.load() else { return false }
        return saved.token == session.token && saved.refreshToken != nil
    }

    private nonisolated static func readable(
        _ session: OpenClawIDDiscoverySession,
        by device: MacOpenClawIDDevice) -> OpenClawIDDiscoverySession?
    {
        if let account = device.memberAccountID ?? device.ownerAccountID,
           !account.utf8.elementsEqual(session.accountID.utf8) { return nil }
        return session
    }

    /// Saves a newly signed-in session with its refresh token, replacing any earlier one. A
    /// replaced refresh token is revoked at the issuer in the background.
    func saveSession(_ session: OpenClawIDDiscoverySession?) {
        guard let renewal = self.renewal else { return self.sessionStorage.save(session) }
        renewal.replace(with: session)
    }

    /// Revokes the refresh token at the issuer, then deletes it and the session.
    func signOut() async {
        guard let renewal = self.renewal else { return self.saveSession(nil) }
        await renewal.signOut()
    }
}

@MainActor
final class MacOpenClawIDV2Route {
    private let store: MacOpenClawIDDeviceStore
    /// Follows the enrollment through signed route updates, which give it a new ID.
    private(set) var device: MacOpenClawIDDevice
    private let route: OpenClawIDV2DialRoute
    private let retire: @MainActor (MacOpenClawIDDevice) async -> Void

    init(
        store: MacOpenClawIDDeviceStore,
        device: MacOpenClawIDDevice,
        channel: OpenClawIDV2Channel,
        retire: (@MainActor (MacOpenClawIDDevice) async -> Void)? = nil)
    {
        self.store = store
        self.device = device
        self.route = OpenClawIDV2DialRoute(channel)
        self.retire = retire ?? { [store] in await store.remove($0, origin: .elsewhere) }
    }

    func requireSelected() throws {
        guard self.store.load()?.sameOperator(as: self.device) == true else { throw CancellationError() }
    }

    func resolve() async throws -> OpenClawIDV2Channel {
        try await self.resolve { try await self.persist($0) }
    }

    func resolve(persist: @Sendable (OpenClawIDV2Claw) async throws -> Void) async throws -> OpenClawIDV2Channel {
        try self.requireSelected()
        let session: OpenClawIDDiscoverySession?
        do {
            session = try await self.store.renewedSession(for: self.device)
        } catch OpenClawIDDeviceRouteError.renewalUnavailable {
            session = nil
        }
        try self.requireSelected()
        let discovery = OpenClawIDDiscoveryAccount(origin: self.device.discoveryOrigin, http: self.store.http)
        let channel: OpenClawIDV2Channel
        do {
            channel = try await self.route.resolve(session: session, discovery: discovery, persist: persist)
        } catch OpenClawIDNodeEnrollmentError.discoveryRejected(401) {
            guard let session, await self.store.renewalDeferred(afterRefusalOf: session) else {
                throw OpenClawIDNodeEnrollmentError.discoveryRejected(401)
            }
            try Task.checkCancellation()
            channel = try await self.route.resolve(session: nil, discovery: discovery, persist: persist)
        } catch let error as OpenClawIDNodeEnrollmentError where error == .notAdmitted || error == .ownerReset {
            // A claw that moved to a protocol this app can't read also leaves this account's v2 list.
            // Removing the pairing needs that answer; a failed lookup keeps it for the next check.
            if case .unsupported? = try await discovery.hostnameProtocol(self.device.hostname) {
                throw OpenClawIDRetirementError.updateRequired
            }
            try self.requireSelected()
            await self.retire(self.device)
            throw error
        }
        try self.requireSelected()
        return channel
    }

    private func persist(_ claw: OpenClawIDV2Claw) async throws {
        let previous = self.device
        let id = try await OpenClawIDV2Credential.updateRoute(
            .discovered(claw),
            enrollmentID: previous.deviceEnrollmentID,
            hostname: previous.hostname,
            clawID: previous.clawID,
            discoveryOrigin: previous.discoveryOrigin,
            databaseURL: self.store.databaseURL)
        guard id != previous.deviceEnrollmentID else { return }
        guard let current = self.store.load(), current.sameOperator(as: previous), !Task.isCancelled else {
            OpenClawIDV2Credential.forget(enrollmentID: id)
            throw CancellationError()
        }
        self.device = current
        self.device.deviceEnrollmentID = id
        self.device.memberRole = claw.memberRole
        self.store.save(self.device)
        self.store.movePendingTools(from: previous.deviceEnrollmentID, to: id)
        MacOpenClawIDOperatorRoute.shared.didRefreshRoute(from: previous.deviceEnrollmentID, to: id)
        OpenClawIDV2Credential.forget(enrollmentID: previous.deviceEnrollmentID)
    }
}

extension Optional {
    fileprivate func asyncMap<T>(_ transform: (Wrapped) async throws -> T) async rethrows -> T? {
        guard let self else { return nil }
        return try await transform(self)
    }
}
