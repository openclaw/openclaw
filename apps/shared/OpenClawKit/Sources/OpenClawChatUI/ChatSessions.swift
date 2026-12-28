import Foundation
import OpenClawProtocol

public struct OpenClawChatSessionAgentStatus: Codable, Sendable, Hashable {
    public let note: String
    public let expiresAt: Double
    public let attention: String?
}

public struct OpenClawChatSessionObserverDigest: Codable, Sendable, Hashable {
    public let agentId: String?
    public let runId: String?
    public let revision: Int
    public let updatedAt: Double
    public let headline: String
    public let health: String

    public init(
        agentId: String? = nil,
        runId: String? = nil,
        revision: Int,
        updatedAt: Double,
        headline: String,
        health: String)
    {
        self.agentId = agentId
        self.runId = runId
        self.revision = revision
        self.updatedAt = updatedAt
        self.headline = headline
        self.health = health
    }

    public init(_ digest: SessionObserverDigest) {
        self.init(
            agentId: digest.agentid,
            runId: digest.runid,
            revision: digest.revision,
            updatedAt: Double(digest.updatedat),
            headline: digest.headline,
            health: digest.health.rawValue)
    }
}

public struct OpenClawChatThinkingLevelOption: Codable, Identifiable, Sendable, Hashable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct OpenClawChatThinkingProfile: Sendable {
    public let levels: [OpenClawChatThinkingLevelOption]?
    public let defaultLevel: String?

    public static func resolve(
        session: OpenClawChatSessionEntry?,
        defaults: OpenClawChatSessionsDefaults?,
        model: OpenClawChatModelChoice?) -> Self?
    {
        if let profile = self.profile(
            levels: session?.thinkingLevels,
            legacyOptions: session?.thinkingOptions,
            defaultLevel: session?.thinkingDefault)
        {
            return profile
        }
        let defaultsMatch = (session?.modelProvider == nil || session?.modelProvider == defaults?.modelProvider) &&
            (session?.model == nil || session?.model == defaults?.model) &&
            self.routesMatch(session?.agentRuntime, defaults?.agentRuntime)
        if defaultsMatch, let profile = self.profile(
            levels: defaults?.thinkingLevels,
            legacyOptions: defaults?.thinkingOptions,
            defaultLevel: defaults?.thinkingDefault)
        {
            return profile
        }
        guard self.routesMatch(session?.agentRuntime, model?.agentRuntime) else { return nil }
        return self.profile(levels: model?.thinkingLevels, legacyOptions: nil, defaultLevel: model?.thinkingDefault)
    }

    private static func routesMatch(_ session: OpenClawChatAgentRuntime?, _ other: OpenClawChatAgentRuntime?) -> Bool {
        session?.id == nil || other?.id == nil || session?.id == other?.id
    }

    private static func profile(
        levels: [OpenClawChatThinkingLevelOption]?, legacyOptions: [String]?, defaultLevel: String?) -> Self?
    {
        guard levels != nil || legacyOptions != nil || defaultLevel != nil else { return nil }
        return Self(
            levels: levels ?? legacyOptions?.map { .init(id: $0.lowercased(), label: $0) },
            defaultLevel: defaultLevel)
    }
}

public enum OpenClawChatFastMode: Sendable, Equatable, Hashable, Codable {
    case off
    case on
    case automatic
    case ultrafast

    public var isEnabled: Bool {
        self != .off
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let enabled = try? container.decode(Bool.self) {
            self = enabled ? .on : .off
            return
        }
        switch try container.decode(String.self).lowercased() {
        case "auto":
            self = .automatic
        case "ultrafast":
            self = .ultrafast
        default:
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Invalid fast mode")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .off:
            try container.encode(false)
        case .on:
            try container.encode(true)
        case .automatic:
            try container.encode("auto")
        case .ultrafast:
            try container.encode("ultrafast")
        }
    }
}

public struct OpenClawChatFastModeProfile: Sendable, Equatable {
    public let supportsFastMode: Bool
    public let override: OpenClawChatFastMode?
    public let effective: OpenClawChatFastMode?

    public var isEnabled: Bool {
        self.effective?.isEnabled == true
    }

    public var showsControls: Bool {
        self.supportsFastMode || self.override != nil
    }

    private static func supportsFastMode(_ model: OpenClawChatModelChoice) -> Bool {
        model.supportsFastMode ?? ["anthropic", "openai", "xai"].contains(model.provider.lowercased())
    }

    public static func resolve(
        session: OpenClawChatSessionEntry?,
        model: OpenClawChatModelChoice?) -> Self
    {
        Self(
            supportsFastMode: model.map(self.supportsFastMode) ?? false,
            override: session?.fastMode,
            effective: session?.effectiveFastMode ?? session?.fastMode ?? model?.effectiveFastMode)
    }
}

public struct OpenClawChatModelChoice: Identifiable, Codable, Sendable, Hashable {
    public var id: String {
        self.selectionID
    }

    public let modelID: String
    public let name: String
    public let provider: String
    public let available: Bool?
    public let manualSelectionAllowed: Bool?
    public let unavailableReason: String?
    public let unavailableUntil: Int?
    public let contextWindow: Int?
    public let reasoning: Bool?
    public let supportsFastMode: Bool?
    public let effectiveFastMode: OpenClawChatFastMode?
    public let thinkingLevels: [OpenClawChatThinkingLevelOption]?
    public let thinkingDefault: String?
    public let input: [String]?
    public let agentRuntime: OpenClawChatAgentRuntime?
    /// The name an operator configured for the provider, when there is one.
    public let providerName: String?
    /// Service tiers the selected account advertises; nil means unknown.
    public let serviceTiers: [String]?

    public init(
        modelID: String,
        name: String,
        provider: String,
        available: Bool? = nil,
        manualSelectionAllowed: Bool? = nil,
        unavailableReason: String? = nil,
        unavailableUntil: Int? = nil,
        contextWindow: Int?,
        reasoning: Bool? = nil,
        supportsFastMode: Bool? = nil,
        effectiveFastMode: OpenClawChatFastMode? = nil,
        thinkingLevels: [OpenClawChatThinkingLevelOption]? = nil,
        thinkingDefault: String? = nil,
        input: [String]? = nil,
        agentRuntime: OpenClawChatAgentRuntime? = nil,
        providerName: String? = nil,
        serviceTiers: [String]? = nil)
    {
        self.modelID = modelID
        self.name = name
        self.provider = provider
        self.available = available
        self.manualSelectionAllowed = manualSelectionAllowed
        self.unavailableReason = unavailableReason
        self.unavailableUntil = unavailableUntil
        self.contextWindow = contextWindow
        self.reasoning = reasoning
        self.supportsFastMode = supportsFastMode
        self.effectiveFastMode = effectiveFastMode
        self.thinkingLevels = thinkingLevels
        self.thinkingDefault = thinkingDefault
        self.input = input
        self.agentRuntime = agentRuntime
        self.providerName = providerName
        self.serviceTiers = serviceTiers
    }

