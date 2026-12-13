import Foundation

/// The host resolves the agent's Home conversation; a suggestion is never a raw routing instruction.
public struct ShareAgentContact: Codable, Sendable, Equatable {
    public let sessionKey: String
    public let name: String
    public let avatar: Data?

    public init(sessionKey: String, name: String, avatar: Data?) {
        self.sessionKey = sessionKey
        self.name = name
        self.avatar = avatar
    }
}

/// A recent conversation the share sheet can offer next to the agent's main chat.
public struct ShareRecentSession: Codable, Sendable, Equatable {
    public let sessionKey: String
    public let title: String
    public let updatedAtMs: Double?

    public init(sessionKey: String, title: String, updatedAtMs: Double?) {
        self.sessionKey = sessionKey
        self.title = title
        self.updatedAtMs = updatedAtMs
    }
}

/// What the app last saw of the selected agent and its sessions. The extension cannot
/// list sessions from the Gateway, so it offers only this.
public struct ShareRecentDestinations: Codable, Sendable, Equatable {
    public let gatewayStableID: String?
    /// The route's main chat key as the relay stores it; a bare "main" means this agent's main chat.
    public let homeSessionKey: String?
    public let agentID: String?
    public let agentName: String?
    public let agentAvatar: Data?
    /// The emoji or initials the app draws when the agent has no avatar image; nil until the
    /// app knows the image is missing, so the sheet never shows initials for an agent with a portrait.
    public let agentBadge: String?
    public let sessions: [ShareRecentSession]

    public init(
        gatewayStableID: String?,
        homeSessionKey: String?,
        agentID: String?,
        agentName: String?,
        agentAvatar: Data?,
        agentBadge: String? = nil,
        sessions: [ShareRecentSession])
    {
        self.gatewayStableID = gatewayStableID
        self.homeSessionKey = homeSessionKey
        self.agentID = agentID
        self.agentName = agentName
        self.agentAvatar = agentAvatar
        self.agentBadge = agentBadge
        self.sessions = sessions
    }
}

public struct ShareGatewayRelayConfig: Codable, Sendable, Equatable {
    public let gatewayURLString: String
    public let gatewayStableID: String?
    public let token: String?
    public let password: String?
    public let sessionKey: String
    public let contact: ShareAgentContact?
    public let deliveryChannel: String?
    public let deliveryTo: String?
    public let requiresForegroundSignIn: Bool?
    public let tlsFingerprintSHA256: String?
    public let customHeaders: [String: String]?
    public let basicProxyLogin: GatewayBasicProxyLogin?

    public init(
        gatewayURLString: String,
        gatewayStableID: String? = nil,
        token: String?,
        password: String?,
        sessionKey: String,
        contact: ShareAgentContact? = nil,
        deliveryChannel: String? = nil,
        deliveryTo: String? = nil,
        requiresForegroundSignIn: Bool? = nil,
        tlsFingerprintSHA256: String? = nil,
        customHeaders: [String: String]? = nil,
        basicProxyLogin: GatewayBasicProxyLogin? = nil)
    {
        self.gatewayURLString = gatewayURLString
        self.gatewayStableID = gatewayStableID
        self.token = token
        self.password = password
        self.sessionKey = sessionKey
        self.contact = contact
        self.deliveryChannel = deliveryChannel
        self.deliveryTo = deliveryTo
        self.requiresForegroundSignIn = requiresForegroundSignIn
        self.tlsFingerprintSHA256 = tlsFingerprintSHA256
        self.customHeaders = customHeaders
        self.basicProxyLogin = basicProxyLogin
    }
}

public enum ShareGatewayRelaySettings {
    public static func webSocketSessionBox(
        tlsFingerprintSHA256: String?, requiresSystemTrust: Bool = false) -> WebSocketSessionBox
    {
        WebSocketSessionBox(session: GatewayTLSPinningSession(
            params: GatewayTLSParams(
                required: true,
                expectedFingerprint: tlsFingerprintSHA256,
                allowTOFU: false,
                storeKey: nil,
                requiresSystemTrust: requiresSystemTrust),
            allowsRedirects: false,
            allowsStoredCredentials: false))
    }

    private static let relayConfigKey = "share.gatewayRelay.config.v1"
    // On iOS an App Group is also a Keychain access group. Reuse the existing
    // group so the host and extension share only this credential bundle.
    private static let relayCredentialService = "ai.openclawfoundation.app.share-gateway-relay"
    private static let relayCredentialAccount = "credentials.v1"
    private static let lastEventKey = "share.gatewayRelay.event.v1"
    private static let legacyRecentDestinationsKey = "share.gatewayRelay.recentDestinations.v1"
    private static let legacyRecentDestinationsCleanup: Void = removeLegacyRecentDestinations()

