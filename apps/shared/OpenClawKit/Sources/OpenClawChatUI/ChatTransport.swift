import CoreGraphics
import Foundation
import OpenClawKit
import OpenClawProtocol

enum OpenClawPersonalPinError: LocalizedError {
    case unsupportedGateway, placementChanged

    var errorDescription: String? {
        switch self {
        case .unsupportedGateway: String(localized: "Update the Gateway to change personal session pins.")
        case .placementChanged: String(localized: "Pin placement changed. Refresh the list and retry.")
        }
    }
}

public enum OpenClawChatTransportEvent: Sendable {
    case health(ok: Bool)
    case tick
    case chatMetadataChanged(modelCatalogChanged: Bool = true, agentID: String? = nil)
    case personalPinsChanged
    case modelFavoritesChanged
    case modelSelectionChanged
    case sessionsChanged(OpenClawChatSessionsChangedEvent)
    case sessionObserver(SessionObserverDigest)
    case chat(OpenClawChatEventPayload)
    case sideResult(OpenClawChatSideResultEvent)
    case sessionMessage(OpenClawSessionMessageEventPayload)
    case sessionReaction(OpenClawChatReactionEvent)
    case agent(OpenClawAgentEventPayload)
    case progressCardChanged(ProgressCardChangedEvent)
    case sessionPullRequestsChanged(OpenClawSessionPullRequestsChangedEvent)
    case questionRequested(QuestionRecord)
    case questionResolved(OpenClawQuestionResolvedEvent)
    /// The Gateway's presence roster changed; the raw `presence` event payload.
    case presence(Data)
    case sessionTyping(OpenClawSessionTypingEvent)
    case sessionParticipantApproval(OpenClawSessionParticipantApproval)
    case sessionSuggestion(OpenClawSessionSuggestionEvent)
    case routeChanged
    case reconnected
    case seqGap

    public func refreshesModelCatalog(forAgentID agentID: String?) -> Bool {
        switch self {
        case let .chatMetadataChanged(modelCatalogChanged, changedAgentID):
            guard modelCatalogChanged else { return false }
            guard let changedAgentID = ChatPayloadDecoding.trimmedNonEmptyString(changedAgentID),
                  let agentID = ChatPayloadDecoding.trimmedNonEmptyString(agentID) else { return true }
            return changedAgentID.lowercased() == agentID.lowercased()
        case .modelSelectionChanged:
            return true
        default:
            return false
        }
    }
}

/// The answer or refusal to a `/btw` question (`chat.side_result`).
public struct OpenClawChatSideResultEvent: Codable, Sendable {
    public let runId: String
    public let sessionKey: String
    public let agentId: String?
    public let text: String
}

public struct OpenClawQuestionResolvedEvent: Codable, Sendable {
    public let id: String
    public let status: QuestionStatus
    public let answers: QuestionAnswers?

    // periphery:ignore - Package consumers construct transport events; native apps decode them.
    public init(id: String, status: QuestionStatus, answers: QuestionAnswers? = nil) {
        self.id = id
        self.status = status
        self.answers = answers
    }
}

public struct OpenClawChatSessionsChangedEvent: Codable, Sendable, Equatable {
    public let sessionKey: String?
    public let agentId: String?
    public let parentSessionKey: String?
    public let spawnedBy: String?
    public let reason: String
    public let phase: String?
    public let runId: String?
    public let session: OpenClawChatSessionEntry?
    public let updatedAt: Double?
    public let lastReadAt: Double?
    public let color: String?
    public let agentStatus: OpenClawChatSessionAgentStatus?
    public let observerDigest: OpenClawChatSessionObserverDigest?
    public let status: String?
    public let lastRunError: String?
    public let hasActiveRun: Bool?
    public let activeRunIds: [String]?
    public let startedAt: Double?
    public let endedAt: Double?
    public let swarmGroupId: String?
    public let kind: String?
    public let text: String?
    public let swarmPhase: String?
    // Decoded events are partial patches; constructed roster snapshots are authoritative.
    private typealias SessionPayload = [String: AnyCodable]
    private let sessionPayload: SessionPayload?
    var sessionFields: Set<String>? {
        self.sessionPayload.map { Set($0.keys) }
    }

    let colorPresent: Bool
    let agentStatusPresent: Bool
    let observerDigestPresent: Bool
    let statusPresent: Bool
    let lastRunErrorPresent: Bool
    let activeRunIdsPresent: Bool