    /// Provider-qualified model ref used for picker identity and selection tags.
    public var selectionID: String {
        let trimmedProvider = self.provider.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedProvider.isEmpty else { return self.modelID }
        let providerPrefix = "\(trimmedProvider)/"
        if self.modelID.hasPrefix(providerPrefix) {
            return self.modelID
        }
        return "\(trimmedProvider)/\(self.modelID)"
    }

    public var displayLabel: String {
        self.selectionID
    }

    public var availabilityReason: OpenClawChatModelUnavailableReason? {
        OpenClawChatModelUnavailableReason(rawValue: self.unavailableReason)
    }

    public var capabilityDescription: String {
        var labels = (self.input ?? []).filter { $0 != "text" }.map { input in
            switch input {
            case "image": String(localized: "Images")
            case "audio": String(localized: "Audio")
            case "video": String(localized: "Video")
            case "document": String(localized: "Documents")
            default: input
            }
        }
        if let route = self.agentRuntime, route.source == "model" || route.source == "provider" {
            labels.append(route.id)
        }
        return labels.joined(separator: " · ")
    }
}

public enum OpenClawChatModelUnavailableReason: Sendable, Equatable, Hashable {
    case missingAuth
    case authFailed
    case cooldown
    case unknown(String)

    public init?(rawValue: String?) {
        guard let value = rawValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !value.isEmpty
        else { return nil }
        switch value {
        case "missing-auth": self = .missingAuth
        case "auth-failed": self = .authFailed
        case "cooldown": self = .cooldown
        default: self = .unknown(value)
        }
    }

    public var pickerDescription: String {
        switch self {
        case .missingAuth: String(localized: "Sign-in needed")
        #if os(iOS)
        case .authFailed: String(localized: "Sign-in failed")
        case .cooldown: String(localized: "Temporarily unavailable")
        #else
        case .authFailed: String(localized: "Authentication failed")
        case .cooldown: String(localized: "Cooling down")
        #endif
        case .unknown: String(localized: "Unavailable")
        }
    }

    var blocksSend: Bool {
        self == .missingAuth || self == .authFailed
    }
}

public struct OpenClawChatSessionSettingsPatch: Sendable, Hashable {
    /// Outer optional means unchanged; inner optional clears the override.
    public let expectedSessionID: String?
    public let expectedPermissionMode: OpenClawChatPermissionMode??
    public let expectedToolOverrides: OpenClawChatSessionToolOverrides??
    public let model: String??
    public let thinkingLevel: String??
    public let fastMode: OpenClawChatFastMode??
    public let verboseLevel: String??
    public let permissionMode: OpenClawChatPermissionMode??
    public let toolOverrides: OpenClawChatSessionToolOverrides??

    public var requiresSessionSettingsContract: Bool {
        self.expectedSessionID != nil || self.permissionMode != nil || self.toolOverrides != nil
    }

    public var requiresSessionSettingsCAS: Bool {
        self.expectedPermissionMode != nil || self.expectedToolOverrides != nil ||
            self.permissionMode != nil || self.toolOverrides != nil
    }

    public init(
        expectedSessionID: String? = nil,
        expectedPermissionMode: OpenClawChatPermissionMode?? = nil,
        expectedToolOverrides: OpenClawChatSessionToolOverrides?? = nil,
        model: String?? = nil,
        thinkingLevel: String?? = nil,
        fastMode: OpenClawChatFastMode?? = nil,
        verboseLevel: String?? = nil,
        permissionMode: OpenClawChatPermissionMode?? = nil,
        toolOverrides: OpenClawChatSessionToolOverrides?? = nil)
    {
        self.expectedSessionID = expectedSessionID
        self.expectedPermissionMode = expectedPermissionMode
        self.expectedToolOverrides = expectedToolOverrides
        self.model = model
        self.thinkingLevel = thinkingLevel
        self.fastMode = fastMode
        self.verboseLevel = verboseLevel
        self.permissionMode = permissionMode
        self.toolOverrides = toolOverrides
    }

    func withExpectedSessionID(
        _ expectedSessionID: String,
        expectedPermissionMode: OpenClawChatPermissionMode?? = nil,
        expectedToolOverrides: OpenClawChatSessionToolOverrides?? = nil) -> Self
    {
        Self(
            expectedSessionID: expectedSessionID,
            expectedPermissionMode: expectedPermissionMode,
            expectedToolOverrides: expectedToolOverrides,
            model: self.model,
            thinkingLevel: self.thinkingLevel,
            fastMode: self.fastMode,
            verboseLevel: self.verboseLevel,
            permissionMode: self.permissionMode,
            toolOverrides: self.toolOverrides)
    }
}

/// Authority-bearing session settings a chat turn must still match at admission.
public struct OpenClawChatSessionSettingsExpectation: Codable, Hashable, Sendable {
    public let permissionMode: OpenClawChatPermissionMode?
    public let toolOverrides: OpenClawChatSessionToolOverrides?

    public init(
        permissionMode: OpenClawChatPermissionMode?,
        toolOverrides: OpenClawChatSessionToolOverrides?)
    {
        self.permissionMode = permissionMode
        self.toolOverrides = toolOverrides
    }
}

public enum OpenClawChatQueueMode: String, Codable, Hashable, Sendable {
    case steer
    case followup
}

public struct OpenClawChatSendTarget: Hashable, Sendable {
    public let agentID: String?
    public let expectedSessionRoutingContract: String?
    public let expectedSessionSettings: OpenClawChatSessionSettingsExpectation?
    public let queueMode: OpenClawChatQueueMode?
    /// The recorded message this one replies to.
    public internal(set) var replyToId: String?
    public internal(set) var expectedLeafEntryID: String?
    /// People the message names, picked in the composer; only a live send carries them.
    public internal(set) var mentions: [OpenClawChatHumanMention] = []

    public init(
        agentID: String?,
        expectedSessionRoutingContract: String?,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation?,
        queueMode: OpenClawChatQueueMode? = nil)
    {
        self.agentID = agentID
        self.expectedSessionRoutingContract = expectedSessionRoutingContract
        self.expectedSessionSettings = expectedSessionSettings
        self.queueMode = queueMode
    }
}

