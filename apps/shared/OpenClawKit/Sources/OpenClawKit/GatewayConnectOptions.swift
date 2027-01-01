import OpenClawProtocol

public enum OpenClawGatewayClientCapability {
    public static let agentKind = "agent-kind"
    public static let agentListCompact = "agent-list-compact"
    public static let approvals = "approvals"
    public static let chatHistoryUnclippedRun = "chat-history-unclipped-run"
    public static let chatVideoUpload = "chat-video-upload"
    public static let inlineWidgets = "inline-widgets"
    public static let modelSelectionPolicy = "model-selection-policy"
    public static let sessionEventFieldRefs = "session-event-field-refs"
    public static let sessionEditorAttachmentWarnings = "session-editor-attachment-warnings"
    public static let personalSessionPins = "personal-session-pins"
    public static let ultrafast = "ultrafast"
    public static let usageRefreshing = "usage-refreshing"
}

public struct GatewayConnectOptions: Sendable, Equatable {
    public var role: String
    public var scopes: [String]
    public var scopesAreExplicit: Bool
    public var caps: [String]
    public var commands: [String]
    public var computerUse: AnyCodable?
    public var pathEnv: String?
    public var permissions: [String: Bool]
    public var clientId: String
    public var clientMode: String
    public var clientDisplayName: String?
    public var deviceIdentityProfile: GatewayDeviceIdentityProfile
    public var includeDeviceIdentity: Bool
    public var allowStoredDeviceAuth: Bool
    public var deviceAuthGatewayID: String?

    public init(
        role: String,
        scopes: [String],
        scopesAreExplicit: Bool = false,
        caps: [String],
        commands: [String],
        computerUse: AnyCodable? = nil,
        pathEnv: String? = nil,
        permissions: [String: Bool],
        clientId: String,
        clientMode: String,
        clientDisplayName: String?,
        deviceIdentityProfile: GatewayDeviceIdentityProfile = .primary,
        includeDeviceIdentity: Bool = true,
        allowStoredDeviceAuth: Bool = true,
        deviceAuthGatewayID: String? = nil)
    {
        self.role = role
        self.scopes = scopes
        self.scopesAreExplicit = scopesAreExplicit
        self.caps = caps
        self.commands = commands
        self.computerUse = computerUse
        self.pathEnv = pathEnv
        self.permissions = permissions
        self.clientId = clientId
        self.clientMode = clientMode
        self.clientDisplayName = clientDisplayName
        self.deviceIdentityProfile = deviceIdentityProfile
        self.includeDeviceIdentity = includeDeviceIdentity
        self.allowStoredDeviceAuth = allowStoredDeviceAuth
        self.deviceAuthGatewayID = deviceAuthGatewayID
    }
}

public struct GatewayNodeSessionCredentials: Sendable, Equatable {
    public let token: String?
    public let bootstrapToken: String?
    public let password: String?

    public init(
        token: String? = nil,
        bootstrapToken: String? = nil,
        password: String? = nil)
    {
        self.token = token
        self.bootstrapToken = bootstrapToken
        self.password = password
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.token.map { Array($0.utf8) } == rhs.token.map { Array($0.utf8) } &&
            lhs.bootstrapToken.map { Array($0.utf8) } == rhs.bootstrapToken.map { Array($0.utf8) } &&
            lhs.password.map { Array($0.utf8) } == rhs.password.map { Array($0.utf8) }
    }
}

public enum GatewayAuthSource: String, Sendable {
    case deviceToken = "device-token"
    case sharedToken = "shared-token"
    case bootstrapToken = "bootstrap-token"
    case password
    case none
}

public struct GatewayAuthBinding: Equatable, Sendable {
    public let source: GatewayAuthSource
    public let credentialFingerprint: String?
    public let deviceId: String?
}

extension GatewayConnectOptions {
    var allowsDeviceAuthPersistence: Bool {
        self.allowStoredDeviceAuth || self.deviceAuthGatewayID != nil
    }

    func applyOptionalConnectParams(
        to params: inout [String: OpenClawProtocol.AnyCodable],
        challenge: GatewayConnectChallenge)
    {
        if !self.commands.isEmpty {
            params["commands"] = OpenClawProtocol.AnyCodable(self.commands)
        }
        if let computerUse = self.computerUse {
            params["computerUse"] = challenge.computerUse(computerUse)
        }
        if let pathEnv = self.pathEnv?.trimmedNonEmpty {
            params["pathEnv"] = OpenClawProtocol.AnyCodable(pathEnv)
        }
        if !self.permissions.isEmpty {
            params["permissions"] = OpenClawProtocol.AnyCodable(self.permissions)
        }
    }
}