    public init(
        sessionKey: String?,
        agentId: String? = nil,
        parentSessionKey: String? = nil,
        spawnedBy: String? = nil,
        reason: String = "",
        phase: String? = nil,
        runId: String? = nil,
        session: OpenClawChatSessionEntry? = nil,
        updatedAt: Double? = nil,
        lastReadAt: Double? = nil,
        color: String? = nil,
        agentStatus: OpenClawChatSessionAgentStatus? = nil,
        observerDigest: OpenClawChatSessionObserverDigest? = nil,
        status: String? = nil,
        lastRunError: String? = nil,
        hasActiveRun: Bool? = nil,
        activeRunIds: [String]? = nil,
        startedAt: Double? = nil,
        endedAt: Double? = nil,
        swarmGroupId: String? = nil,
        kind: String? = nil,
        text: String? = nil,
        swarmPhase: String? = nil,
        colorPresent: Bool? = nil,
        agentStatusPresent: Bool? = nil,
        observerDigestPresent: Bool? = nil,
        statusPresent: Bool? = nil,
        lastRunErrorPresent: Bool? = nil,
        activeRunIdsPresent: Bool? = nil)
    {
        self.sessionKey = sessionKey
        self.agentId = agentId
        self.parentSessionKey = parentSessionKey
        self.spawnedBy = spawnedBy
        self.reason = reason
        self.phase = phase
        self.runId = runId
        self.session = session
        self.sessionPayload = nil
        self.updatedAt = updatedAt
        self.lastReadAt = lastReadAt
        self.color = colorPresent == true ? color : (color ?? session?.color)
        self.colorPresent = colorPresent ?? (color != nil || session?.color != nil)
        self.agentStatus = agentStatus
        self.observerDigest = observerDigest
        self.status = status
        self.lastRunError = lastRunError
        self.hasActiveRun = hasActiveRun
        self.activeRunIds = activeRunIds ?? session?.activeRunIds
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.swarmGroupId = swarmGroupId
        self.kind = kind
        self.text = text
        self.swarmPhase = swarmPhase
        self.agentStatusPresent = agentStatusPresent ?? (agentStatus != nil)
        self.observerDigestPresent = observerDigestPresent ?? (observerDigest != nil)
        self.statusPresent = statusPresent ?? (status != nil)
        self.lastRunErrorPresent = lastRunErrorPresent ?? (lastRunError != nil)
        self.activeRunIdsPresent = activeRunIdsPresent ?? (activeRunIds != nil || session?.activeRunIds != nil)
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        var session = try container.decodeIfPresent(OpenClawChatSessionEntry.self, forKey: .session)
        var sessionPayload = try container.decodeIfPresent(SessionPayload.self, forKey: .session)
        // The Gateway emits sidebar clearing receipts on the outer envelope. Carry their
        // presence into the row patch so projection and replay do not restore stale values.
        func overlay<T: Decodable>(
            _ key: CodingKeys,
            _ path: WritableKeyPath<OpenClawChatSessionEntry, T?>) throws
        {
            guard container.contains(key) else { return }
            session?[keyPath: path] = try container.decodeIfPresent(T.self, forKey: key)
            sessionPayload?[key.rawValue] = try container.decode(AnyCodable.self, forKey: key)
        }
        try overlay(.label, \.label)
        try overlay(.icon, \.icon)
        try overlay(.category, \.category)
        try overlay(.snoozedUntil, \.snoozedUntil)
        self.session = session
        self.sessionPayload = sessionPayload
        let nested = try? container.nestedContainer(keyedBy: CodingKeys.self, forKey: .session)

        func decode<T: Decodable>(_ type: T.Type, forKey key: CodingKeys) throws -> T? {
            if container.contains(key) {
                return try container.decodeIfPresent(type, forKey: key)
            }
            return try nested?.decodeIfPresent(type, forKey: key)
        }

        if container.contains(.sessionKey) {
            self.sessionKey = try container.decodeIfPresent(String.self, forKey: .sessionKey)
        } else if container.contains(.key) {
            self.sessionKey = try container.decodeIfPresent(String.self, forKey: .key)
        } else if nested?.contains(.sessionKey) == true {
            self.sessionKey = try nested?.decodeIfPresent(String.self, forKey: .sessionKey)
        } else {
            self.sessionKey = try nested?.decodeIfPresent(String.self, forKey: .key)
        }
        self.agentId = try decode(String.self, forKey: .agentId)
        self.parentSessionKey = try decode(String.self, forKey: .parentSessionKey)
        self.spawnedBy = try decode(String.self, forKey: .spawnedBy)
        self.reason = try decode(String.self, forKey: .reason) ?? ""
        self.phase = try decode(String.self, forKey: .phase)
        self.runId = try decode(String.self, forKey: .runId)
        self.updatedAt = try decode(Double.self, forKey: .updatedAt)
        self.lastReadAt = try decode(Double.self, forKey: .lastReadAt)
        self.color = try decode(String.self, forKey: .color)
        self.colorPresent = container.contains(.color) || nested?.contains(.color) == true
        self.agentStatus = try decode(OpenClawChatSessionAgentStatus.self, forKey: .agentStatus)
        self.observerDigest = try decode(OpenClawChatSessionObserverDigest.self, forKey: .observerDigest)
        self.status = try decode(String.self, forKey: .status)
        self.lastRunError = try decode(String.self, forKey: .lastRunError)
        self.hasActiveRun = try decode(Bool.self, forKey: .hasActiveRun)
        self.activeRunIds = try decode([String].self, forKey: .activeRunIds)
        self.startedAt = try decode(Double.self, forKey: .startedAt)
        self.endedAt = try decode(Double.self, forKey: .endedAt)
        self.swarmGroupId = try decode(String.self, forKey: .swarmGroupId)
        self.kind = try decode(String.self, forKey: .kind)
        self.text = try decode(String.self, forKey: .text)
        self.swarmPhase = try decode(String.self, forKey: .swarmPhase)
        self.agentStatusPresent = container.contains(.agentStatus) || nested?.contains(.agentStatus) == true
        self.observerDigestPresent = container.contains(.observerDigest) || nested?.contains(.observerDigest) == true
        self.statusPresent = container.contains(.status) || nested?.contains(.status) == true
        self.lastRunErrorPresent = container.contains(.lastRunError) || nested?.contains(.lastRunError) == true
        self.activeRunIdsPresent = container.contains(.activeRunIds) || nested?.contains(.activeRunIds) == true
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(self.sessionKey, forKey: .sessionKey)
        try container.encodeIfPresent(self.agentId, forKey: .agentId)
        try container.encodeIfPresent(self.parentSessionKey, forKey: .parentSessionKey)
        try container.encodeIfPresent(self.spawnedBy, forKey: .spawnedBy)
        try container.encodeIfPresent(self.reason, forKey: .reason)
        try container.encodeIfPresent(self.phase, forKey: .phase)
        try container.encodeIfPresent(self.runId, forKey: .runId)
        if let sessionPayload = self.sessionPayload {
            // Keep omitted fields and explicit nulls distinct across event replay.
            try container.encode(sessionPayload, forKey: .session)
        } else {
            try container.encodeIfPresent(self.session, forKey: .session)
        }
        try container.encodeIfPresent(self.updatedAt, forKey: .updatedAt)
        try container.encodeIfPresent(self.lastReadAt, forKey: .lastReadAt)
        if self.colorPresent {
            try container.encode(self.color, forKey: .color)
        }
        try container.encodeIfPresent(self.agentStatus, forKey: .agentStatus)
        try container.encodeIfPresent(self.observerDigest, forKey: .observerDigest)
        try container.encodeIfPresent(self.status, forKey: .status)
        try container.encodeIfPresent(self.lastRunError, forKey: .lastRunError)
        try container.encodeIfPresent(self.hasActiveRun, forKey: .hasActiveRun)
        if self.activeRunIdsPresent {
            try container.encode(self.activeRunIds, forKey: .activeRunIds)
        }
        try container.encodeIfPresent(self.startedAt, forKey: .startedAt)
        try container.encodeIfPresent(self.endedAt, forKey: .endedAt)
        try container.encodeIfPresent(self.swarmGroupId, forKey: .swarmGroupId)
        try container.encodeIfPresent(self.kind, forKey: .kind)
        try container.encodeIfPresent(self.text, forKey: .text)
        try container.encodeIfPresent(self.swarmPhase, forKey: .swarmPhase)
    }

    private enum CodingKeys: String, CodingKey {
        case label
        case icon
        case category
        case snoozedUntil
        case session
        case key
        case sessionKey
        case agentId
        case parentSessionKey
        case spawnedBy
        case reason
        case phase
        case runId
        case updatedAt
        case lastReadAt
        case color
        case agentStatus
        case observerDigest
        case status
        case lastRunError
        case hasActiveRun
        case activeRunIds
        case startedAt
        case endedAt
        case swarmGroupId
        case kind
        case text
        case swarmPhase
    }
}