/// Authoritative model identity and thinking state returned by `sessions.patch`.
public struct OpenClawChatModelPatchResult: Decodable, Sendable, Equatable {
    public let key: String?
    public let modelProvider: String?
    public let model: String?
    public let thinkingLevel: String?
    public let thinkingLevels: [OpenClawChatThinkingLevelOption]?
    public let fastMode: OpenClawChatFastMode?
    public let effectiveFastMode: OpenClawChatFastMode?
    public let verboseLevel: String?
    public let permissionMode: OpenClawChatPermissionMode?
    public let toolOverrides: OpenClawChatSessionToolOverrides?

    public init(
        key: String? = nil,
        modelProvider: String?,
        model: String?,
        thinkingLevel: String?,
        thinkingLevels: [OpenClawChatThinkingLevelOption]? = nil,
        fastMode: OpenClawChatFastMode? = nil,
        effectiveFastMode: OpenClawChatFastMode? = nil,
        verboseLevel: String? = nil,
        permissionMode: OpenClawChatPermissionMode? = nil,
        toolOverrides: OpenClawChatSessionToolOverrides? = nil)
    {
        self.key = key
        self.modelProvider = modelProvider
        self.model = model
        self.thinkingLevel = thinkingLevel
        self.thinkingLevels = thinkingLevels
        self.fastMode = fastMode
        self.effectiveFastMode = effectiveFastMode
        self.verboseLevel = verboseLevel
        self.permissionMode = permissionMode
        self.toolOverrides = toolOverrides
    }

    private enum CodingKeys: String, CodingKey {
        case key
        case entry
        case resolved
    }

    private enum EntryKeys: String, CodingKey {
        case modelProvider
        case model
        case providerOverride
        case modelOverride
        case thinkingLevel
        case thinkingLevels
        case fastMode
        case effectiveFastMode
        case verboseLevel
        case permissionMode
        case toolOverrides
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let entry = try container.nestedContainer(keyedBy: EntryKeys.self, forKey: .entry)
        self.key = try container.decodeIfPresent(String.self, forKey: .key)
        let entryModelProvider = try entry.decodeIfPresent(String.self, forKey: .modelProvider)
            ?? entry.decodeIfPresent(String.self, forKey: .providerOverride)
        let entryModel = try entry.decodeIfPresent(String.self, forKey: .model)
            ?? entry.decodeIfPresent(String.self, forKey: .modelOverride)
        let entryThinkingLevel = try entry.decodeIfPresent(String.self, forKey: .thinkingLevel)
        let entryFastMode = try entry.decodeIfPresent(OpenClawChatFastMode.self, forKey: .fastMode)
        let entryEffectiveFastMode = try entry.decodeIfPresent(
            OpenClawChatFastMode.self,
            forKey: .effectiveFastMode)
        let entryVerboseLevel = try entry.decodeIfPresent(String.self, forKey: .verboseLevel)
        let entryPermissionMode = try entry.decodeIfPresent(
            OpenClawChatPermissionMode.self,
            forKey: .permissionMode)
        let entryToolOverrides = try entry.decodeIfPresent(
            OpenClawChatSessionToolOverrides.self,
            forKey: .toolOverrides)
        let resolved = try container.contains(.resolved)
            ? container.nestedContainer(keyedBy: EntryKeys.self, forKey: .resolved) : nil
        self.modelProvider = try resolved?.decodeIfPresent(String.self, forKey: .modelProvider) ?? entryModelProvider
        self.model = try resolved?.decodeIfPresent(String.self, forKey: .model) ?? entryModel
        self.thinkingLevel = try resolved?.decodeIfPresent(String.self, forKey: .thinkingLevel) ?? entryThinkingLevel
        self.thinkingLevels = try resolved?.decodeIfPresent(
            [OpenClawChatThinkingLevelOption].self,
            forKey: .thinkingLevels)
        self.fastMode = try resolved?.decodeIfPresent(OpenClawChatFastMode.self, forKey: .fastMode) ?? entryFastMode
        self.effectiveFastMode = try resolved?.decodeIfPresent(
            OpenClawChatFastMode.self, forKey: .effectiveFastMode) ?? entryEffectiveFastMode
        self.verboseLevel = try resolved?.decodeIfPresent(String.self, forKey: .verboseLevel) ?? entryVerboseLevel
        self.permissionMode = try resolved?.decodeIfPresent(
            OpenClawChatPermissionMode.self, forKey: .permissionMode) ?? entryPermissionMode
        self.toolOverrides = try resolved?.decodeIfPresent(
            OpenClawChatSessionToolOverrides.self, forKey: .toolOverrides) ?? entryToolOverrides
    }
}

public struct OpenClawChatSessionsDefaults: Codable, Sendable {
    public let agentRuntime: OpenClawChatAgentRuntime?
    public let modelProvider: String?
    public let model: String?
    public let modelSelectionTarget: String?
    public let contextTokens: Int?
    public let thinkingLevels: [OpenClawChatThinkingLevelOption]?
    public let thinkingOptions: [String]?
    public let thinkingDefault: String?
    public var mainSessionKey: String?

    public init(
        modelProvider: String? = nil,
        model: String?,
        contextTokens: Int?,
        thinkingLevels: [OpenClawChatThinkingLevelOption]? = nil,
        thinkingOptions: [String]? = nil,
        thinkingDefault: String? = nil,
        mainSessionKey: String? = nil,
        modelSelectionTarget: String? = nil,
        agentRuntime: OpenClawChatAgentRuntime? = nil)
    {
        self.modelProvider = modelProvider
        self.agentRuntime = agentRuntime
        self.model = model
        self.modelSelectionTarget = modelSelectionTarget
        self.contextTokens = contextTokens
        self.thinkingLevels = thinkingLevels
        self.thinkingOptions = thinkingOptions
        self.thinkingDefault = thinkingDefault
        self.mainSessionKey = mainSessionKey
    }
}

public struct OpenClawChatSessionWorktree: Codable, Sendable, Hashable {
    public let id: String?
    public let branch: String?
    public let repoRoot: String?

    public init(id: String?, branch: String?, repoRoot: String?) {
        self.id = id
        self.branch = branch
        self.repoRoot = repoRoot
    }
}

public struct OpenClawChatAgentRuntime: Codable, Sendable, Hashable {
    public let id: String
    public let fallback: String?
    public let source: String?
}

public struct OpenClawChatSessionGroup: Codable, Identifiable, Sendable, Hashable {
    public var id: String {
        self.name
    }

    public let name: String
    public let position: Int

    public init(name: String, position: Int) {
        self.name = name
        self.position = position
    }
}

public struct OpenClawChatSessionGroupsResponse: Codable, Sendable, Equatable {
    public let groups: [OpenClawChatSessionGroup]
    public var sectionOrder: [String]?
}

public struct OpenClawChatSessionGroupsMutationResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let groups: [OpenClawChatSessionGroup]
    public let updatedSessions: Int?
}

