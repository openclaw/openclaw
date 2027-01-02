import Foundation
import Observation

public enum OpenClawChatPermissionMode: String, Codable, CaseIterable, Hashable, Sendable {
    case readOnly = "read-only"
    case guarded
    case workspace
    case full

    /// Names match the Control UI permission picker.
    public var displayName: String {
        switch self {
        case .readOnly: String(localized: "Read only")
        case .guarded: String(localized: "Ask me")
        case .workspace: String(localized: "Auto-review")
        case .full: String(localized: "Full access")
        }
    }

    public var summary: String {
        switch self {
        case .readOnly: String(localized: "Reads workspace files. Can’t edit or run commands.")
        case .guarded: String(localized: "Asks you before doing anything outside the workspace.")
        case .workspace: String(localized: "An AI reviewer approves actions outside the workspace.")
        case .full: String(localized: "Edits files and runs commands anywhere, without review.")
        }
    }
}

public struct OpenClawChatSessionToolOverrides: Codable, Hashable, Sendable {
    public var webSearch: Bool?
    public var skills: [String: Bool]
    public var mcpServers: [String: Bool]
    public var mcpToolsDeny: [String: [String]]

    public init(
        webSearch: Bool? = nil,
        skills: [String: Bool] = [:],
        mcpServers: [String: Bool] = [:],
        mcpToolsDeny: [String: [String]] = [:])
    {
        self.webSearch = webSearch
        self.skills = skills
        self.mcpServers = mcpServers
        self.mcpToolsDeny = mcpToolsDeny
    }

    public var isEmpty: Bool {
        self.webSearch == nil && self.skills.isEmpty && self.mcpServers.isEmpty && self.mcpToolsDeny.isEmpty
    }

    public var overrideCount: Int {
        (self.webSearch == nil ? 0 : 1) + self.skills.count + self.mcpServers.count +
            self.mcpToolsDeny.values.reduce(0) { $0 + $1.count }
    }

    private enum CodingKeys: String, CodingKey {
        case webSearch
        case skills
        case mcpServers
        case mcpToolsDeny
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.webSearch = try container.decodeIfPresent(Bool.self, forKey: .webSearch)
        self.skills = try container.decodeIfPresent([String: Bool].self, forKey: .skills) ?? [:]
        self.mcpServers = try container.decodeIfPresent([String: Bool].self, forKey: .mcpServers) ?? [:]
        self.mcpToolsDeny = try container.decodeIfPresent([String: [String]].self, forKey: .mcpToolsDeny) ?? [:]
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(self.webSearch, forKey: .webSearch)
        if !self.skills.isEmpty { try container.encode(self.skills, forKey: .skills) }
        if !self.mcpServers.isEmpty { try container.encode(self.mcpServers, forKey: .mcpServers) }
        if !self.mcpToolsDeny.isEmpty { try container.encode(self.mcpToolsDeny, forKey: .mcpToolsDeny) }
    }
}

struct ChatComposerAddCapabilities {
    let catalog: OpenClawChatComposerCapabilityCatalog
    let switches: ChatComposerCapabilitySwitches
    let ownerID: String
    let rows: ChatComposerAddRows?
    let busy: Bool
    let loading: Bool
    let showsReset: Bool
    let resetDisabled: Bool
    let resetHint: String?
}

struct ChatComposerCapabilitySwitches {
    let overrides: OpenClawChatSessionToolOverrides
    let confirmed: OpenClawChatViewModel.ToolOverridesState?

    func skillEnabled(_ skill: OpenClawChatComposerSkill) -> Bool {
        guard skill.baseEnabled, !skill.missingDependencies, !skill.blocked else { return false }
        return skill.learned || self.overrides.skills[skill.key] ?? !skill.agentFiltered
    }

    func connectorEnabled(_ connector: OpenClawChatComposerConnector) -> Bool {
        self.overrides.mcpServers[connector.name] ?? connector.baseEnabled
    }

    func toolEnabled(_ tool: OpenClawChatComposerTool, server: String) -> Bool {
        guard tool.baseEnabled else { return false }
        if let confirmed = self.confirmed {
            return confirmed.overrides?.mcpToolsDeny[server]?.contains(tool.name) != true
        }
        return !tool.sessionDenied
    }
}