/// One immutable transport route used by an entire outbox flush. Route-aware
/// transports bind both sends and confirmation reads to the same connection;
/// a gateway switch then cancels the old work instead of retargeting it.
public struct OpenClawChatTransportRouteLease: Sendable {
    public typealias SendTargetedMessage = @Sendable (
        _ sessionKey: String,
        _ target: OpenClawChatSendTarget,
        _ message: String,
        _ thinking: String,
        _ idempotencyKey: String,
        _ attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    public typealias RequestHistoryWithReceipts = @Sendable (
        _ sessionKey: String,
        _ agentID: String?,
        _ cursor: String?,
        _ inputRunIDs: [String]) async throws -> OpenClawChatHistoryPayload

    public typealias PrepareVideo = @Sendable (
        OpenClawChatOutboxAttachment,
        Int,
        OpenClawChatOutboxCommand) async throws -> String
    private let prepareVideo: PrepareVideo?
    private let inlineLimit: Int?

    public func attachments(for command: OpenClawChatOutboxCommand) async throws -> [OpenClawChatAttachmentPayload] {
        // A queued command can outlive a Gateway downgrade or a move to a WebSocket-only route.
        if let inlineLimit {
            var remaining = inlineLimit
            for file in command.attachments where self.prepareVideo == nil || !file.mimeType.hasPrefix("video/") {
                guard file.data.count <= remaining else { throw URLError(.dataLengthExceedsMaximum) }
                remaining -= file.data.count
            }
        }
        var result: [OpenClawChatAttachmentPayload] = []
        for (index, attachment) in command.attachments.enumerated() {
            let uploadID: String? = if attachment.mimeType.hasPrefix("video/"), let prepareVideo {
                try await prepareVideo(attachment, index, command)
            } else {
                nil
            }
            result.append(.init(
                type: attachment.type,
                mimeType: attachment.mimeType,
                fileName: attachment.fileName,
                content: uploadID == nil ? attachment.data.base64EncodedString() : "",
                videoUploadID: uploadID))
        }
        return result
    }

    public typealias WithdrawPendingInput = @Sendable (
        _ sessionKey: String,
        _ agentID: String?,
        _ runID: String) async throws -> Bool

    private let sendTargetedMessageImpl: SendTargetedMessage
    private let requestTargetedHistoryImpl: RequestHistoryWithReceipts
    private let withdrawPendingInputImpl: WithdrawPendingInput?
    public let sessionRoutingContract: String?
    let loadSessionRoutingContract: (@Sendable () async -> String?)?
    public let supportsSessionSettingsCAS: Bool
    public let supportsInputCustody: Bool

    public init(
        sendTargetedMessage: @escaping SendTargetedMessage,
        requestHistoryWithReceipts: @escaping RequestHistoryWithReceipts,
        sessionRoutingContract: String? = nil,
        loadSessionRoutingContract: (@Sendable () async -> String?)? = nil,
        supportsSessionSettingsCAS: Bool = false,
        supportsInputCustody: Bool = false,
        inlineLimit: Int? = nil,
        prepareVideo: PrepareVideo? = nil,
        withdrawPendingInput: WithdrawPendingInput? = nil)
    {
        self.sendTargetedMessageImpl = sendTargetedMessage
        self.requestTargetedHistoryImpl = requestHistoryWithReceipts
        self.withdrawPendingInputImpl = withdrawPendingInput
        self.inlineLimit = inlineLimit
        self.prepareVideo = prepareVideo
        self.sessionRoutingContract = sessionRoutingContract
        self.loadSessionRoutingContract = loadSessionRoutingContract
        self.supportsSessionSettingsCAS = supportsSessionSettingsCAS
        self.supportsInputCustody = supportsInputCustody
    }

    /// Withdraws a queued input on this route's Gateway only. Nil when the route can't.
    public func withdrawPendingInput(sessionKey: String, agentID: String?, runID: String) async throws -> Bool? {
        guard let withdraw = self.withdrawPendingInputImpl else { return nil }
        return try await withdraw(sessionKey, agentID, runID)
    }

    public func sendMessage(
        sessionKey: String,
        agentID: String? = nil,
        expectedSessionSettings: OpenClawChatSessionSettingsExpectation? = nil,
        queueMode: OpenClawChatQueueMode? = nil,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.sendMessage(
            sessionKey: sessionKey,
            target: OpenClawChatSendTarget(
                agentID: agentID,
                expectedSessionRoutingContract: self.sessionRoutingContract,
                expectedSessionSettings: expectedSessionSettings,
                queueMode: queueMode),
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }

    public func sendMessage(
        sessionKey: String,
        target: OpenClawChatSendTarget,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.sendTargetedMessageImpl(sessionKey, target, message, thinking, idempotencyKey, attachments)
    }

    public func requestHistory(
        sessionKey: String,
        agentID: String? = nil,
        cursor: String? = nil,
        inputRunIDs: [String] = []) async throws -> OpenClawChatHistoryPayload
    {
        try await self.requestTargetedHistoryImpl(sessionKey, agentID, cursor, inputRunIDs)
    }
}

public enum OpenClawChatTransportRouteLeaseResult: Sendable {
    case available(OpenClawChatTransportRouteLease)
    case unavailable(reason: String?, allowsLiveSend: Bool = false)
}

/// One physical gateway connection captured before a settings mutation waits
/// behind earlier mutations for the same session.
public struct OpenClawChatSessionSettingsRouteLease: Sendable {
    public typealias PatchSessionSettings = @Sendable (
        _ sessionKey: String,
        _ agentID: String?,
        _ patch: OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?

    public let patchSessionSettings: PatchSessionSettings

    public init(patchSessionSettings: @escaping PatchSessionSettings) {
        self.patchSessionSettings = patchSessionSettings
    }
}

/// One physical gateway connection captured before a session mutation waits
/// behind an earlier mutation for the same session.
public struct OpenClawChatSessionMutationRouteLease: Sendable {
    public typealias PatchSession = @Sendable (
        _ key: String,
        _ expectedSessionID: String?,
        _ expectedMarkedUnreadAt: Double??,
        _ label: String??,
        _ category: String??,
        _ color: String??,
        _ pinned: Bool?,
        _ archived: Bool?,
        _ unread: Bool?) async throws -> Void
    public typealias DeleteSession = @Sendable (_ key: String) async throws -> Void
    public typealias DeleteTarget = @Sendable (_ target: OpenClawChatSessionTarget) async throws -> Void

    private typealias SnoozePatchTarget = @Sendable (
        _ target: OpenClawChatSessionTarget,
        _ expectedSessionID: String?,
        _ expectedMarkedUnreadAt: Double??,
        _ label: String??,
        _ category: String??,
        _ color: String??,
        _ pinned: Bool?,
        _ archived: Bool?,
        _ snoozedUntil: OpenClawChatSnoozePatch?,
        _ unread: Bool?) async throws -> OpenClawChatSessionPatchReceipt?

    private let patchSessionImpl: SnoozePatchTarget
    private let deleteSessionImpl: DeleteTarget?

    public init(
        patchSession: @escaping PatchSession,
        deleteSession: DeleteSession? = nil)
    {
        self
            .patchSessionImpl =
            { target, expectedID, expectedUnreadAt, label, category, color, pinned, archived, snoozedUntil, unread in
                guard target.agentID == nil, snoozedUntil == nil else {
                    throw OpenClawChatTransportSendError.notDispatched
                }
                try await patchSession(
                    target.sessionKey, expectedID, expectedUnreadAt, label, category, color, pinned, archived, unread)
                return nil
            }
        if let deleteSession {
            self.deleteSessionImpl = { target in
                guard target.agentID == nil else { throw OpenClawChatTransportSendError.notDispatched }
                try await deleteSession(target.sessionKey)
            }
        } else {
            self.deleteSessionImpl = nil
        }
    }

    /// The caller binds requests to its captured connection. Resolve targets at
    /// invocation time because transport copies can share mutable agent routing.
    public init(
        sessionTarget: @escaping @Sendable (String) -> OpenClawChatSessionTarget,
        unreadAckContract: Bool?,
        allowPinWrites: Bool = true,
        receivesPatchReceipts: Bool = false,
        request: @escaping @Sendable (OpenClawChatGatewayRequest) async throws -> Data)
    {
        self.patchSessionImpl = { requested, id, unreadAt, label, category, color, pinned, archived, snooze, unread in
            guard pinned == nil || allowPinWrites else { throw OpenClawPersonalPinError.unsupportedGateway }
            guard unread != false || unreadAckContract != nil else {
                throw OpenClawChatTransportSendError.notDispatched
            }
            let target = requested.agentID == nil ? sessionTarget(requested.sessionKey) : requested
            let data = try await request(OpenClawChatGatewayRequests.patchSession(
                sessionKey: target.sessionKey,
                agentID: target.agentID,
                expectedSessionID: id,
                label: label,
                category: category,
                color: color,
                pinned: pinned,
                archived: archived,
                snoozedUntil: snooze,
                unreadPatch: .routed(
                    unread: unread,
                    expectedMarkedUnreadAt: unreadAt,
                    supportsReadContract: unreadAckContract == true)))
            guard receivesPatchReceipts else { return nil }
            var receipt = try JSONDecoder().decode(OpenClawChatSessionPatchReceipt.self, from: data)
            receipt.agentID = OpenClawChatSessionKey.agentID(from: target.sessionKey) ?? target.agentID
            return receipt
        }
        self.deleteSessionImpl = { requested in
            let target = requested.agentID == nil ? sessionTarget(requested.sessionKey) : requested
            _ = try await request(OpenClawChatGatewayRequests.deleteSession(
                sessionKey: target.sessionKey,
                agentID: target.agentID))
        }
    }

    @discardableResult
    public func patchSession(
        key: String,
        agentID: String? = nil,
        expectedSessionID: String? = nil,
        expectedMarkedUnreadAt: Double?? = nil,
        label: String?? = nil,
        category: String?? = nil,
        color: String?? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        snoozedUntil: OpenClawChatSnoozePatch? = nil,
        unread: Bool? = nil) async throws -> OpenClawChatSessionPatchReceipt?
    {
        try await self.patchSessionImpl(
            OpenClawChatSessionTarget(sessionKey: key, agentID: agentID),
            expectedSessionID,
            expectedMarkedUnreadAt,
            label,
            category,
            color,
            pinned,
            archived,
            snoozedUntil,
            unread)
    }

    public func deleteSession(key: String, agentID: String? = nil) async throws {
        guard let deleteSessionImpl else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        try await deleteSessionImpl(OpenClawChatSessionTarget(sessionKey: key, agentID: agentID))
    }
}

/// One physical gateway connection captured while a group catalog is shown.
/// Group replacement submits the complete catalog, so list and mutations must
/// never retarget independently when the selected gateway changes.
public struct OpenClawChatSessionGroupsRouteLease: Sendable {
    public typealias ListGroups = @Sendable () async throws -> OpenClawChatSessionGroupsResponse?
    public typealias PutGroups = @Sendable ([String]) async throws -> OpenClawChatSessionGroupsMutationResponse
    public typealias RenameGroup = @Sendable (String, String) async throws -> OpenClawChatSessionGroupsMutationResponse
    public typealias DeleteGroup = @Sendable (String) async throws -> OpenClawChatSessionGroupsMutationResponse

    public let listGroups: ListGroups
    public let putGroups: PutGroups
    public let renameGroup: RenameGroup
    public let deleteGroup: DeleteGroup

    public init(
        listGroups: @escaping ListGroups,
        putGroups: @escaping PutGroups,
        renameGroup: @escaping RenameGroup,
        deleteGroup: @escaping DeleteGroup)
    {
        self.listGroups = listGroups
        self.putGroups = putGroups
        self.renameGroup = renameGroup
        self.deleteGroup = deleteGroup
    }
}

/// One physical gateway connection captured while new-session options are
/// shown. Agent capabilities and the resulting create request share the route.
public struct OpenClawChatNewSessionRouteLease: Sendable {
    public typealias LoadAgents = @Sendable (@escaping OpenClawChatAgentCatalogUpdate) async throws -> Void
    public typealias CreateSession = @Sendable (
        _ key: String,
        _ label: String?,
        _ agentID: String?,
        _ parentSessionKey: String?,
        _ worktree: Bool?,
        _ worktreeBaseRef: String?) async throws -> OpenClawChatCreateSessionResponse

    public let loadAgents: LoadAgents
    private let createSessionImpl: CreateSession

    public init(
        loadAgents: @escaping LoadAgents,
        createSession: @escaping CreateSession)
    {
        self.loadAgents = loadAgents
        self.createSessionImpl = createSession
    }

    public func createSession(
        key: String,
        label: String?,
        agentID: String?,
        parentSessionKey: String?,
        worktree: Bool?,
        worktreeBaseRef: String?) async throws -> OpenClawChatCreateSessionResponse
    {
        try await self.createSessionImpl(
            key,
            label,
            agentID,
            parentSessionKey,
            worktree,
            worktreeBaseRef)
    }
}

/// The transport rejected a send before it reached its request channel. This
/// is the only failure class safe for automatic outbox retry.
public enum OpenClawChatTransportSendError: Error, Sendable {
    case notDispatched
}

struct OpenClawChatQueueModeUnsupportedError: LocalizedError, Sendable {
    var errorDescription: String? {
        String(localized: "This connection can’t send with Steer or Queue. Send normally or reconnect.")
    }
}

public enum OpenClawChatProgressCardError: LocalizedError, Sendable {
    case ownerScopeUnavailable

    public var errorDescription: String? {
        OpenClawChatTransportUpgradeMessage.progressCardAgentScope
    }
}

public enum OpenClawChatTransportUpgradeMessage {
    public static let progressCardAgentScope =
        String(localized: "Update OpenClaw to see plans for this agent.")
    public static let routingContract = String(
        localized: "Update OpenClaw before sending queued messages.")
}

public enum OpenClawChatRunTerminalState: Sendable, Equatable {
    case completed
    case failed(message: String)
}

public enum OpenClawChatRunObservation: Sendable, Equatable {
    case terminal(OpenClawChatRunTerminalState)
    /// The run answered a `/btw` question; the text is never saved to history.
    case sideReply(String)
    case checkAgain
    case unavailable

    public static func fromWaitResponse(
        status: String?,
        endedAt: Double? = nil,
        error: String? = nil,
        stopReason: String? = nil,
        livenessState: String? = nil,
        yielded: Bool? = nil,
        pendingError: Bool? = nil,
        timeoutPhase: String? = nil,
        providerStarted: Bool? = nil,
        aborted: Bool? = nil) -> Self
    {
        let status = Self.normalized(status)
        if status == "pending" {
            return .checkAgain
        }
        if ["ok", "completed", "success", "succeeded"].contains(status) {
            return .terminal(.completed)
        }
        if [
            "error", "failed", "aborted", "cancelled", "canceled", "killed", "timed_out",
        ].contains(status) {
            return .terminal(.failed(message: Self.failureMessage(
                status: status,
                error: error,
                stopReason: stopReason,
                aborted: aborted)))
        }
        guard status == "timeout" else { return .unavailable }
        guard pendingError != true else { return .checkAgain }

        let timeoutPhase = Self.normalized(timeoutPhase)
        let stopReason = Self.normalized(stopReason)
        let terminalTimeout = ["preflight", "provider", "post_turn"].contains(timeoutPhase) ||
            endedAt != nil ||
            !Self.normalized(error).isEmpty ||
            !stopReason.isEmpty ||
            !Self.normalized(livenessState).isEmpty ||
            yielded == true ||
            aborted == true ||
            (providerStarted == true && timeoutPhase != "queue" && timeoutPhase != "gateway_draining")
        return terminalTimeout
            ? .terminal(.failed(message: Self.failureMessage(
                status: status,
                error: error,
                stopReason: stopReason,
                aborted: aborted)))
            : .checkAgain
    }

    private static func normalized(_ value: String?) -> String {
        (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func failureMessage(
        status: String,
        error: String?,
        stopReason: String?,
        aborted: Bool?) -> String
    {
        if let error = error?.trimmingCharacters(in: .whitespacesAndNewlines), !error.isEmpty {
            return error
        }
        let stopReason = Self.normalized(stopReason)
        if aborted == true || status == "aborted" || stopReason == "aborted" {
            return "Run aborted"
        }
        if ["cancelled", "canceled", "killed"].contains(status) ||
            ["cancelled", "canceled", "killed", "restart", "rpc", "stop", "user"].contains(stopReason)
        {
            return "Run cancelled"
        }
        if status == "timeout" || status == "timed_out" ||
            stopReason == "timeout" || stopReason == "timed_out"
        {
            return "Run timed out"
        }
        return "Chat failed"
    }
}

public struct OpenClawChatMetadataCapabilities: Codable, Sendable, Equatable {
    public let swarmEnabled: Bool

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.swarmEnabled = if container.contains(.swarmEnabled) {
            try container.decode(Bool.self, forKey: .swarmEnabled)
        } else {
            false
        }
    }
}

public struct OpenClawChatModelSelectionPolicy: Codable, Sendable, Equatable {
    public let restricted: Bool
    public let defaultModel: String?
}

public struct OpenClawChatModelCatalogSnapshot: Sendable, Equatable {
    public let choices: [OpenClawChatModelChoice]
    public let availabilityIsSessionScoped: Bool
    public let refreshFailed: Bool
    public let modelSelectionPolicy: OpenClawChatModelSelectionPolicy?

    public init(
        choices: [OpenClawChatModelChoice],
        availabilityIsSessionScoped: Bool,
        refreshFailed: Bool = false,
        modelSelectionPolicy: OpenClawChatModelSelectionPolicy? = nil)
    {
        self.choices = choices
        self.availabilityIsSessionScoped = availabilityIsSessionScoped
        self.refreshFailed = refreshFailed
        self.modelSelectionPolicy = modelSelectionPolicy
    }
}

public enum OpenClawChatMediaKind: String, Sendable {
    case image
    case audio
    case video
    case file

    public var maximumDownloadBytes: Int {
        switch self {
        case .image: 12 * 1024 * 1024
        case .audio, .video: 16 * 1024 * 1024
        case .file: 100 * 1024 * 1024 // Gateway document limit (media-core/constants).
        }
    }

    public var acceptHeader: String {
        self == .file ? "*/*" : "\(rawValue)/*"
    }

    public func acceptsMIMEType(_ mimeType: String) -> Bool {
        // Files are exported, never rendered. The Gateway owns document admission.
        self == .file ? !mimeType.isEmpty : mimeType.hasPrefix("\(rawValue)/")
    }

    public func acceptsManagedArtifactID(_ artifactID: String) -> Bool {
        let normalized = artifactID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return switch self {
        case .image:
            normalized.hasPrefix("artifact_managed_image_")
        case .audio, .video, .file:
            normalized.hasPrefix("artifact_managed_media_")
        }
    }
}

public struct OpenClawChatMediaData: Sendable {
    public let data: Data
    public let mimeType: String
    public let etag: String?

    public init(data: Data, mimeType: String, etag: String? = nil) {
        self.data = data
        self.mimeType = mimeType
        self.etag = etag
    }
}

public struct OpenClawChatMediaStream: Sendable {
    public let url: URL
    public let mimeType: String?
    public let sizeBytes: Int?

    public init(url: URL, mimeType: String? = nil, sizeBytes: Int? = nil) {
        self.url = url
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
    }
}

public enum OpenClawChatLoadedMedia: Sendable {
    case data(OpenClawChatMediaData)
    case stream(OpenClawChatMediaStream)
    case preparing
}

/// One physical Gateway route for Swarm capability discovery and child paging.
/// All pages use the captured route so a reconnect cannot combine two servers.
public struct OpenClawChatSwarmRouteLease: Sendable {
    public typealias IsEnabled = @Sendable (_ sessionKey: String) async throws -> Bool
    public typealias ListChildSessions = @Sendable (_ parentKey: String) async throws -> OpenClawChatChildSessionsResult

    public let isEnabled: IsEnabled
    public let listChildSessions: ListChildSessions

    public init(
        isEnabled: @escaping IsEnabled,
        listChildSessions: @escaping ListChildSessions)
    {
        self.isEnabled = isEnabled
        self.listChildSessions = listChildSessions
    }
}

public typealias OpenClawChatOpeningPage = @Sendable () async -> OpenClawChatHistoryPayload?

public protocol OpenClawChatTransport: Sendable {
    /// A fixed agent fallback sharing the same Gateway connection and route guards.
    func scoped(toAgentID agentID: String) -> (any OpenClawChatTransport)?
    func createSession(
        key: String,
        label: String?,
        parentSessionKey: String?,
        worktree: Bool?) async throws -> OpenClawChatCreateSessionResponse
    func createSession(
        key: String,
        label: String?,
        agentID: String?,
        parentSessionKey: String?,
        worktree: Bool?,
        worktreeBaseRef: String?) async throws -> OpenClawChatCreateSessionResponse

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload
    func requestHistory(sessionKey: String, cursor: String) async throws -> OpenClawChatHistoryPayload
    func requestHistory(sessionKey: String, cursor: String?, inputRunIDs: [String]) async throws
        -> OpenClawChatHistoryPayload
    /// Tri-state hello-catalog negotiation: true/false when the connected
    /// gateway's advertised method set answers, nil when no catalog is known
    /// (disconnected, pre-catalog gateway, or non-gateway transport).
    func gatewayAdvertisesMethod(_ method: String) async -> Bool?
    func attachmentLimits() async -> GatewayAttachmentLimits?
    func fetchProgressCard(sessionKey: String, agentID: String?) async throws -> ProgressCard?
    func clearProgressCard(sessionKey: String, agentID: String?, expectedRevision: Int) async throws
    func refreshProgressCard(
        sessionKey: String,
        agentID: String?,
        idempotencyKey: String) async throws -> OpenClawChatProgressCardRefreshResult
    func acquireReactionsRouteLease() async -> OpenClawChatReactionsRouteLease?
    func acquireCollaborationRouteLease() async -> OpenClawChatCollaborationRouteLease?
    /// Tells the Gateway which chat this presentation shows, so other people see you in it.
    /// Nil when it no longer shows one. Presentations of one connection share a declaration.
    func setViewedSession(_ target: OpenClawChatSessionTarget?, owner: UUID) async
    func requestFullMessage(sessionKey: String, messageID: String) async throws -> OpenClawChatMessage?
    func listModels(agentID: String?) async throws -> [OpenClawChatModelChoice]
    func acquireModelSignInContext(agentID: String?) async -> OpenClawChatModelSignInContext?
    func loadModelCatalog(
        sessionKey: String,
        agentID: String?) async throws -> OpenClawChatModelCatalogSnapshot
    var supportsComposerCapabilities: Bool { get }
    func loadComposerCapabilityCatalog(
        sessionKey: String,
        agentID: String?,
        isLocalDraft: Bool) async -> OpenClawChatComposerCapabilityCatalog
    func isSwarmEnabled(sessionKey: String) async throws -> Bool
    var supportsSlashCommandCatalog: Bool { get }
    func listCommands(sessionKey: String) async throws -> [OpenClawChatCommandChoice]
    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    func sendMessage(
        sessionKey: String,
        agentID: String?,
        expectedSessionRoutingContract: String?,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    func sendMessage(
        sessionKey: String,
        target: OpenClawChatSendTarget,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse

    /// Captures the current route for a durable outbox flush. Implementations
    /// backed by a mutable gateway must override this with route-checked calls.
    func acquireOutboxRouteLease() async -> OpenClawChatTransportRouteLeaseResult
    func supportsLocalOutboxCapture() async -> Bool
    /// Whether the current Gateway refuses a queued message whose last read entry left the chat.
    /// Nil means the route is not available.
    func gatewayChecksExpectedLeaf() async -> Bool?
    var outboxRequiresSessionRoutingContract: Bool { get }

    func abortRun(sessionKey: String, runId: String) async throws
    func listSessions(
        limit: Int?,
        search: String?,
        archived: Bool) async throws -> OpenClawChatSessionsListResponse
    func listSessions(
        limit: Int?,
        search: String?,
        archived: Bool,
        agentID: String?) async throws -> OpenClawChatSessionsListResponse
    func listChildSessions(parentKey: String) async throws -> OpenClawChatChildSessionsResult
    /// Watches these sessions' PRs on this connection, replacing the set it watched before. Nil: this
    /// transport has no PR feed. Snapshots arrive as `.sessionPullRequestsChanged`.
    func watchSessionPullRequests(sessionKeys: [String]) async throws -> Bool?
    func acquireSwarmRouteLease() async -> OpenClawChatSwarmRouteLease?
    func loadAgents(onUpdate: @escaping OpenClawChatAgentCatalogUpdate) async throws
    func loadModelFavorites(agentID: String?) async throws -> [String]?
    func updateModelFavorites(
        agentID: String?,
        change: @escaping ChatModelFavorites.Change) async throws -> [String]?
    func acquireNewSessionRouteLease() async -> OpenClawChatNewSessionRouteLease?
    func listSessionGroups() async throws -> OpenClawChatSessionGroupsResponse?
    func putSessionGroups(names: [String]) async throws -> OpenClawChatSessionGroupsMutationResponse
    func renameSessionGroup(name: String, to: String) async throws -> OpenClawChatSessionGroupsMutationResponse
    func deleteSessionGroup(name: String) async throws -> OpenClawChatSessionGroupsMutationResponse
    func acquireSessionGroupsRouteLease() async -> OpenClawChatSessionGroupsRouteLease?
    // Keep optional patch fields aligned with the writer; protocol requirements cannot declare their defaults.
    // swiftlint:disable:next function_parameter_count
    func patchSession(
        key: String,
        expectedSessionID: String?,
        label: String??,
        category: String??,
        color: String??,
        pinned: Bool?,
        archived: Bool?,
        unread: Bool?) async throws
    func acquireSessionMutationRouteLease() async -> OpenClawChatSessionMutationRouteLease?
    func deleteSession(key: String) async throws
    func forkSession(parentKey: String) async throws -> String
    func forkSession(parentKey: String, fromLastCompleted: Bool) async throws -> String
    func forkSession(parentKey: String, fromLastCompleted: Bool, agentID: String?) async throws -> String
    func rewindSession(sessionKey: String, entryId: String) async throws -> OpenClawChatRewindResponse
    func forkSessionAtMessage(
        sessionKey: String,
        entryId: String) async throws -> OpenClawChatForkAtMessageResponse
    func listSessionBranches(
        sessionKey: String,
        agentID: String?) async throws -> OpenClawChatSessionBranchesResponse
    func switchSessionBranch(sessionKey: String, agentID: String?, leafEntryId: String) async throws
    func setSessionModel(sessionKey: String, model: String?) async throws
    func patchSessionModel(
        sessionKey: String,
        agentID: String?,
        model: String?) async throws -> OpenClawChatModelPatchResult?
    func setSessionThinking(sessionKey: String, thinkingLevel: String) async throws
    func patchSessionSettings(
        sessionKey: String,
        agentID: String?,
        patch: OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?
    /// Mutable gateway transports must capture the physical connection here;
    /// queued settings work must never resolve its route after waiting.
    func acquireSessionSettingsRouteLease() async -> OpenClawChatSessionSettingsRouteLease?

    func requestHealth(timeoutMs: Int) async throws -> Bool
    func listQuestions() async throws -> [QuestionRecord]
    func getQuestion(id: String) async throws -> QuestionRecord
    func resolveQuestion(
        id: String,
        answers: [String: [String]],
        secretStoreAllowedHosts: [String]?) async throws -> QuestionAnswers
    func cancelQuestion(id: String) async throws
    func waitForRunCompletion(runId: String, timeoutMs: Int) async -> OpenClawChatRunObservation
    func events() -> AsyncStream<OpenClawChatTransportEvent>
    func resolveInlineWidgetResource(
        path: String,
        replacing failedResource: OpenClawChatWidgetResource?) async -> OpenClawChatWidgetResource?
    func resolveInlineWidgetURL(path: String, replacing failedURL: URL?) async -> URL?
    func loadMediaArtifact(
        sessionKey: String,
        artifactId: String,
        kind: OpenClawChatMediaKind,
        playback: OpenClawChatPlaybackMode?) async throws -> OpenClawChatLoadedMedia?

    /// A bounded transcript preview. Never fall back to the original for this request.
    func loadImageThumbnail(sessionKey: String, artifactId: String) async throws -> OpenClawChatMediaData?

    func loadSourceContext() async -> OpenClawChatSourceContext?
    func loadEmbedScriptsPermission() async -> Bool
    func loadSourceFavicon(host: String) async -> CGImage?
    func loadProfileAvatar(id: String, revision: String) async -> CGImage?
    #if os(iOS)
    func loadMCPPluginIcons(serverNames: [String]) async -> [String: Data]
    #endif

    func releaseActiveSessionSubscription() async
    func setActiveSessionKey(_ sessionKey: String) async throws
    func subscribeWithOpeningPage(sessionKey: String) async throws -> OpenClawChatOpeningPage?
    func subscribeWithOpeningPage(sessionKey: String, cursor: String?) async throws -> OpenClawChatOpeningPage?
    func subscriptionCanReturnHistory(sessionKey: String) async -> Bool
    func hasLiveConnection() async -> Bool?
    func resetSession(sessionKey: String) async throws
    func compactSession(sessionKey: String) async throws
}

extension OpenClawChatTransport {
    public func requestHistory(sessionKey: String, cursor: String?, inputRunIDs _: [String]) async throws
        -> OpenClawChatHistoryPayload
    {
        if let cursor { return try await self.requestHistory(sessionKey: sessionKey, cursor: cursor) }
        return try await self.requestHistory(sessionKey: sessionKey)
    }

    public func requestHistory(sessionKey: String, cursor _: String) async throws -> OpenClawChatHistoryPayload {
        try await self.requestHistory(sessionKey: sessionKey)
    }

    private static func unsupportedOperation(_ description: String) -> NSError {
        NSError(
            domain: "OpenClawChatTransport",
            code: 0,
            userInfo: [NSLocalizedDescriptionKey: description])
    }

    public func loadSourceContext() async -> OpenClawChatSourceContext? {
        nil
    }

    public func loadEmbedScriptsPermission() async -> Bool {
        false
    }

    public func loadProfileAvatar(id _: String, revision _: String) async -> CGImage? {
        nil
    }

    public func loadSourceFavicon(host _: String) async -> CGImage? {
        nil
    }

    #if os(iOS)
    public func loadMCPPluginIcons(serverNames _: [String]) async -> [String: Data] {
        [:]
    }
    #endif

    public func scoped(toAgentID _: String) -> (any OpenClawChatTransport)? {
        nil
    }

    public var supportsComposerCapabilities: Bool {
        false
    }

    public func loadComposerCapabilityCatalog(
        sessionKey _: String,
        agentID _: String?,
        isLocalDraft _: Bool) async -> OpenClawChatComposerCapabilityCatalog
    {
        OpenClawChatComposerCapabilityCatalog()
    }

    public func gatewayAdvertisesMethod(_: String) async -> Bool? {
        nil
    }

    public func attachmentLimits() async -> GatewayAttachmentLimits? {
        nil
    }

    public func fetchProgressCard(sessionKey _: String, agentID _: String?) async throws -> ProgressCard? {
        nil
    }

    public func clearProgressCard(sessionKey _: String, agentID _: String?, expectedRevision _: Int) async throws {
        throw CancellationError()
    }

    public func refreshProgressCard(
        sessionKey _: String,
        agentID _: String?,
        idempotencyKey _: String) async throws -> OpenClawChatProgressCardRefreshResult
    {
        throw CancellationError()
    }

    public func acquireReactionsRouteLease() async -> OpenClawChatReactionsRouteLease? {
        nil
    }

    public func acquireCollaborationRouteLease() async -> OpenClawChatCollaborationRouteLease? {
        nil
    }

    public func setViewedSession(_: OpenClawChatSessionTarget?, owner _: UUID) async {}

    public func loadImageThumbnail(sessionKey _: String, artifactId _: String) async throws -> OpenClawChatMediaData? {
        nil
    }

    public func loadMediaArtifact(
        sessionKey _: String,
        artifactId _: String,
        kind _: OpenClawChatMediaKind,
        playback _: OpenClawChatPlaybackMode?) async throws -> OpenClawChatLoadedMedia?
    {
        nil
    }

    public func isSwarmEnabled(sessionKey _: String) async throws -> Bool {
        false
    }

    public func acquireSwarmRouteLease() async -> OpenClawChatSwarmRouteLease? {
        OpenClawChatSwarmRouteLease(
            isEnabled: self.isSwarmEnabled,
            listChildSessions: self.listChildSessions)
    }

    public func listQuestions() async throws -> [QuestionRecord] {
        []
    }

    public func getQuestion(id _: String) async throws -> QuestionRecord {
        throw Self.unsupportedOperation("question.get not supported by this transport")
    }

    public func resolveQuestion(
        id _: String,
        answers _: [String: [String]],
        secretStoreAllowedHosts _: [String]?) async throws -> QuestionAnswers
    {
        throw Self.unsupportedOperation("question.resolve not supported by this transport")
    }

    public func cancelQuestion(id _: String) async throws {
        throw Self.unsupportedOperation("question.resolve cancellation not supported by this transport")
    }

    public func requestFullMessage(sessionKey _: String, messageID _: String) async throws -> OpenClawChatMessage? {
        nil
    }

    public func resolveInlineWidgetResource(
        path: String,
        replacing failedResource: OpenClawChatWidgetResource?) async -> OpenClawChatWidgetResource?
    {
        guard let url = await resolveInlineWidgetURL(path: path, replacing: failedResource?.url) else { return nil }
        return OpenClawChatWidgetResource(url: url)
    }

    public func resolveInlineWidgetURL(path _: String, replacing _: URL?) async -> URL? {
        nil
    }

    public var outboxRequiresSessionRoutingContract: Bool {
        false
    }

    public func gatewayChecksExpectedLeaf() async -> Bool? {
        false
    }

    public func supportsLocalOutboxCapture() async -> Bool {
        false
    }

    public func acquireOutboxRouteLease() async -> OpenClawChatTransportRouteLeaseResult {
        .available(OpenClawChatTransportRouteLease(
            sendTargetedMessage: { sessionKey, target, message, thinking, idempotencyKey, attachments in
                try await self.sendMessage(
                    sessionKey: sessionKey,
                    target: target,
                    message: message,
                    thinking: thinking,
                    idempotencyKey: idempotencyKey,
                    attachments: attachments)
            },
            requestHistoryWithReceipts: { sessionKey, _, cursor, runIDs in
                try await self.requestHistory(sessionKey: sessionKey, cursor: cursor, inputRunIDs: runIDs)
            }))
    }

    public func acquireSessionSettingsRouteLease() async -> OpenClawChatSessionSettingsRouteLease? {
        OpenClawChatSessionSettingsRouteLease(patchSessionSettings: self.patchSessionSettings)
    }

    public func acquireSessionMutationRouteLease() async -> OpenClawChatSessionMutationRouteLease? {
        OpenClawChatSessionMutationRouteLease(
            patchSession: { key, expectedSessionID, _, label, category, color, pinned, archived, unread in
                try await self.patchSession(
                    key: key,
                    expectedSessionID: expectedSessionID,
                    label: label,
                    category: category,
                    color: color,
                    pinned: pinned,
                    archived: archived,
                    unread: unread)
            },
            deleteSession: self.deleteSession)
    }

    public func acquireSessionGroupsRouteLease() async -> OpenClawChatSessionGroupsRouteLease? {
        OpenClawChatSessionGroupsRouteLease(
            listGroups: self.listSessionGroups,
            putGroups: self.putSessionGroups,
            renameGroup: self.renameSessionGroup,
            deleteGroup: self.deleteSessionGroup)
    }

    public func acquireNewSessionRouteLease() async -> OpenClawChatNewSessionRouteLease? {
        OpenClawChatNewSessionRouteLease(
            loadAgents: self.loadAgents,
            createSession: self.createSession)
    }

    public func sendMessage(
        sessionKey: String,
        agentID _: String?,
        expectedSessionRoutingContract _: String?,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        try await self.sendMessage(
            sessionKey: sessionKey,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }

    public func sendMessage(
        sessionKey: String,
        target: OpenClawChatSendTarget,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        guard target.queueMode == nil else { throw OpenClawChatQueueModeUnsupportedError() }
        return try await self.sendMessage(
            sessionKey: sessionKey,
            agentID: target.agentID,
            expectedSessionRoutingContract: target.expectedSessionRoutingContract,
            message: message,
            thinking: thinking,
            idempotencyKey: idempotencyKey,
            attachments: attachments)
    }

    public func createSession(
        key _: String,
        label _: String?,
        parentSessionKey _: String?,
        worktree _: Bool?) async throws -> OpenClawChatCreateSessionResponse
    {
        throw Self.unsupportedOperation("sessions.create not supported by this transport")
    }

    public func createSession(
        key: String,
        label: String?,
        agentID: String?,
        parentSessionKey: String?,
        worktree: Bool?,
        worktreeBaseRef: String?) async throws -> OpenClawChatCreateSessionResponse
    {
        // Fail closed: a transport on this default cannot honor agent/base-ref
        // selection; delegating would report success while creating the wrong session.
        guard agentID == nil, worktreeBaseRef == nil else {
            throw Self.unsupportedOperation("sessions.create agent/base-ref options not supported by this transport")
        }
        return try await self.createSession(
            key: key,
            label: label,
            parentSessionKey: parentSessionKey,
            worktree: worktree)
    }

    public func subscribeWithOpeningPage(sessionKey: String) async throws -> OpenClawChatOpeningPage? {
        try await self.setActiveSessionKey(sessionKey)
        return nil
    }

    public func subscribeWithOpeningPage(
        sessionKey: String,
        cursor: String?) async throws -> OpenClawChatOpeningPage?
    {
        guard cursor != nil else { return try await self.subscribeWithOpeningPage(sessionKey: sessionKey) }
        try await self.setActiveSessionKey(sessionKey)
        return nil
    }

    public func subscriptionCanReturnHistory(sessionKey _: String) async -> Bool {
        false
    }

    public func setActiveSessionKey(_: String) async throws {}

    public func hasLiveConnection() async -> Bool? {
        nil
    }

    public func releaseActiveSessionSubscription() async {}

    public func waitForRunCompletion(runId _: String, timeoutMs _: Int) async -> OpenClawChatRunObservation {
        .unavailable
    }

    public func resetSession(sessionKey _: String) async throws {
        throw Self.unsupportedOperation("sessions.reset not supported by this transport")
    }

    public func compactSession(sessionKey _: String) async throws {
        throw Self.unsupportedOperation("sessions.compact not supported by this transport")
    }

    public func abortRun(sessionKey _: String, runId _: String) async throws {
        throw Self.unsupportedOperation("chat.abort not supported by this transport")
    }

    public func listSessions(
        limit _: Int?,
        search _: String?,
        archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        throw Self.unsupportedOperation("sessions.list not supported by this transport")
    }

    public func watchSessionPullRequests(sessionKeys _: [String]) async throws -> Bool? {
        nil
    }

    public func listChildSessions(parentKey _: String) async throws -> OpenClawChatChildSessionsResult {
        OpenClawChatChildSessionsResult(rows: [], isComplete: true)
    }

    /// Existing custom transports retain their own roster scope until they adopt explicit agent routing.
    public func listSessions(
        limit: Int?,
        search: String?,
        archived: Bool,
        agentID _: String?) async throws -> OpenClawChatSessionsListResponse
    {
        try await self.listSessions(limit: limit, search: search, archived: archived)
    }

    /// Convenience for callers that only select archive state. Transports must
    /// implement the canonical `listSessions(limit:search:archived:)`
    /// requirement; same-name methods on a conformer are shadowed by this
    /// sugar and never called through the protocol.
    public func listSessions(limit: Int?, archived: Bool) async throws -> OpenClawChatSessionsListResponse {
        try await self.listSessions(limit: limit, search: nil, archived: archived)
    }

    public func loadAgents(onUpdate: @escaping OpenClawChatAgentCatalogUpdate) async throws {
        await onUpdate(nil)
    }

    public func listSessionGroups() async throws -> OpenClawChatSessionGroupsResponse? {
        nil
    }

    public func putSessionGroups(names _: [String]) async throws -> OpenClawChatSessionGroupsMutationResponse {
        throw Self.unsupportedOperation("sessions.groups.put not supported by this transport")
    }

    public func renameSessionGroup(
        name _: String,
        to _: String) async throws -> OpenClawChatSessionGroupsMutationResponse
    {
        throw Self.unsupportedOperation("sessions.groups.rename not supported by this transport")
    }

    public func deleteSessionGroup(name _: String) async throws -> OpenClawChatSessionGroupsMutationResponse {
        throw Self.unsupportedOperation("sessions.groups.delete not supported by this transport")
    }

    // No parameter defaults: a call that omits a patch field must fail to compile instead of
    // silently binding here (past the conforming witness) when the requirement gains a field.
    // swiftlint:disable:next function_parameter_count
    public func patchSession(
        key _: String,
        expectedSessionID _: String?,
        label _: String??,
        category _: String??,
        color _: String??,
        pinned _: Bool?,
        archived _: Bool?,
        unread _: Bool?) async throws
    {
        throw Self.unsupportedOperation("sessions.patch not supported by this transport")
    }

    public func patchSession(
        key: String,
        expectedSessionID: String? = nil,
        label: String?? = nil,
        category: String?? = nil,
        color: String?? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        snoozedUntil: OpenClawChatSnoozePatch?,
        unread: Bool? = nil) async throws
    {
        guard let lease = await self.acquireSessionMutationRouteLease() else {
            throw OpenClawChatTransportSendError.notDispatched
        }
        try await lease.patchSession(
            key: key,
            expectedSessionID: expectedSessionID,
            label: label,
            category: category,
            color: color,
            pinned: pinned,
            archived: archived,
            snoozedUntil: snoozedUntil,
            unread: unread)
    }

    public func deleteSession(key _: String) async throws {
        throw Self.unsupportedOperation("sessions.delete not supported by this transport")
    }

    public func forkSession(parentKey _: String) async throws -> String {
        throw Self.unsupportedOperation("sessions.create fork not supported by this transport")
    }

    public func forkSession(parentKey: String, fromLastCompleted _: Bool) async throws -> String {
        try await self.forkSession(parentKey: parentKey)
    }

    public func forkSession(parentKey: String, fromLastCompleted: Bool, agentID: String?) async throws -> String {
        guard agentID == nil else { throw OpenClawChatTransportSendError.notDispatched }
        return try await self.forkSession(parentKey: parentKey, fromLastCompleted: fromLastCompleted)
    }

    public func rewindSession(
        sessionKey _: String,
        entryId _: String) async throws -> OpenClawChatRewindResponse
    {
        throw Self.unsupportedOperation("sessions.rewind not supported by this transport")
    }

    public func forkSessionAtMessage(
        sessionKey _: String,
        entryId _: String) async throws -> OpenClawChatForkAtMessageResponse
    {
        throw Self.unsupportedOperation("sessions.fork not supported by this transport")
    }

    public func listSessionBranches(
        sessionKey _: String,
        agentID _: String?) async throws -> OpenClawChatSessionBranchesResponse
    {
        throw Self.unsupportedOperation("sessions.branches.list not supported by this transport")
    }

    public func switchSessionBranch(sessionKey _: String, agentID _: String?, leafEntryId _: String) async throws {
        throw Self.unsupportedOperation("sessions.branches.switch not supported by this transport")
    }

    public func listModels(agentID _: String?) async throws -> [OpenClawChatModelChoice] {
        throw Self.unsupportedOperation("models.list not supported by this transport")
    }

    public func acquireModelSignInContext(agentID _: String?) async -> OpenClawChatModelSignInContext? {
        nil
    }

    public func loadModelCatalog(
        sessionKey _: String,
        agentID: String?) async throws -> OpenClawChatModelCatalogSnapshot
    {
        let choices = try await self.listModels(agentID: agentID)
        return OpenClawChatModelCatalogSnapshot(
            choices: choices,
            availabilityIsSessionScoped: false)
    }

    public var supportsSlashCommandCatalog: Bool {
        false
    }

    public func listCommands(sessionKey _: String) async throws -> [OpenClawChatCommandChoice] {
        []
    }

    public func setSessionModel(sessionKey _: String, model _: String?) async throws {
        throw Self.unsupportedOperation("sessions.patch(model) not supported by this transport")
    }

    public func patchSessionModel(
        sessionKey: String,
        agentID _: String?,
        model: String?) async throws -> OpenClawChatModelPatchResult?
    {
        try await self.setSessionModel(sessionKey: sessionKey, model: model)
        return nil
    }

    public func setSessionThinking(sessionKey _: String, thinkingLevel _: String) async throws {
        throw Self.unsupportedOperation("sessions.patch(thinkingLevel) not supported by this transport")
    }

    public func patchSessionSettings(
        sessionKey: String,
        agentID: String?,
        patch: OpenClawChatSessionSettingsPatch) async throws -> OpenClawChatModelPatchResult?
    {
        var result: OpenClawChatModelPatchResult?
        if let model = patch.model {
            result = try await self.patchSessionModel(
                sessionKey: sessionKey,
                agentID: agentID,
                model: model)
        }
        if let thinkingLevelUpdate = patch.thinkingLevel {
            guard let thinkingLevel = thinkingLevelUpdate else {
                throw Self.unsupportedOperation("sessions.patch(thinkingLevel=null) not supported by this transport")
            }
            try await self.setSessionThinking(
                sessionKey: sessionKey,
                thinkingLevel: thinkingLevel)
            result = OpenClawChatModelPatchResult(
                key: result?.key ?? sessionKey,
                modelProvider: result?.modelProvider,
                model: result?.model,
                thinkingLevel: thinkingLevel,
                thinkingLevels: result?.thinkingLevels)
        }
        return result
    }
}

public enum OpenClawChatSessionRoutingContract {
    public static let changedErrorReason = "session-routing-changed"

    public struct Components: Equatable, Sendable {
        public let scope: String
        public let mainKey: String
        public let defaultAgentID: String
    }

    /// Live sends may proceed before routing identity is available. Queued
    /// replay acquires a separate route lease and never uses a nil contract.
    public static func expectedValue(
        _ contract: String?,
        serverSupportsGuard: Bool) -> String?
    {
        guard serverSupportsGuard else { return nil }
        return contract?.trimmedNonEmpty?.lowercased()
    }

    public static func make(
        scope: String?,
        mainKey: String?,
        defaultAgentID: String?) -> String?
    {
        let normalizedScope = scope?.trimmedNonEmpty?.lowercased()
        let normalizedMainKey = mainKey?.trimmedNonEmpty?.lowercased()
        let normalizedDefaultAgentID = defaultAgentID?.trimmedNonEmpty?.lowercased()
        guard let normalizedScope, let normalizedMainKey, let normalizedDefaultAgentID else { return nil }
        return "\(normalizedScope)|\(normalizedMainKey)|\(normalizedDefaultAgentID)"
    }

    /// Scope and agent ids cannot contain `|`; parse from both ends so an
    /// older custom main key containing the delimiter still round-trips.
    public static func parse(_ contract: String?) -> Components? {
        guard let normalized = contract?.trimmedNonEmpty?.lowercased(),
              let firstSeparator = normalized.firstIndex(of: "|"),
              let lastSeparator = normalized.lastIndex(of: "|"),
              firstSeparator != lastSeparator
        else { return nil }
        let scope = String(normalized[..<firstSeparator])
        let mainKey = String(normalized[normalized.index(after: firstSeparator)..<lastSeparator])
        let defaultAgentID = String(normalized[normalized.index(after: lastSeparator)...])
        guard !scope.isEmpty, !mainKey.isEmpty, !defaultAgentID.isEmpty else { return nil }
        return Components(scope: scope, mainKey: mainKey, defaultAgentID: defaultAgentID)
    }
}

enum OpenClawChatSessionSettingsContract {
    static let changedErrorReason = "session-settings-changed"
}