public struct OpenClawChatSessionEntry: Codable, Identifiable, Sendable, Hashable {
    public struct CreatedActor: Codable, Sendable, Hashable {
        public let type: String
        public let id: String?
        public let label: String?
        public let avatarUrl: String?
        public let identity: AnyCodable?
    }

    public var id: String {
        self.key
    }

    public var key: String
    public var kind: String?
    public var displayName: String?
    public var derivedTitle: String?
    public var lastMessagePreview: String?
    public var icon: String?
    public var channel: String?
    public var channelAvatarUrl: String?
    public var origin: [String: AnyCodable]?
    public var chatType: String?
    public var groupChannel: String?
    public var deliveryContext: [String: AnyCodable]?
    public var owner: Owner?
    public var participants: [Participant]?
    public var expandedParticipants: [Participant]?
    public var participantCount: Int?
    public var visibility: SessionVisibility?
    public var sharingRole: SessionSharingRole?
    public var invitedAccess: OpenClawChatSessionAccess?

    var usesSuggestionComposer: Bool {
        guard self.sharingRole == .member || self.sharingRole == .viewer else { return false }
        if let invitedAccess { return invitedAccess == .suggest }
        return self.sharingRole == .viewer && self.visibility == .suggest
    }

    public var hiddenFromInvolvingMe: Bool?
    public var isIncognitoSession: Bool {
        if self.incognito == true { return true }
        // packages/session-url-contract/src/session-key.ts: partial rows can omit the incognito flag.
        let space = #"\p{Z}\t-\r\uFEFF"# // ECMAScript whitespace
        let surface = "(?:dashboard|subagent|internal-session-effects)"
        let pattern = #"^[\#(space)]*agent:[^:]+:\#(surface):incognito-[\#(space)]*[^:\#(space)][^:]*\z"#
        return self.key.lowercased().range(of: pattern, options: .regularExpression) != nil
    }

    public var incognito: Bool?
    public var archivedBy: CreatedActor?
    public var archiveReason: String?
    public var projectId: String?
    public var workspaceDir: String?
    public var spawnedWorkspaceDir: String?
    public var spawnedCwd: String?
    public var repositoryWorkspaceId: String?
    public var repository: [String: AnyCodable]?
    public var execNode: String?
    public var execCwd: String?
    public var forkedFromParent: Bool?
    public var parentSessionId: String?
    public var controlOwnerSessionKey: String?
    public var forkSource: ForkSource?
    public var previousSessionId: String?
    public var spawnDepth: Double?
    public var subagentRole: String?
    public var subagentControlScope: String?
    public var placement: Placement?
    public var placementMove: PlacementMove?
    /// Non-sensitive facts derived by the Gateway from the canonical session route.
    public var classification: String?
    public var boardFace: String?
    public var hasBoard: Bool?
    public var agentId: String?
    public var accountId: String?
    public var peerKind: String?
    public var isMain: Bool?
    public var isBackground: Bool?
    public var label: String?
    /// Automatic device label; explicit labels and generated display names take precedence.
    public var autoLabel: String?
    public var category: String?
    public var color: String?
    public var pinned: Bool?
    public var pinnedAt: Double?
    public var archived: Bool?
    public var archivedAt: Double?
    public var snoozedUntil: Double?
    public var snoozedAt: Double?
    public var unread: Bool?
    public var agentStatus: OpenClawChatSessionAgentStatus?
    public var observerDigest: OpenClawChatSessionObserverDigest?
    public var surface: String?
    public var subject: String?
    public var room: String?
    public var space: String?
    public var createdAt: Double?
    public var createdActor: CreatedActor?
    public var createdVia: String?
    public var createdSurface: String?
    public var updatedAt: Double?
    public var lastReadAt: Double?
    public var markedUnreadAt: Double?
    public var lastInteractionAt: Double?
    public var lastActivityAt: Double?
    public var sessionId: String?
    #if os(iOS)
    var lifecycleRevision: String?
    #endif

    public var parentSessionKey: String?
    public var spawnedBy: String?
    public var childSessions: [String]?
    public var status: String?
    public var lastRunError: String?
    public var hasActiveRun: Bool?
    public var activeRunIds: [String]?
    var activeLeafEntryId: OpenClawChatHistoryActiveLeafField?
    var lastRunId: String?
    var yieldWaitReasons: [String]?
    public var hasActiveSubagentRun: Bool?
    public var subagentRunState: String?
    public var swarmGroupId: String?
    public var swarmPhase: String?
    public var swarmPhaseRank: Int?
    public var swarmLog: String?
    public var worktree: OpenClawChatSessionWorktree?
    /// `ready`, or why the conversation's workspace is gone: `removed-snapshot`, `removed-fresh` or `unavailable`.
    public var worktreeState: String?
    public var startedAt: Double?
    public var endedAt: Double?
    public var runtimeMs: Double?
    public var agentRuntime: OpenClawChatAgentRuntime?
    /// The chat's Goal; an explicit null in a change clears it.
    public var goal: OpenClawChatSessionGoal?

    public var systemSent: Bool?
    public var abortedLastRun: Bool?
    public var thinkingLevel: String?
    public var reasoningLevel: String?
    public var verboseLevel: String?
    public var fastMode: OpenClawChatFastMode?
    public var effectiveFastMode: OpenClawChatFastMode?
    public var effectiveQueueMode: String?
    public var permissionMode: OpenClawChatPermissionMode?
    public var toolOverrides: OpenClawChatSessionToolOverrides?

    public var inputTokens: Int?
    public var outputTokens: Int?
    public var totalTokens: Int?
    public var totalTokensFresh: Bool?

    public var modelProvider: String?
    public var model: String?
    public var activeModelProvider: String?
    public var activeModel: String?
    public var contextTokens: Int?
    public var thinkingLevels: [OpenClawChatThinkingLevelOption]?
    public var thinkingOptions: [String]?
    public var thinkingDefault: String?

