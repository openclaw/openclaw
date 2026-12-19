import Foundation
import OpenClawKit

/// This Mac as an OpenClaw ID device of one claw. Preferences select it; D, W and W_node live in
/// their own Keychain items and the pin and restart inputs in the native trust store.
struct MacOpenClawIDDevice: Equatable {
    enum Approval: String { case device, recoveryKit, invite }

    let hostname: String
    let clawID: String
    let discoveryOrigin: URL
    /// Selects D, W and the device's trust row.
    let deviceEnrollmentID: UUID
    /// Selects W_node and its trust row while this Mac runs tools for the claw.
    var nodeEnrollmentID: UUID?
    let approvedWith: Approval
    /// The invite's role when this Mac joined as a member; nil for an owner device. Members have
    /// no node and none of the owner's device actions.
    var memberRole: String?
    /// The OpenClaw ID account a member device joined for. Only its Discovery session can tell that
    /// the claw no longer lists this member; another account's session is asked to sign in again.
    var memberAccountID: String?

    var admission: OpenClawIDAdmission {
        self.memberRole == nil ? .owner : .member
    }
}

enum MacOpenClawIDSignInAgainError: Error, Equatable {
    /// The person signed in with another account than the member device joined with.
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

    init(defaults: UserDefaults, databaseURL: URL) {
        self.defaults = defaults
        self.databaseURL = databaseURL
    }

