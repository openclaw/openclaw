import Foundation
import OpenClawKit

/// Single source of truth for "how we connect" to the current gateway.
///
/// The iOS app maintains two WebSocket sessions to the same gateway:
/// - a `role=node` session for device capabilities (`node.invoke.*`)
/// - a `role=operator` session for chat/talk/config (`chat.*`, `talk.*`, etc.)
///
/// Both sessions derive routing and authentication ownership from the route's
/// `stableID`. TLS certificate pins prove transport trust but are not gateway identity.
struct GatewayConnectConfig: Sendable {
    var url: URL
    let stableID: String
    private var savedTLS: GatewayTLSParams?
    var tls: GatewayTLSParams? {
        get {
            guard self.ingressAuthorization?.basicLogin != nil else { return self.savedTLS }
            return (self.savedTLS ?? GatewayTLSParams(
                required: true, expectedFingerprint: nil, allowTOFU: false, storeKey: self.effectiveStableID))
                .requiringSystemTrust()
        }
        set { self.savedTLS = newValue }
    }

    let token: String?
    let bootstrapToken: String?
    let password: String?
    var nodeOptions: GatewayConnectOptions
    var ingressAuthorization: GatewayIngressAuthorization?
    /// Control UI mount advertised by the connected operator session's hello-ok.
    /// Learned after connect, so it stays out of the connection and WebView identity inputs.
    var controlUiBasePath: String?
    /// Control UI address for shared links, from the same hello-ok.
    var controlUiLinkURL: URL?
    /// Saved per-Gateway choice. The operator session and the Dashboard omit the shared
    /// token and password, so the Gateway admits the verified Tailscale person instead.
    var personalTailscaleAuthentication = false

    init(
        url: URL,
        stableID: String,
        tls: GatewayTLSParams? = nil,
        token: String? = nil,
        bootstrapToken: String? = nil,
        password: String? = nil,
        nodeOptions: GatewayConnectOptions,
        ingressAuthorization: GatewayIngressAuthorization? = nil,
        controlUiBasePath: String? = nil,
        personalTailscaleAuthentication: Bool = false)
    {
        self.url = url
        self.stableID = stableID
        self.savedTLS = tls
        self.token = token
        self.bootstrapToken = bootstrapToken
        self.password = password
        self.nodeOptions = nodeOptions
        self.ingressAuthorization = ingressAuthorization
        self.controlUiBasePath = controlUiBasePath
        self.personalTailscaleAuthentication = personalTailscaleAuthentication
    }

    /// Credentials for the operator session and the Dashboard. The node session keeps the shared ones.
    var operatorCredentials: GatewayNodeSessionCredentials {
        GatewayNodeSessionCredentials(
            token: self.personalTailscaleAuthentication ? nil : self.token,
            bootstrapToken: self.bootstrapToken,
            password: self.personalTailscaleAuthentication ? nil : self.password)
    }

    /// Stable, non-empty route identifier used for UI/event ownership.
    /// If the caller doesn't provide a stableID, fall back to URL identity.
    var effectiveStableID: String {
        GatewayStableIdentifier.exact(self.stableID) ?? self.url.absoluteString
    }

    struct ControlUIInputs: Hashable, Sendable {
        let ingressRevision: UInt64?
        let ingressRegistrationID: UUID?
        let url: URL
        let stableID: ExactOpaqueIdentifierKey
        let tlsRequired: Bool?
        let tlsExpectedFingerprint: String?
        let tlsAllowTOFU: Bool?
        let tlsStoreKey: String?
        let tlsRequiresSystemTrust: Bool?
        let token: String?
        let password: String?
        let clientId: String
        let includeDeviceIdentity: Bool
        let allowStoredDeviceAuth: Bool
        let deviceIdentityProfile: String
        let deviceAuthGatewayID: ExactOpaqueIdentifierKey
    }