    private enum CodingKeys: String, CodingKey {
        case key, kind, displayName, derivedTitle, lastMessagePreview, icon, channel,
             channelAvatarUrl, origin, chatType, groupChannel, deliveryContext, owner, participants,
             expandedParticipants, participantCount, visibility, sharingRole, invitedAccess,
             hiddenFromInvolvingMe, incognito, archivedBy, archiveReason, projectId, workspaceDir,
             spawnedWorkspaceDir, spawnedCwd, repositoryWorkspaceId, repository, execNode, execCwd,
             forkedFromParent, parentSessionId, controlOwnerSessionKey, forkSource, previousSessionId,
             spawnDepth, subagentRole, subagentControlScope, placement, placementMove, classification,
             boardFace, hasBoard, agentId, accountId, peerKind, isMain, isBackground, label, autoLabel,
             category, color, pinned, pinnedAt, archived, archivedAt, snoozedUntil, snoozedAt, unread,
             agentStatus, observerDigest, surface, subject, room, space, createdAt, createdActor,
             createdVia, createdSurface, updatedAt, lastReadAt, markedUnreadAt, lastInteractionAt,
             lastActivityAt, sessionId, parentSessionKey, spawnedBy, childSessions, status,
             lastRunError, hasActiveRun, activeRunIds, activeLeafEntryId, lastRunId, yieldWaitReasons,
             hasActiveSubagentRun, subagentRunState, swarmGroupId, swarmPhase, swarmPhaseRank, swarmLog,
             worktree, worktreeState, startedAt, endedAt, runtimeMs, agentRuntime, goal, systemSent,
             abortedLastRun, thinkingLevel, reasoningLevel, verboseLevel, fastMode, effectiveFastMode,
             effectiveQueueMode, permissionMode, toolOverrides, inputTokens, outputTokens, totalTokens,
             totalTokensFresh, modelProvider, model, activeModelProvider, activeModel, contextTokens,
             thinkingLevels, thinkingOptions, thinkingDefault
        #if os(iOS)
        case lifecycleRevision
        #endif
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.key = try container.decode(String.self, forKey: .key)
        self.kind = try container.decodeIfPresent(String.self, forKey: .kind)
        self.displayName = try container.decodeIfPresent(String.self, forKey: .displayName)
        self.derivedTitle = try container.decodeIfPresent(String.self, forKey: .derivedTitle)
        self.lastMessagePreview = try container.decodeIfPresent(String.self, forKey: .lastMessagePreview)
        self.icon = try container.decodeIfPresent(String.self, forKey: .icon)
        self.channel = try container.decodeIfPresent(String.self, forKey: .channel)
        self.channelAvatarUrl = try container.decodeIfPresent(String.self, forKey: .channelAvatarUrl)
        self.origin = try container.decodeIfPresent([String: AnyCodable].self, forKey: .origin)
        self.chatType = try container.decodeIfPresent(String.self, forKey: .chatType)
        self.groupChannel = try container.decodeIfPresent(String.self, forKey: .groupChannel)
        self.deliveryContext = try container.decodeIfPresent([String: AnyCodable].self, forKey: .deliveryContext)
        self.owner = try container.decodeIfPresent(Owner.self, forKey: .owner)
        self.participants = try container.decodeIfPresent([Participant].self, forKey: .participants)
        self.expandedParticipants = try container.decodeIfPresent([Participant].self, forKey: .expandedParticipants)
        self.participantCount = try container.decodeIfPresent(Int.self, forKey: .participantCount)
        self.visibility = try container.decodeIfPresent(SessionVisibility.self, forKey: .visibility)
        self.sharingRole = try container.decodeIfPresent(SessionSharingRole.self, forKey: .sharingRole)
        self.invitedAccess = try container.decodeIfPresent(OpenClawChatSessionAccess.self, forKey: .invitedAccess)
        self.hiddenFromInvolvingMe = try container.decodeIfPresent(Bool.self, forKey: .hiddenFromInvolvingMe)
        self.incognito = try container.decodeIfPresent(Bool.self, forKey: .incognito)
        self.archivedBy = try container.decodeIfPresent(CreatedActor.self, forKey: .archivedBy)
        self.archiveReason = try container.decodeIfPresent(String.self, forKey: .archiveReason)
        self.projectId = try container.decodeIfPresent(String.self, forKey: .projectId)
        self.workspaceDir = try container.decodeIfPresent(String.self, forKey: .workspaceDir)
        self.spawnedWorkspaceDir = try container.decodeIfPresent(String.self, forKey: .spawnedWorkspaceDir)
        self.spawnedCwd = try container.decodeIfPresent(String.self, forKey: .spawnedCwd)
        self.repositoryWorkspaceId = try container.decodeIfPresent(String.self, forKey: .repositoryWorkspaceId)
        self.repository = try container.decodeIfPresent([String: AnyCodable].self, forKey: .repository)
        self.execNode = try container.decodeIfPresent(String.self, forKey: .execNode)
        self.execCwd = try container.decodeIfPresent(String.self, forKey: .execCwd)
        self.forkedFromParent = try container.decodeIfPresent(Bool.self, forKey: .forkedFromParent)
        self.parentSessionId = try container.decodeIfPresent(String.self, forKey: .parentSessionId)
        self.controlOwnerSessionKey = try container.decodeIfPresent(String.self, forKey: .controlOwnerSessionKey)
        self.forkSource = try container.decodeIfPresent(ForkSource.self, forKey: .forkSource)
        self.previousSessionId = try container.decodeIfPresent(String.self, forKey: .previousSessionId)
        self.spawnDepth = try container.decodeIfPresent(Double.self, forKey: .spawnDepth)
        self.subagentRole = try container.decodeIfPresent(String.self, forKey: .subagentRole)
        self.subagentControlScope = try container.decodeIfPresent(String.self, forKey: .subagentControlScope)
        self.placement = try container.decodeIfPresent(Placement.self, forKey: .placement)
        self.placementMove = try container.decodeIfPresent(PlacementMove.self, forKey: .placementMove)
        self.classification = try container.decodeIfPresent(String.self, forKey: .classification)
        self.boardFace = try container.decodeIfPresent(String.self, forKey: .boardFace)
        self.hasBoard = try container.decodeIfPresent(Bool.self, forKey: .hasBoard)
        self.agentId = try container.decodeIfPresent(String.self, forKey: .agentId)
        self.accountId = try container.decodeIfPresent(String.self, forKey: .accountId)
        self.peerKind = try container.decodeIfPresent(String.self, forKey: .peerKind)
        self.isMain = try container.decodeIfPresent(Bool.self, forKey: .isMain)
        self.isBackground = try container.decodeIfPresent(Bool.self, forKey: .isBackground)
        self.label = try container.decodeIfPresent(String.self, forKey: .label)
        self.autoLabel = try container.decodeIfPresent(String.self, forKey: .autoLabel)
        self.category = try container.decodeIfPresent(String.self, forKey: .category)
        self.color = try container.decodeIfPresent(String.self, forKey: .color)
        self.pinned = try container.decodeIfPresent(Bool.self, forKey: .pinned)
        self.pinnedAt = try container.decodeIfPresent(Double.self, forKey: .pinnedAt)
        self.archived = try container.decodeIfPresent(Bool.self, forKey: .archived)
        self.archivedAt = try container.decodeIfPresent(Double.self, forKey: .archivedAt)
        self.snoozedUntil = try container.decodeIfPresent(Double.self, forKey: .snoozedUntil)
        self.snoozedAt = try container.decodeIfPresent(Double.self, forKey: .snoozedAt)
        self.unread = try container.decodeIfPresent(Bool.self, forKey: .unread)
        self.agentStatus = try container.decodeIfPresent(OpenClawChatSessionAgentStatus.self, forKey: .agentStatus)
        self.observerDigest = try container.decodeIfPresent(
            OpenClawChatSessionObserverDigest.self,
            forKey: .observerDigest)
        self.surface = try container.decodeIfPresent(String.self, forKey: .surface)
        self.subject = try container.decodeIfPresent(String.self, forKey: .subject)
        self.room = try container.decodeIfPresent(String.self, forKey: .room)
        self.space = try container.decodeIfPresent(String.self, forKey: .space)
        self.createdAt = try container.decodeIfPresent(Double.self, forKey: .createdAt)
        self.createdActor = try container.decodeIfPresent(CreatedActor.self, forKey: .createdActor)
        self.createdVia = try container.decodeIfPresent(String.self, forKey: .createdVia)
        self.createdSurface = try container.decodeIfPresent(String.self, forKey: .createdSurface)
        self.updatedAt = try container.decodeIfPresent(Double.self, forKey: .updatedAt)
        self.lastReadAt = try container.decodeIfPresent(Double.self, forKey: .lastReadAt)
        self.markedUnreadAt = try container.decodeIfPresent(Double.self, forKey: .markedUnreadAt)
        self.lastInteractionAt = try container.decodeIfPresent(Double.self, forKey: .lastInteractionAt)
        self.lastActivityAt = try container.decodeIfPresent(Double.self, forKey: .lastActivityAt)
        self.sessionId = try container.decodeIfPresent(String.self, forKey: .sessionId)
        #if os(iOS)
        self.lifecycleRevision = try container.decodeIfPresent(String.self, forKey: .lifecycleRevision)
        #endif
        self.parentSessionKey = try container.decodeIfPresent(String.self, forKey: .parentSessionKey)
        self.spawnedBy = try container.decodeIfPresent(String.self, forKey: .spawnedBy)
        self.childSessions = try container.decodeIfPresent([String].self, forKey: .childSessions)
        self.status = try container.decodeIfPresent(String.self, forKey: .status)
        self.lastRunError = try container.decodeIfPresent(String.self, forKey: .lastRunError)
        self.hasActiveRun = try container.decodeIfPresent(Bool.self, forKey: .hasActiveRun)
        self.activeRunIds = try container.decodeIfPresent([String].self, forKey: .activeRunIds)
        if container.contains(.activeLeafEntryId) {
            self.activeLeafEntryId = try container.decode(
                OpenClawChatHistoryActiveLeafField.self, forKey: .activeLeafEntryId)
        } else {
            self.activeLeafEntryId = nil
        }
        self.lastRunId = try container.decodeIfPresent(String.self, forKey: .lastRunId)
        self.yieldWaitReasons = try container.decodeIfPresent([String].self, forKey: .yieldWaitReasons)
        self.hasActiveSubagentRun = try container.decodeIfPresent(Bool.self, forKey: .hasActiveSubagentRun)
        self.subagentRunState = try container.decodeIfPresent(String.self, forKey: .subagentRunState)
        self.swarmGroupId = try container.decodeIfPresent(String.self, forKey: .swarmGroupId)
        self.swarmPhase = try container.decodeIfPresent(String.self, forKey: .swarmPhase)
        self.swarmPhaseRank = try container.decodeIfPresent(Int.self, forKey: .swarmPhaseRank)
        self.swarmLog = try container.decodeIfPresent(String.self, forKey: .swarmLog)
        self.worktree = try container.decodeIfPresent(OpenClawChatSessionWorktree.self, forKey: .worktree)
        self.worktreeState = try container.decodeIfPresent(String.self, forKey: .worktreeState)
        self.startedAt = try container.decodeIfPresent(Double.self, forKey: .startedAt)
        self.endedAt = try container.decodeIfPresent(Double.self, forKey: .endedAt)
        self.runtimeMs = try container.decodeIfPresent(Double.self, forKey: .runtimeMs)
        self.agentRuntime = try container.decodeIfPresent(OpenClawChatAgentRuntime.self, forKey: .agentRuntime)
        self.goal = try container.decodeIfPresent(OpenClawChatSessionGoal.self, forKey: .goal)
        self.systemSent = try container.decodeIfPresent(Bool.self, forKey: .systemSent)
        self.abortedLastRun = try container.decodeIfPresent(Bool.self, forKey: .abortedLastRun)
        self.thinkingLevel = try container.decodeIfPresent(String.self, forKey: .thinkingLevel)
        self.reasoningLevel = try container.decodeIfPresent(String.self, forKey: .reasoningLevel)
        self.verboseLevel = try container.decodeIfPresent(String.self, forKey: .verboseLevel)
        self.fastMode = try container.decodeIfPresent(OpenClawChatFastMode.self, forKey: .fastMode)
        self.effectiveFastMode = try container.decodeIfPresent(OpenClawChatFastMode.self, forKey: .effectiveFastMode)
        self.effectiveQueueMode = try container.decodeIfPresent(String.self, forKey: .effectiveQueueMode)
        self.permissionMode = try container.decodeIfPresent(OpenClawChatPermissionMode.self, forKey: .permissionMode)
        self.toolOverrides = try container.decodeIfPresent(
            OpenClawChatSessionToolOverrides.self,
            forKey: .toolOverrides)
        self.inputTokens = try container.decodeIfPresent(Int.self, forKey: .inputTokens)
        self.outputTokens = try container.decodeIfPresent(Int.self, forKey: .outputTokens)
        self.totalTokens = try container.decodeIfPresent(Int.self, forKey: .totalTokens)
        self.totalTokensFresh = try container.decodeIfPresent(Bool.self, forKey: .totalTokensFresh)
        self.modelProvider = try container.decodeIfPresent(String.self, forKey: .modelProvider)
        self.model = try container.decodeIfPresent(String.self, forKey: .model)
        self.activeModelProvider = try container.decodeIfPresent(String.self, forKey: .activeModelProvider)
        self.activeModel = try container.decodeIfPresent(String.self, forKey: .activeModel)
        self.contextTokens = try container.decodeIfPresent(Int.self, forKey: .contextTokens)
        self.thinkingLevels = try container.decodeIfPresent(
            [OpenClawChatThinkingLevelOption].self,
            forKey: .thinkingLevels)
        self.thinkingOptions = try container.decodeIfPresent([String].self, forKey: .thinkingOptions)
        self.thinkingDefault = try container.decodeIfPresent(String.self, forKey: .thinkingDefault)
    }