public struct OpenClawChatComposerSkill: Identifiable, Equatable, Sendable {
    public let key: String
    public let name: String
    public let description: String
    public let baseEnabled: Bool
    public let missingDependencies: Bool
    public let blocked: Bool
    public let agentFiltered: Bool
    public let learned: Bool

    public var id: String {
        self.key
    }

    public init(
        key: String,
        name: String,
        description: String = "",
        baseEnabled: Bool,
        missingDependencies: Bool,
        blocked: Bool,
        agentFiltered: Bool = false,
        learned: Bool = false)
    {
        self.key = key
        self.name = name
        self.description = description
        self.baseEnabled = baseEnabled
        self.missingDependencies = missingDependencies
        self.blocked = blocked
        self.agentFiltered = agentFiltered
        self.learned = learned
    }
}

public struct OpenClawChatComposerTool: Identifiable, Equatable, Sendable {
    public let name: String
    public let label: String
    public let description: String
    public let baseEnabled: Bool
    public let sessionDenied: Bool

    public var id: String {
        self.name
    }

    /// The description's first sentence, whole. Connector descriptions are written for the model and run on with
    /// instructions to it; the first sentence says what the tool does.
    public var summary: String {
        Self.firstSentence(of: self.description)
    }

    /// Text up to the first ".", "!" or "?" followed by a space or the end. Abbreviations ("e.g.", "i.e.", "etc.",
    /// "vs.") don't end it, and a period inside a number has no space after it. No end means the whole text.
    nonisolated static func firstSentence(of text: String) -> String {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let abbreviations: Set = ["e.g", "i.e", "etc", "vs", "cf"]
        var index = text.startIndex
        while index < text.endIndex {
            let next = text.index(after: index)
            if ".!?".contains(text[index]), next == text.endIndex || text[next].isWhitespace {
                let word = text[..<index].split(whereSeparator: { $0.isWhitespace || $0 == "(" }).last ?? ""
                if text[index] != "." || !abbreviations.contains(word.lowercased()) {
                    return String(text[..<next])
                }
            }
            index = next
        }
        return text
    }

    public init(
        name: String,
        label: String,
        description: String = "",
        baseEnabled: Bool = true,
        sessionDenied: Bool = false)
    {
        self.name = name
        self.label = label
        self.description = description
        self.baseEnabled = baseEnabled
        self.sessionDenied = sessionDenied
    }
}

public enum OpenClawChatConnectorStatus: Equatable, Sendable {
    case notConnected, toolsPending, toolsListed, noTools, signInRequired, signInPending
    case error(String)

    public var label: String {
        switch self {
        case .notConnected: String(localized: "Not connected yet")
        case .toolsPending: String(localized: "Tools pending")
        case .toolsListed: String(localized: "Tools listed")
        case .noTools: String(localized: "No tools")
        case .signInRequired: String(localized: "Sign-in required")
        case .signInPending: String(localized: "Sign-in pending")
        case .error: String(localized: "Failing")
        }
    }
}

public struct OpenClawChatComposerConnector: Identifiable, Equatable, Sendable {
    public let name: String
    public let baseEnabled: Bool
    public let tools: [OpenClawChatComposerTool]
    public let status: OpenClawChatConnectorStatus?

    public func listLabel(allowed: Bool) -> String {
        guard allowed else { return String(localized: "Blocked") }
        return self.status?.label ?? String(localized: "Allowed")
    }

    public var id: String {
        self.name
    }

    /// The configured server name read as a title, each word capitalized: mobbin reads as Mobbin. MCP servers send
    /// the phone no display name, description or icon, so this is the closest proper name it has.
    public var title: String {
        self.name.split(whereSeparator: { $0 == "-" || $0 == "_" })
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }
            .joined(separator: " ")
    }

    public init(
        name: String,
        baseEnabled: Bool,
        tools: [OpenClawChatComposerTool],
        status: OpenClawChatConnectorStatus? = nil)
    {
        self.name = name
        self.baseEnabled = baseEnabled
        self.tools = tools
        self.status = status
    }
}