    private static var defaults: UserDefaults {
        UserDefaults(suiteName: OpenClawAppGroup.identifier) ?? .standard
    }

    private static var isAppExtension: Bool {
        Bundle.main.object(forInfoDictionaryKey: "NSExtension") != nil
    }

    private static func loadMetadata() -> ShareGatewayRelayConfig? {
        guard let data = self.defaults.data(forKey: self.relayConfigKey) else { return nil }
        return try? JSONDecoder().decode(ShareGatewayRelayConfig.self, from: data)
    }

    public static func loadConfig() -> ShareGatewayRelayConfig? {
        guard let config = self.loadMetadata() else { return nil }
        if config.token != nil || config.password != nil || config.customHeaders != nil || config
            .basicProxyLogin != nil
        {
            return self.resolveLegacyConfig(
                config,
                isAppExtension: self.isAppExtension,
                migrate: { config in
                    self.commitConfig(
                        config,
                        saveCredentials: self.saveCredentials,
                        saveMetadata: self.saveMetadata)
                },
                discard: {
                    self.defaults.removeObject(forKey: self.relayConfigKey)
                    self.saveLastEvent("Share unavailable after upgrade: open OpenClaw to reconnect securely.")
                })
        }
        // Keep relay identity in the Keychain bundle with its secrets. A partial
        // route update must never bind one gateway's credentials to another.
        let credentials = self.loadCredentials().flatMap { self.credentials($0, match: config) ? $0 : nil }
        return ShareGatewayRelayConfig(
            gatewayURLString: config.gatewayURLString,
            gatewayStableID: config.gatewayStableID,
            token: credentials?.token,
            password: credentials?.password,
            sessionKey: config.sessionKey,
            contact: config.contact,
            deliveryChannel: config.deliveryChannel,
            deliveryTo: config.deliveryTo,
            requiresForegroundSignIn: config.requiresForegroundSignIn,
            tlsFingerprintSHA256: credentials?.tlsFingerprintSHA256,
            customHeaders: credentials?.customHeaders,
            basicProxyLogin: credentials?.basicProxyLogin)
    }

    /// Re-read the host-owned bundle at every upgrade. A switched, forgotten, or
    /// reconfigured route cannot reuse a captured proxy credential or pin.
    public static func currentCustomHeaders(for expected: ShareGatewayRelayConfig) throws -> [String: String] {
        guard let current = self.loadConfig(),
              current.requiresForegroundSignIn != true,
              self.credentials(current, match: expected),
              current.tlsFingerprintSHA256 == expected.tlsFingerprintSHA256,
              current.token == expected.token,
              current.password == expected.password,
              current.basicProxyLogin == expected.basicProxyLogin
        else { throw CancellationError() }
        let headers = current.customHeaders ?? [:]
        guard let login = current.basicProxyLogin else { return headers }
        guard let url = URL(string: current.gatewayURLString) else { throw CancellationError() }
        return try login.headers(for: url, customHeaders: headers)
    }

    /// An endpoint is not a gateway identity. If the extension launches before the
    /// host can prove a stable ID, discard unscoped device auth and use explicit auth only.
    public static func loadConfigDiscardingUnscopedDeviceAuth() -> ShareGatewayRelayConfig? {
        guard let config = self.loadConfig() else { return nil }
        if config.gatewayStableID?.isEmpty == false {
            return config
        }
        guard let identity = DeviceIdentityStore.loadOrCreatePersisted(profile: .shareExtension) else {
            return config
        }
        DeviceAuthStore.discardUnscopedTokens(
            deviceId: identity.deviceId,
            profile: .shareExtension)
        return config
    }

    @discardableResult
    public static func saveConfig(_ config: ShareGatewayRelayConfig) -> Bool {
        let saved = self.commitConfig(
            config,
            saveCredentials: self.saveCredentials,
            saveMetadata: self.saveMetadata)
        guard saved else {
            self.defaults.removeObject(forKey: self.relayConfigKey)
            self.saveLastEvent("Share unavailable: reconnect OpenClaw to save gateway access securely.")
            return false
        }
        return true
    }

    /// Pass nil to forget the list, for example when the route no longer has an agent.
    public static func saveRecentDestinations(
        _ destinations: ShareRecentDestinations?,
        store: ShareDestinationStore? = ShareDestinationStore.shared)
    {
        if destinations == nil {
            self.removeLegacyRecentDestinations()
        } else {
            _ = self.legacyRecentDestinationsCleanup
        }
        store?.save(destinations)
    }