    public init(
        key: String,
        kind: String? = nil,
        displayName: String? = nil,
        classification: String? = nil,
        boardFace: String? = nil,
        agentId: String? = nil,
        accountId: String? = nil,
        peerKind: String? = nil,
        isMain: Bool? = nil,
        isBackground: Bool? = nil,
        surface: String? = nil,
        subject: String? = nil,
        room: String? = nil,
        space: String? = nil,
        updatedAt: Double? = nil,
        sessionId: String? = nil,
        systemSent: Bool? = nil,
        abortedLastRun: Bool? = nil,
        thinkingLevel: String? = nil,
        verboseLevel: String? = nil,
        inputTokens: Int? = nil,
        outputTokens: Int? = nil,
        totalTokens: Int? = nil,
        totalTokensFresh: Bool? = nil,
        modelProvider: String? = nil,
        model: String? = nil,
        contextTokens: Int? = nil,
        thinkingLevels: [OpenClawChatThinkingLevelOption]? = nil,
        thinkingOptions: [String]? = nil,
        thinkingDefault: String? = nil,
        label: String? = nil,
        autoLabel: String? = nil,
        category: String? = nil,
        color: String? = nil,
        pinned: Bool? = nil,
        pinnedAt: Double? = nil,
        archived: Bool? = nil,
        archivedAt: Double? = nil,
        snoozedUntil: Double? = nil,
        snoozedAt: Double? = nil,
        unread: Bool? = nil,
        agentStatus: OpenClawChatSessionAgentStatus? = nil,
        observerDigest: OpenClawChatSessionObserverDigest? = nil,
        lastReadAt: Double? = nil,
        markedUnreadAt: Double? = nil,
        lastInteractionAt: Double? = nil,
        lastActivityAt: Double? = nil,
        parentSessionKey: String? = nil,
        spawnedBy: String? = nil,
        childSessions: [String]? = nil,
        status: String? = nil,
        lastRunError: String? = nil,
        hasActiveRun: Bool? = nil,
        activeRunIds: [String]? = nil,
        hasActiveSubagentRun: Bool? = nil,
        subagentRunState: String? = nil,
        swarmGroupId: String? = nil,
        swarmPhase: String? = nil,
        swarmPhaseRank: Int? = nil,
        swarmLog: String? = nil,
        worktree: OpenClawChatSessionWorktree? = nil,
        fastMode: OpenClawChatFastMode? = nil,
        effectiveFastMode: OpenClawChatFastMode? = nil,
        permissionMode: OpenClawChatPermissionMode? = nil,
        toolOverrides: OpenClawChatSessionToolOverrides? = nil,
        startedAt: Double? = nil,
        endedAt: Double? = nil,
        runtimeMs: Double? = nil,
        agentRuntime: OpenClawChatAgentRuntime? = nil,
        derivedTitle: String? = nil,
        effectiveQueueMode: String? = nil)
    {
        self.key = key
        self.kind = kind
        self.displayName = displayName
        self.derivedTitle = derivedTitle
        self.classification = classification
        self.boardFace = boardFace
        self.agentId = agentId
        self.accountId = accountId
        self.peerKind = peerKind
        self.isMain = isMain
        self.isBackground = isBackground
        self.label = label
        self.autoLabel = autoLabel
        self.category = category
        self.color = color
        self.pinned = pinned
        self.pinnedAt = pinnedAt
        self.archived = archived
        self.archivedAt = archivedAt
        self.snoozedUntil = snoozedUntil
        self.snoozedAt = snoozedAt
        self.unread = unread
        self.agentStatus = agentStatus
        self.observerDigest = observerDigest
        self.surface = surface
        self.subject = subject
        self.room = room
        self.space = space
        self.updatedAt = updatedAt
        self.lastReadAt = lastReadAt
        self.markedUnreadAt = markedUnreadAt
        self.lastInteractionAt = lastInteractionAt
        self.lastActivityAt = lastActivityAt
        self.sessionId = sessionId
        self.parentSessionKey = parentSessionKey
        self.spawnedBy = spawnedBy
        self.childSessions = childSessions
        self.status = status
        self.lastRunError = lastRunError
        self.hasActiveRun = hasActiveRun
        self.activeRunIds = activeRunIds
        self.activeLeafEntryId = nil
        self.hasActiveSubagentRun = hasActiveSubagentRun
        self.subagentRunState = subagentRunState
        self.swarmGroupId = swarmGroupId
        self.swarmPhase = swarmPhase
        self.swarmPhaseRank = swarmPhaseRank
        self.swarmLog = swarmLog
        self.worktree = worktree
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.runtimeMs = runtimeMs
        self.agentRuntime = agentRuntime
        self.systemSent = systemSent
        self.abortedLastRun = abortedLastRun
        self.thinkingLevel = thinkingLevel
        self.reasoningLevel = nil
        self.verboseLevel = verboseLevel
        self.fastMode = fastMode
        self.effectiveFastMode = effectiveFastMode
        self.effectiveQueueMode = effectiveQueueMode
        self.permissionMode = permissionMode
        self.toolOverrides = toolOverrides
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.totalTokens = totalTokens
        self.totalTokensFresh = totalTokensFresh
        self.modelProvider = modelProvider
        self.model = model
        self.contextTokens = contextTokens
        self.thinkingLevels = thinkingLevels
        self.thinkingOptions = thinkingOptions
        self.thinkingDefault = thinkingDefault
    }