public struct OpenClawChatComposerCapabilityCatalog: Equatable, Sendable {
    public let sessionSettingsAvailable: Bool
    public let modelMutationAvailable: Bool
    public let effortMutationAvailable: Bool
    public let verboseMutationAvailable: Bool
    public let webSearchBaseEnabled: Bool
    public let webSearchAvailable: Bool
    public let skills: [OpenClawChatComposerSkill]
    public let connectors: [OpenClawChatComposerConnector]
    public let skillsAvailable: Bool
    public let connectorsAvailable: Bool
    public let toolAccessAvailable: Bool
    public let permissionMutationAvailable: Bool
    public let sessionSettingsCASAvailable: Bool
    public let toolOverrideMutationAvailable: Bool
    public let toolOverrideMutationRequiresGatewayUpgrade: Bool
    public let canSelectFullPermission: Bool
    public let learnedSkillArchiveAvailable: Bool
    public let loadFailureMessage: String?

    public init(
        sessionSettingsAvailable: Bool = false,
        modelMutationAvailable: Bool = false,
        effortMutationAvailable: Bool = false,
        verboseMutationAvailable: Bool = false,
        webSearchBaseEnabled: Bool = true,
        webSearchAvailable: Bool = false,
        skills: [OpenClawChatComposerSkill] = [],
        connectors: [OpenClawChatComposerConnector] = [],
        skillsAvailable: Bool = false,
        connectorsAvailable: Bool = false,
        toolAccessAvailable: Bool = false,
        permissionMutationAvailable: Bool = false,
        sessionSettingsCASAvailable: Bool = false,
        toolOverrideMutationAvailable: Bool = false,
        toolOverrideMutationRequiresGatewayUpgrade: Bool = false,
        canSelectFullPermission: Bool = false,
        learnedSkillArchiveAvailable: Bool = false,
        loadFailureMessage: String? = nil)
    {
        self.sessionSettingsAvailable = sessionSettingsAvailable
        self.modelMutationAvailable = modelMutationAvailable
        self.effortMutationAvailable = effortMutationAvailable
        self.verboseMutationAvailable = verboseMutationAvailable
        self.webSearchBaseEnabled = webSearchBaseEnabled
        self.webSearchAvailable = webSearchAvailable
        self.skills = skills
        self.connectors = connectors
        self.skillsAvailable = skillsAvailable
        self.connectorsAvailable = connectorsAvailable
        self.toolAccessAvailable = toolAccessAvailable
        self.permissionMutationAvailable = permissionMutationAvailable
        self.sessionSettingsCASAvailable = sessionSettingsCASAvailable
        self.toolOverrideMutationAvailable = toolOverrideMutationAvailable
        self.toolOverrideMutationRequiresGatewayUpgrade = toolOverrideMutationRequiresGatewayUpgrade
        self.canSelectFullPermission = canSelectFullPermission
        self.learnedSkillArchiveAvailable = learnedSkillArchiveAvailable
        self.loadFailureMessage = loadFailureMessage
    }
}

/// Only the shape of the Add menu, never permission to perform an action.
struct ChatComposerAddRows: Equatable {
    let skills: Bool
    let connectors: Bool
    let settings: Bool

    init(_ catalog: OpenClawChatComposerCapabilityCatalog) {
        self.settings = catalog.sessionSettingsAvailable
        self.skills = self.settings && catalog.skillsAvailable && catalog.skills.contains(where: \.isUsable)
        self.connectors = self.settings && catalog.connectorsAvailable && !catalog.connectors.isEmpty
    }
}

extension OpenClawChatComposerSkill {
    var isUsable: Bool {
        self.baseEnabled && !self.missingDependencies && !self.blocked
    }
}

@MainActor
@Observable
final class OpenClawChatComposerCapabilityState {
    enum Phase: Equatable {
        case idle
        case loading
        case loaded
        case failed
    }

    var ownerID = ""
    var loadGeneration: UInt64 = 0
    @ObservationIgnored var inFlightLoad: (generation: UInt64, ownerID: String, task: Task<Void, Never>)?
    var mutationGeneration: UInt64 = 0
    var missedChanges = false
    var phase = Phase.idle
    var addRows: ChatComposerAddRows?
    var catalog = OpenClawChatComposerCapabilityCatalog()
    /// The last complete read on this connection. Another chat with the same agent starts from it.
    var lastRead: (agentID: String, catalog: OpenClawChatComposerCapabilityCatalog)?
    var reusesLastRead = false
    var isMutating = false
    var notice: String?
    var errorMessage: String?
}