    /// Only a list saved for the same Gateway is offered; another Gateway's sessions are not reachable.
    public static func loadRecentDestinations(
        gatewayStableID: String?,
        store: ShareDestinationStore? = ShareDestinationStore.shared) async -> ShareRecentDestinations?
    {
        await store?.load(gatewayStableID: gatewayStableID)
    }

    public static func isCurrentDestinationRoute(_ config: ShareGatewayRelayConfig) -> Bool {
        guard let current = self.loadMetadata() else { return false }
        return current.gatewayStableID == config.gatewayStableID &&
            current.gatewayURLString == config.gatewayURLString && current.sessionKey == config.sessionKey
    }

    /// Earlier builds kept this list as JSON in the App Group defaults; the SQLite cache replaces it.
    private static func removeLegacyRecentDestinations() {
        self.defaults.removeObject(forKey: self.legacyRecentDestinationsKey)
    }

    public static func clearConfig() {
        self.defaults.removeObject(forKey: self.relayConfigKey)
        self.removeLegacyRecentDestinations()
        ShareDestinationStore.shared?.clear()
        _ = self.deleteCredentials()
    }

    public static func saveLastEvent(_ message: String) {
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let payload = "[\(timestamp)] \(message)"
        self.defaults.set(payload, forKey: self.lastEventKey)
    }

    public static func loadLastEvent() -> String? {
        self.defaults.string(forKey: self.lastEventKey)?.trimmedNonEmpty
    }

    private static func saveMetadata(_ config: ShareGatewayRelayConfig) {
        let metadata = ShareGatewayRelayConfig(
            gatewayURLString: config.gatewayURLString,
            gatewayStableID: config.gatewayStableID,
            token: nil,
            password: nil,
            sessionKey: config.sessionKey,
            contact: config.contact,
            deliveryChannel: config.deliveryChannel,
            deliveryTo: config.deliveryTo,
            requiresForegroundSignIn: config.requiresForegroundSignIn)
        guard let data = try? JSONEncoder().encode(metadata) else { return }
        self.defaults.set(data, forKey: self.relayConfigKey)
    }

    static func commitConfig(
        _ config: ShareGatewayRelayConfig,
        saveCredentials: (ShareGatewayRelayConfig) -> Bool,
        saveMetadata: (ShareGatewayRelayConfig) -> Void) -> Bool
    {
        guard saveCredentials(config) else { return false }
        saveMetadata(config)
        return true
    }

    static func resolveLegacyConfig(
        _ config: ShareGatewayRelayConfig,
        isAppExtension: Bool,
        migrate: (ShareGatewayRelayConfig) -> Bool,
        discard: () -> Void) -> ShareGatewayRelayConfig?
    {
        // Only the host may create shared credentials. An extension-first upgrade
        // or failed Keychain write must scrub and reject the legacy auth record.
        guard !isAppExtension, migrate(config) else {
            discard()
            return nil
        }
        return config
    }

    private static func loadCredentials() -> ShareGatewayRelayConfig? {
        guard let json = GenericPasswordKeychainStore.loadString(
            service: self.relayCredentialService,
            account: self.relayCredentialAccount,
            accessGroup: OpenClawAppGroup.identifier),
            let credentials = try? JSONDecoder().decode(ShareGatewayRelayConfig.self, from: Data(json.utf8))
        else { return nil }
        return credentials
    }

    private static func saveCredentials(_ config: ShareGatewayRelayConfig) -> Bool {
        guard config.token != nil || config.password != nil ||
            config.tlsFingerprintSHA256 != nil || config.customHeaders?.isEmpty == false || config
            .basicProxyLogin != nil
        else {
            return self.deleteCredentials()
        }
        guard let data = try? JSONEncoder().encode(config) else { return false }
        return GenericPasswordKeychainStore.saveString(
            String(bytes: data, encoding: .utf8)!,
            service: self.relayCredentialService,
            account: self.relayCredentialAccount,
            accessGroup: OpenClawAppGroup.identifier)
    }

    private static func deleteCredentials() -> Bool {
        GenericPasswordKeychainStore.delete(
            service: self.relayCredentialService,
            account: self.relayCredentialAccount,
            accessGroup: OpenClawAppGroup.identifier)
    }

    private static func credentials(
        _ credentials: ShareGatewayRelayConfig,
        match metadata: ShareGatewayRelayConfig) -> Bool
    {
        if let stableID = metadata.gatewayStableID, !stableID.isEmpty {
            return credentials.gatewayStableID.map { Array($0.utf8) } == Array(stableID.utf8) &&
                credentials.gatewayURLString == metadata.gatewayURLString
        }
        return credentials.gatewayStableID?.isEmpty != false &&
            credentials.gatewayURLString == metadata.gatewayURLString
    }
}