    public var isPinned: Bool {
        self.pinned == true
    }

    public var isArchived: Bool {
        self.archived == true
    }

    public func isSnoozed(at now: Date = .now) -> Bool {
        guard let snoozedUntil, snoozedUntil.isFinite else { return false }
        return snoozedUntil / 1000 > now.timeIntervalSince1970
    }
}

/// Legacy pins use their timestamp; personal pins carry their order in the list itself.
public enum OpenClawChatSessionListOrganizer {
    public static func organize(
        _ sessions: [OpenClawChatSessionEntry], preservingPersonalPinOrder: Bool = false) -> [OpenClawChatSessionEntry]
    {
        sessions.sorted { lhs, rhs in
            if preservingPersonalPinOrder {
                let left = lhs.isPinned && lhs.pinnedAt == nil
                let right = rhs.isPinned && rhs.pinnedAt == nil
                // Swift's stable sort retains the Gateway's relative order within this group.
                if left || right { return left && !right }
            }
            let lhsPinnedAt = lhs.pinnedAt ?? (lhs.isPinned ? .greatestFiniteMagnitude : 0)
            let rhsPinnedAt = rhs.pinnedAt ?? (rhs.isPinned ? .greatestFiniteMagnitude : 0)
            if lhsPinnedAt != rhsPinnedAt {
                return lhsPinnedAt > rhsPinnedAt
            }
            let lhsUpdatedAt = lhs.updatedAt ?? 0
            let rhsUpdatedAt = rhs.updatedAt ?? 0
            if lhsUpdatedAt != rhsUpdatedAt {
                return lhsUpdatedAt > rhsUpdatedAt
            }
            return lhs.key < rhs.key
        }
    }