    func load() -> MacOpenClawIDDevice? {
        guard let fields = self.defaults.dictionary(forKey: self.key) as? [String: String],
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
            memberAccountID: fields["memberAccountID"])
    }

    func save(_ device: MacOpenClawIDDevice?) {
        guard let device else {
            self.defaults.removeObject(forKey: self.key)
            return
        }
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
        self.defaults.set(fields, forKey: self.key)
        self.clearRemoval()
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
            requestedAt: Date(timeIntervalSince1970: requested))
    }

    func savePendingJoin(_ join: MacOpenClawIDPendingJoin?) {
        guard let join else {
            self.defaults.removeObject(forKey: self.pendingKey)
            return
        }
        self.defaults.set([
            "hostname": join.hostname, "clawID": join.clawID, "rootFingerprint": join.rootFingerprint,
            "discoveryOrigin": join.discoveryOrigin.absoluteString,
            "deviceEnrollmentID": join.deviceEnrollmentID.uuidString, "accountID": join.accountID,
            "requestedAt": join.requestedAt.timeIntervalSince1970,
        ], forKey: self.pendingKey)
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
        clearPrimary: () -> Void = { try? AppStateStore.shared.setPrimaryGateway(.clear) }) async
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
        self.save(nil)
        clearPrimary()
        if let forgetKeys {
            await forgetKeys(device)
        } else {
            await self.signOut()
            await self.forgetKeys(device)
        }
    }

    /// The node coordinator's selection for this device's W_node, if it runs tools.
    func nodeTarget(_ device: MacOpenClawIDDevice) -> MacNodeOpenClawIDTarget? {
        device.nodeEnrollmentID.map {
            MacNodeOpenClawIDTarget(
                hostname: device.hostname,
                enrollmentID: $0,
                databaseURL: self.databaseURL,
                identityStore: OpenClawIDNodeIdentityKeychainStore(enrollmentID: $0, purpose: .node))
        }
    }

    /// What the operator route dials with: W, re-verified against the pin before every dial. The
    /// node key and Discovery session are read again for each verification, so turning tools on or
    /// off, or signing in again, takes effect without replacing the route.
    func operatorEnrollment() -> MacOpenClawIDOperatorEnrollment? {
        guard let device = self.load() else { return nil }
        let databaseURL = self.databaseURL
        return .init(id: device.deviceEnrollmentID, hostname: device.hostname) {
            let peer = try await OpenClawIDNodeIdentity.loadOrCreate(store: OpenClawIDNodeIdentityKeychainStore(
                enrollmentID: device.deviceEnrollmentID, purpose: .devicePeer))
            let store = OpenClawIDNodeNativeTrustStore(
                databaseURL: databaseURL, enrollmentID: device.deviceEnrollmentID, assertCurrent: {})
            return MacOpenClawIDOperatorCredential(
                identity: peer,
                verifiedTarget: {
                    let nodeID = await MainActor.run { self.load()?.nodeEnrollmentID }
                    let node = try await nodeID.asyncMap {
                        try await OpenClawIDNodeIdentity.loadOrCreate(
                            store: OpenClawIDNodeIdentityKeychainStore(enrollmentID: $0, purpose: .node))
                    }
                    var used: OpenClawIDDiscoverySession?
                    do {
                        let target = try await OpenClawIDDeviceRoute.refresh(
                            hostname: device.hostname,
                            discoveryOrigin: device.discoveryOrigin,
                            peer: peer,
                            admission: device.admission,
                            node: node,
                            session: {
                                used = try await self.renewedSession(for: device)
                                return used
                            },
                            store: store)
                        return (target.serverKey, target.relayURL)
                    } catch let error as OpenClawIDNodeEnrollmentError
                        where error == .notAdmitted || error == .ownerReset
                    {
                        await self.remove(device, origin: .elsewhere)
                        throw error
                    } catch OpenClawIDNodeEnrollmentError.discoveryRejected(401) {
                        if let used { await self.sessionRefused(used) }
                        throw OpenClawIDNodeEnrollmentError.discoveryRejected(401)
                    }
                },
                close: { await store.close() })
        }
    }

    /// D for this device's own membership writes; it never crosses the node bridge.
    func deviceKey(_ device: MacOpenClawIDDevice) async throws -> OpenClawIDNodeIdentity {
        try await OpenClawIDNodeIdentity.loadOrCreate(store: OpenClawIDNodeIdentityKeychainStore(
            enrollmentID: device.deviceEnrollmentID, purpose: .device))
    }

    /// Deletes only the retired enrollment's keys, not a newly joined device's preferences.
    private func forgetKeys(_ device: MacOpenClawIDDevice) async {
        await Self.forgetKeys(device: device.deviceEnrollmentID, node: device.nodeEnrollmentID)
    }

    /// Deletes D and W (and W_node) of one enrollment from the Keychain.
    static func forgetKeys(device: UUID, node: UUID? = nil) async {
        var stores = [
            OpenClawIDNodeIdentityKeychainStore(enrollmentID: device, purpose: .device),
            OpenClawIDNodeIdentityKeychainStore(enrollmentID: device, purpose: .devicePeer),
        ]
        if let node {
            stores.append(OpenClawIDNodeIdentityKeychainStore(enrollmentID: node, purpose: .node))
        }
        for store in stores {
            try? await store.delete()
        }
    }

    // MARK: Discovery session (Keychain, device-only; it authenticates the person to Discovery only)

    private var sessionStorage: OpenClawIDSessionKeychainStore {
        .init(service: AppProfile.current.keychainService(base: "ai.openclaw.openclaw-id-session"))
    }

    /// Renews the saved session with its refresh token. Nil in a build without native sign-in.
    private lazy var renewal: OpenClawIDSessionRenewal? = MacOpenClawIDConfiguration.current().map {
        OpenClawIDSessionRenewal(
            storage: self.sessionStorage,
            issuer: OpenClawIDIssuer(issuer: $0.issuer, clientID: $0.clientID),
            discovery: OpenClawIDDiscoveryAccount(origin: $0.discoveryOrigin))
    }

    func session() -> OpenClawIDDiscoverySession? {
        guard let session = self.sessionStorage.load(), session.expiresAt > Int64(Date().timeIntervalSince1970)
        else { return nil }
        return session
    }

    /// The saved Discovery session when it may re-read this device's claw: a member device's own
    /// account only.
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

    /// Whether only a new sign-in lets `device` re-read its claw. An owner device with a node key
    /// reads the claw without a session.
    func needsSignIn(_ device: MacOpenClawIDDevice) -> Bool {
        device.nodeEnrollmentID == nil && self.signInEnded(for: device)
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
        if let signingIn = self.signingIn { return try await signingIn.value }
        let task = Task { @MainActor in
            defer { self.signingIn = nil }
            guard let configuration = MacOpenClawIDConfiguration.current() else {
                throw OpenClawIDDeviceRouteError.signInRequired
            }
            // After another account was rejected, ask the issuer for a fresh login rather than its
            // browser session, which would return the same account.
            let tokens = try await MacOpenClawIDSignIn(configuration: configuration)
                .signIn(freshLogin: self.rejectedAccount)
            let session = try await OpenClawIDDiscoveryAccount(origin: configuration.discoveryOrigin)
                .createSession(idToken: tokens.idToken, refreshToken: tokens.refreshToken)
            if let device = self.load(), Self.readable(session, by: device) == nil {
                self.rejectedAccount = true
                throw MacOpenClawIDSignInAgainError.differentAccount(claw: device.hostname)
            }
            self.rejectedAccount = false
            self.saveSession(session)
            MacOpenClawIDOperatorRoute.shared.stop()
            await GatewayEndpointStore.shared.refresh()
        }
        self.signingIn = task
        try await task.value
    }

    /// Discovery refused `session`, for example after a sign-out at the issuer ended it: renew it
    /// now, or delete it when it cannot be renewed, so the next verification sees the outcome.
    func sessionRefused(_ session: OpenClawIDDiscoverySession) async {
        _ = await self.renewal?.refused(session)
    }

    private nonisolated static func readable(
        _ session: OpenClawIDDiscoverySession,
        by device: MacOpenClawIDDevice) -> OpenClawIDDiscoverySession?
    {
        if let account = device.memberAccountID, account != session.accountID { return nil }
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

extension Optional {
    fileprivate func asyncMap<T>(_ transform: (Wrapped) async throws -> T) async rethrows -> T? {
        guard let self else { return nil }
        return try await transform(self)
    }
}