    /// Control UI authentication does not consume node registration metadata.
    /// Keep bridge authority and WebView replacement on these same inputs.
    var controlUIInputs: ControlUIInputs {
        ControlUIInputs(
            ingressRevision: self.ingressAuthorization?.revision,
            ingressRegistrationID: self.ingressAuthorization?.registrationID,
            url: self.url,
            stableID: ExactOpaqueIdentifierKey(self.effectiveStableID),
            tlsRequired: self.tls?.required,
            tlsExpectedFingerprint: self.tls?.expectedFingerprint,
            tlsAllowTOFU: self.tls?.allowTOFU,
            tlsStoreKey: self.tls?.storeKey,
            tlsRequiresSystemTrust: self.tls?.requiresSystemTrust,
            token: self.operatorCredentials.token,
            password: self.operatorCredentials.password,
            clientId: self.nodeOptions.clientId,
            includeDeviceIdentity: self.nodeOptions.includeDeviceIdentity,
            allowStoredDeviceAuth: self.nodeOptions.allowStoredDeviceAuth,
            deviceIdentityProfile: self.nodeOptions.deviceIdentityProfile.rawValue,
            deviceAuthGatewayID: ExactOpaqueIdentifierKey(
                self.nodeOptions.deviceAuthGatewayID ?? self.effectiveStableID))
    }

    func hasSameControlUIInputs(as other: GatewayConnectConfig) -> Bool {
        self.controlUIInputs == other.controlUIInputs
    }

    func hasSameConnectionInputs(as other: GatewayConnectConfig) -> Bool {
        self.url == other.url &&
            ExactOpaqueIdentifierKey(self.effectiveStableID) == ExactOpaqueIdentifierKey(other.effectiveStableID) &&
            self.tls == other.tls &&
            self.token == other.token &&
            self.bootstrapToken == other.bootstrapToken &&
            self.password == other.password &&
            self.personalTailscaleAuthentication == other.personalTailscaleAuthentication &&
            self.ingressAuthorization?.origin == other.ingressAuthorization?.origin &&
            self.ingressAuthorization?.revision == other.ingressAuthorization?.revision &&
            self.ingressAuthorization?.registrationID == other.ingressAuthorization?.registrationID &&
            Self.sameOptions(self.nodeOptions, other.nodeOptions)
    }

    func webSocketSessionBox() -> WebSocketSessionBox? {
        let params = self.tls ?? (self.ingressAuthorization == nil ? nil : GatewayTLSParams(
            required: true, expectedFingerprint: nil, allowTOFU: false, storeKey: nil))
        return params.map {
            WebSocketSessionBox(session: GatewayTLSPinningSession(
                params: $0,
                allowsRedirects: self.ingressAuthorization == nil,
                allowsStoredCredentials: self.ingressAuthorization == nil))
        }
    }

    private static func sameOptions(_ lhs: GatewayConnectOptions, _ rhs: GatewayConnectOptions) -> Bool {
        lhs.role == rhs.role &&
            lhs.scopesAreExplicit == rhs.scopesAreExplicit &&
            lhs.clientId == rhs.clientId &&
            lhs.clientMode == rhs.clientMode &&
            lhs.clientDisplayName == rhs.clientDisplayName &&
            lhs.deviceIdentityProfile == rhs.deviceIdentityProfile &&
            lhs.includeDeviceIdentity == rhs.includeDeviceIdentity &&
            lhs.allowStoredDeviceAuth == rhs.allowStoredDeviceAuth &&
            lhs.deviceAuthGatewayID.map(ExactOpaqueIdentifierKey.init) ==
            rhs.deviceAuthGatewayID.map(ExactOpaqueIdentifierKey.init) &&
            self.normalizedValues(lhs.scopes) == self.normalizedValues(rhs.scopes) &&
            self.normalizedValues(lhs.caps) == self.normalizedValues(rhs.caps) &&
            self.normalizedValues(lhs.commands) == self.normalizedValues(rhs.commands) &&
            lhs.permissions == rhs.permissions
    }

    private static func normalizedValues(_ values: [String]) -> [String] {
        values.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .sorted()
    }
}