    /// Local fallback for the server-side `sessions.list` search when the
    /// gateway is unreachable and only cached entries are available.
    public static func filter(
        _ sessions: [OpenClawChatSessionEntry],
        search: String) -> [OpenClawChatSessionEntry]
    {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return sessions }
        return sessions.filter { session in
            [session.displayName, session.label, session.subject, session.sessionId, session.category, session.key]
                .contains { $0?.lowercased().contains(query) == true }
        }
    }
}

public struct OpenClawChatChildSessionsResult: Sendable {
    public let rows: [OpenClawChatSessionEntry]
    public let isComplete: Bool

    public init(rows: [OpenClawChatSessionEntry], isComplete: Bool) {
        self.rows = rows
        self.isComplete = isComplete
    }
}

public enum OpenClawChatChildSessionPager {
    private static let maxCollectedSessions = 100_000
    private static let maxPageRequests = 100

    public static func collect(
        fetchPage: (Int) async throws -> OpenClawChatSessionsListResponse) async throws
        -> OpenClawChatChildSessionsResult
    {
        var rowsByKey: [String: OpenClawChatSessionEntry] = [:]
        var expectedTotal: Int?
        var offset = 0
        for _ in 0..<Self.maxPageRequests {
            let page = try await fetchPage(offset)
            // Later omissions cannot certify a partial list.
            if let total = page.totalCount {
                expectedTotal = max(expectedTotal ?? 0, total)
            }
            for row in page.sessions {
                rowsByKey[row.key] = row
                if rowsByKey.count >= Self.maxCollectedSessions {
                    return OpenClawChatChildSessionsResult(rows: Array(rowsByKey.values), isComplete: false)
                }
            }
            // A moving list is best effort; callers already refresh or offer retry.
            let hasMore = page.hasMore ?? page.totalCount.map { offset + page.sessions.count < $0 } ?? false
            if !hasMore {
                return OpenClawChatChildSessionsResult(
                    rows: Array(rowsByKey.values), isComplete: expectedTotal.map { rowsByKey.count >= $0 } ?? true)
            }
            let nextOffset = page.nextOffset ?? ((page.offset ?? offset) + page.sessions.count)
            guard nextOffset > offset else { break }
            offset = nextOffset
        }
        return OpenClawChatChildSessionsResult(rows: Array(rowsByKey.values), isComplete: false)
    }
}

public struct OpenClawChatSessionsListResponse: Codable, Sendable {
    public let ts: Double?
    public let activityExpiresAt: Double?
    public let path: String?
    public var count: Int?
    public var totalCount: Int?
    public let offset: Int?
    public var nextOffset: Int?
    public var nextOffsetPresent: Bool
    public var hasMore: Bool?
    public let owners: [OpenClawChatSessionEntry.CreatedActor]?
    public let ownerSessionCounts: [SessionOwnerSessionCount]?
    public let people: [SessionPerson]?
    public let peopleIncomplete: Bool?
    public let peopleSessionCount: Int?
    public let involvingProfileId: String?
    public var defaults: OpenClawChatSessionsDefaults?
    public var sessions: [OpenClawChatSessionEntry]

    public init(
        ts: Double?,
        activityExpiresAt: Double? = nil,
        path: String?,
        count: Int?,
        totalCount: Int? = nil,
        offset: Int? = nil,
        nextOffset: Int? = nil,
        nextOffsetPresent: Bool? = nil,
        hasMore: Bool? = nil,
        owners: [OpenClawChatSessionEntry.CreatedActor]? = nil,
        ownerSessionCounts: [SessionOwnerSessionCount]? = nil,
        people: [SessionPerson]? = nil,
        peopleIncomplete: Bool? = nil,
        peopleSessionCount: Int? = nil,
        involvingProfileId: String? = nil,
        defaults: OpenClawChatSessionsDefaults?,
        sessions: [OpenClawChatSessionEntry])
    {
        self.ts = ts
        self.activityExpiresAt = activityExpiresAt
        self.path = path
        self.count = count
        self.totalCount = totalCount
        self.offset = offset
        self.nextOffset = nextOffset
        self.nextOffsetPresent = nextOffsetPresent ?? (nextOffset != nil)
        self.hasMore = hasMore
        self.owners = owners
        self.ownerSessionCounts = ownerSessionCounts
        self.people = people
        self.peopleIncomplete = peopleIncomplete
        self.peopleSessionCount = peopleSessionCount
        self.involvingProfileId = involvingProfileId
        self.defaults = defaults
        self.sessions = sessions
    }

    private enum CodingKeys: String, CodingKey {
        case ts, activityExpiresAt, path, count, totalCount, offset, nextOffset, hasMore, defaults, sessions
        case owners, ownerSessionCounts, people, peopleIncomplete, peopleSessionCount, involvingProfileId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            ts: container.decodeIfPresent(Double.self, forKey: .ts),
            activityExpiresAt: container.decodeIfPresent(Double.self, forKey: .activityExpiresAt),
            path: container.decodeIfPresent(String.self, forKey: .path),
            count: container.decodeIfPresent(Int.self, forKey: .count),
            totalCount: container.decodeIfPresent(Int.self, forKey: .totalCount),
            offset: container.decodeIfPresent(Int.self, forKey: .offset),
            nextOffset: container.decodeIfPresent(Int.self, forKey: .nextOffset),
            nextOffsetPresent: container.contains(.nextOffset),
            hasMore: container.decodeIfPresent(Bool.self, forKey: .hasMore),
            owners: container.decodeIfPresent([OpenClawChatSessionEntry.CreatedActor].self, forKey: .owners),
            ownerSessionCounts: container.decodeIfPresent([SessionOwnerSessionCount].self, forKey: .ownerSessionCounts),
            people: container.decodeIfPresent([SessionPerson].self, forKey: .people),
            peopleIncomplete: container.decodeIfPresent(Bool.self, forKey: .peopleIncomplete),
            peopleSessionCount: container.decodeIfPresent(Int.self, forKey: .peopleSessionCount),
            involvingProfileId: container.decodeIfPresent(String.self, forKey: .involvingProfileId),
            defaults: container.decodeIfPresent(OpenClawChatSessionsDefaults.self, forKey: .defaults),
            sessions: ChatSessionSharedFacts.decodeRows(from: decoder))
    }
}
