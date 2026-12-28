import Foundation
import OpenClawKit
import OpenClawProtocol

public enum OpenClawChatSessionKey {
    public static func matchesIncludingDefaultMainAlias(_ incoming: String, _ current: String) -> Bool {
        let incoming = self.comparisonKey(incoming)
        let current = self.comparisonKey(current)
        if incoming == current {
            return true
        }
        return (incoming == "agent:main:main" && current == "main") ||
            (incoming == "main" && current == "agent:main:main")
    }

    /// Match the Control UI's session-key comparison without folding opaque channel identifiers.
    public static func comparisonKey(_ key: String) -> String {
        let raw = key.trimmingCharacters(in: .whitespacesAndNewlines)
        var parts = raw.components(separatedBy: ":")
        var start = 0
        while parts.count - start >= 3, parts[start].lowercased() == "agent" {
            parts[start] = "agent"
            parts[start + 1] = parts[start + 1].lowercased()
            start += 2
        }
        while start < parts.count, parts[start].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            start += 1
        }
        guard start < parts.count else { return raw.lowercased() }
        let channel = parts[start].lowercased()
        if channel == "catalog" { return parts.joined(separator: ":") }
        guard start + 1 < parts.count else { return raw.lowercased() }
        let peer = parts[start + 1].lowercased()
        let matrix = channel == "matrix" && ["channel", "group"].contains(peer)
        guard matrix || (channel == "signal" && peer == "group") else { return raw.lowercased() }
        parts[start] = channel
        parts[start + 1] = peer
        if matrix {
            if let index = parts.indices.reversed().first(where: {
                $0 >= start + 2 && $0 < parts.count - 1 && parts[$0].lowercased() == "thread"
            }) { parts[index] = "thread" }
        } else if start + 2 < parts.count {
            parts[start + 2] = parts[start + 2].trimmingCharacters(in: .whitespacesAndNewlines)
            for index in (start + 3)..<parts.count {
                parts[index] = parts[index].lowercased()
            }
        }
        return parts.joined(separator: ":")
    }

    public static func agentID(from sessionKey: String?) -> String? {
        let parts = (sessionKey ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 3, parts[0].lowercased() == "agent" else { return nil }
        let agentID = String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines)
        return agentID.isEmpty ? nil : agentID
    }

    static func catalogSource(_ key: String) -> [Data]? {
        let parts = key.components(separatedBy: ":")
        if parts.first == "agent", parts.count < 2 || parts[1].isEmpty { return nil }
        let source = parts.first == "agent" ? Array(parts.dropFirst(2)) : parts
        guard source.count == 4, source[0] == "catalog" else { return nil }
        let decoded = source.dropFirst().compactMap { part -> Data? in
            guard let value = part.removingPercentEncoding, !value.isEmpty else { return nil }
            // Opaque IDs use exact bytes, without Swift String's canonical Unicode equivalence.
            return Data(value.utf8)
        }
        return decoded.count == 3 ? decoded : nil
    }
}

/// Canonical gateway payload mapping shared by the native Apple chat transports.
public enum OpenClawChatGatewayPayloadCodec {
    private enum SpeechError: LocalizedError {
        case emptyAudio

        var errorDescription: String? {
            "Gateway tts.speak returned empty audio"
        }
    }

    public static func decodeSpeechClip(_ data: Data) throws -> OpenClawChatSpeechClip {
        let response = try JSONDecoder().decode(TtsSpeakResult.self, from: data)
        guard let audioData = Data(base64Encoded: response.audiobase64), !audioData.isEmpty else {
            throw SpeechError.emptyAudio
        }
        return OpenClawChatSpeechClip(
            data: audioData,
            outputFormat: response.outputformat,
            mimeType: response.mimetype,
            fileExtension: response.fileextension)
    }

    public static func decodeReactionsList(_ data: Data) throws -> OpenClawChatReactionsListResult {
        struct Response: Decodable {
            let sessionId: String
            let reactions: [String: [OpenClawChatReactionSummary]]
        }
        let result = try JSONDecoder().decode(Response.self, from: data)
        return OpenClawChatReactionsListResult(sessionID: result.sessionId, reactions: result.reactions)
    }

    public static func decodeReactionsSet(_ data: Data) throws -> OpenClawChatReactionsSetResult {
        let result = try JSONDecoder().decode(SessionReactionsSetResult.self, from: data)
        return try OpenClawChatReactionsSetResult(
            messageID: result.messageid,
            reactions: result.reactions.map(self.reactionSummary))
    }

    private static func reactionSummary(_ summary: MessageReactionSummary) throws -> OpenClawChatReactionSummary {
        try OpenClawChatReactionSummary(
            emoji: summary.emoji,
            count: summary.count,
            identities: summary.identities.map {
                try GatewayPayloadDecoding.decode(AnyCodable($0), as: OpenClawChatReactionIdentity.self)
            })
    }

    private static func reactionEvent(_ event: SessionReactionEvent) throws -> OpenClawChatReactionEvent {
        try OpenClawChatReactionEvent(
            sessionKey: event.sessionkey,
            agentID: event.agentid,
            sessionID: event.sessionid,
            messageID: event.messageid,
            reactions: event.reactions.map(self.reactionSummary))
    }

    public static func decodeSessionsList(_ data: Data, agentID: String?) throws -> OpenClawChatSessionsListResponse {
        var decoded = try JSONDecoder().decode(OpenClawChatSessionsListResponse.self, from: data)
        decoded.sessions = decoded.sessions.map { row in
            var row = row
            row.agentId = OpenClawChatSessionKey.agentID(from: row.key) ?? row.agentId ?? agentID
            return row
        }
        return decoded
    }

    public static func decodeAgentsList(_ data: Data) throws -> OpenClawChatAgentsListResponse {
        let result = try JSONDecoder().decode(AgentsListResult.self, from: data)
        return OpenClawChatAgentsListResponse(
            defaultId: result.defaultid,
            agents: result.agents.filter(\.isSelectableAgent).map {
                OpenClawChatAgentChoice(
                    id: $0.id,
                    name: OpenClawChatAgentChoice.normalizedName($0.name)
                        ?? OpenClawChatAgentChoice.normalizedName($0.identity?["name"]?.value as? String),
                    emoji: OpenClawChatAgentChoice.textAvatar($0.identity?["emoji"]?.value as? String)
                        ?? OpenClawChatAgentChoice.textAvatar($0.identity?["avatar"]?.value as? String),
                    avatar: OpenClawChatAgentChoice.imageAvatar($0.identity?["avatarUrl"]?.value as? String)
                        ?? OpenClawChatAgentChoice.imageAvatar($0.identity?["avatar"]?.value as? String),
                    workspaceGit: $0.workspacegit,
                    workspace: $0.workspace)
            },
            sessionRoutingContract: OpenClawChatSessionRoutingContract.make(
                scope: result.scope.value as? String,
                mainKey: result.mainkey,
                defaultAgentID: result.defaultid))
    }

    public static func decodeProgressCard(_ data: Data, agentID: String?) throws -> ProgressCard? {
        let result = try JSONDecoder().decode(ProgressCardGetResult.self, from: data)
        guard !(result.card.value is NSNull) else { return nil }
        let card = try GatewayPayloadDecoding.decode(result.card, as: ProgressCard.self)
        if let agentID,
           OpenClawChatSessionKey.agentID(from: card.sessionkey)?.lowercased() != agentID.lowercased()
        {
            throw NSError(domain: "OpenClawChatTransport", code: 0, userInfo: [
                NSLocalizedDescriptionKey: "Progress card response belongs to another agent.",
            ])
        }
        return card
    }

    public static func decodeProgressCardRefresh(_ data: Data) throws -> OpenClawChatProgressCardRefreshResult {
        let result = try JSONDecoder().decode(OpenClawChatProgressCardRefreshResult.self, from: data)
        guard !result.runId.isEmpty, result.revision >= 1 else {
            throw DecodingError.dataCorrupted(.init(
                codingPath: [], debugDescription: "Progress refresh receipt was invalid"))
        }
        return result
    }

    public static func decodeQuestionAnswer(_ data: Data) throws -> QuestionAnswers {
        struct AnsweredQuestion: Decodable {
            enum Status: String, Decodable { case answered }
            let status: Status
            let answers: QuestionAnswers
        }
        return try JSONDecoder().decode(AnsweredQuestion.self, from: data).answers
    }

    public struct AgentWaitResponse: Decodable, Sendable {
        private struct Payload: Decodable, Sendable {
            struct BTW: Decodable, Sendable {
                let question: String?
            }

            let btw: BTW?
            let text: String?
            let isError: Bool?
        }

        private let runId: String?
        private let payloads: [Payload]?
        private let status: String?
        private let endedAt: Double?
        private let error: String?
        private let stopReason: String?
        private let livenessState: String?
        private let yielded: Bool?
        private let pendingError: Bool?
        private let timeoutPhase: String?
        private let providerStarted: Bool?
        private let aborted: Bool?

        public var observation: OpenClawChatRunObservation {
            if let runId, let side = self.sideReply(for: runId) { return .sideReply(side.text) }
            return .fromWaitResponse(
                status: self.status,
                endedAt: self.endedAt,
                error: self.error,
                stopReason: self.stopReason,
                livenessState: self.livenessState,
                yielded: self.yielded,
                pendingError: self.pendingError,
                timeoutPhase: self.timeoutPhase,
                providerStarted: self.providerStarted,
                aborted: self.aborted)
        }

        public func sideReply(for runID: String) -> (text: String, isError: Bool)? {
            guard self.status == "ok", self.runId?.utf8.elementsEqual(runID.utf8) == true,
                  let payload = self.payloads?.first(where: { $0.btw?.question?.trimmedNonEmpty != nil }),
                  let text = payload.text?.trimmedNonEmpty
            else { return nil }
            return (text, payload.isError == true)
        }
    }

    public static func decodeAgentWaitObservation(_ data: Data) throws -> OpenClawChatRunObservation {
        try JSONDecoder().decode(AgentWaitResponse.self, from: data).observation
    }

    public static func decodeModelChoices(_ data: Data) throws -> [OpenClawChatModelChoice] {
        let decoded = try JSONDecoder().decode(ModelsListResult.self, from: data)
        return try decoded.models.map(self.modelChoice)
    }

    public static func decodeModelCatalog(_ data: Data) throws -> OpenClawChatModelCatalogSnapshot {
        let decoded = try JSONDecoder().decode(ModelsListResult.self, from: data)
        return try OpenClawChatModelCatalogSnapshot(
            choices: decoded.models.map(self.modelChoice),
            availabilityIsSessionScoped: true,
            refreshFailed: decoded.refreshfailed == true,
            modelSelectionPolicy: decoded.modelselectionpolicy.map {
                try GatewayPayloadDecoding.decode(AnyCodable($0))
            })
    }

    public static func decodeSessionRoutingIdentity(_ data: Data) throws -> OpenClawChatSessionRoutingIdentity {
        let decoded = try JSONDecoder().decode(AgentsListResult.self, from: data)
        guard let identity = OpenClawChatSessionRoutingIdentity(
            scope: decoded.scope.value as? String,
            mainSessionKey: decoded.mainkey,
            defaultAgentID: decoded.defaultid)
        else { throw CancellationError() }
        return identity
    }

    public static func modelChoice(_ model: ModelChoice) throws -> OpenClawChatModelChoice {
        let name = model.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return try OpenClawChatModelChoice(
            modelID: model.id,
            name: name.isEmpty ? model.id : model.name,
            provider: model.provider,
            available: model.available,
            manualSelectionAllowed: model.manualselectionallowed,
            unavailableReason: model.unavailablereason?.value as? String,
            unavailableUntil: model.unavailableuntil,
            contextWindow: model.contextwindow,
            reasoning: model.reasoning,
            supportsFastMode: model.supportsfastmode,
            effectiveFastMode: model.effectivefastmode.map { try GatewayPayloadDecoding.decode($0) },
            thinkingLevels: model.thinkinglevels.map { try GatewayPayloadDecoding.decode(AnyCodable($0)) },
            thinkingDefault: model.thinkingdefault,
            input: model.input.map { try GatewayPayloadDecoding.decode(AnyCodable($0)) },
            agentRuntime: model.agentruntime.map { try GatewayPayloadDecoding.decode(AnyCodable($0)) },
            providerName: model.providername,
            serviceTiers: model.servicetiers)
    }

    public static func commandChoice(_ entry: CommandEntry) -> OpenClawChatCommandChoice {
        let sourceValue = (entry.source.value as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let source: OpenClawChatCommandChoice.Source = switch sourceValue {
        case "native":
            .command
        case "skill":
            .skill
        case "plugin":
            .plugin
        default:
            .unknown
        }
        let aliases = (entry.textaliases ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let id = [
            source.rawValue,
            entry.name.trimmingCharacters(in: .whitespacesAndNewlines),
            aliases.first ?? "",
        ].joined(separator: ":")
        return OpenClawChatCommandChoice(
            id: id,
            name: entry.name,
            textAliases: aliases,
            description: entry.description,
            source: source,
            acceptsArgs: entry.acceptsargs)
    }

    private struct PreferencesChangedPayload: Decodable { let keys: [String] }
    #if os(iOS)
    private struct ConfigChangedPayload: Decodable { let changedPaths: [String] }

    private static func configChangeEvent(_ payload: ConfigChangedPayload?) -> OpenClawChatTransportEvent? {
        // Both native Chat and Usage can keep their catalogs after a verbosity-only change.
        guard let paths = payload?.changedPaths, !paths.isEmpty,
              paths.allSatisfy({ $0 == "logging.level" || $0 == "logging.consoleLevel" })
        else { return .modelSelectionChanged }
        return nil
    }
    #endif

    private struct ApprovalPhase: Decodable { let phase: String }

    private struct MetadataChangedPayload: Decodable {
        let modelSelectionChanged: Bool?
        let modelCatalogChanged: Bool?
        let authChanged: Bool?
        let agentId: String?
        let usageUpdatedAt: Double?
    }

    private static func metadataChangeEvent(_ payload: MetadataChangedPayload?) -> OpenClawChatTransportEvent? {
        guard payload?.usageUpdatedAt == nil else { return nil }
        if let payload, payload.modelSelectionChanged == true || payload.authChanged == true {
            guard payload.modelSelectionChanged != true || payload.modelCatalogChanged == true,
                  let agentID = ChatPayloadDecoding.trimmedNonEmptyString(payload.agentId)
            else { return .modelSelectionChanged }
            return .modelCatalogRetired(agentID: agentID.lowercased())
        }
        return .chatMetadataChanged(
            modelCatalogChanged: payload?.modelCatalogChanged != false,
            agentID: payload?.agentId)
    }

    /// One name registry drives both admission and the exhaustive decoder below.
    /// session.narration is intentionally absent: foreground chat uses full streams,
    /// and bounded narration tails cannot replace transcript messages.
    private enum EventKind: String {
        case tick
        case chatMetadataChanged = "chat.metadata.changed"
        case preferencesChanged = "users.prefs.changed"
        case configChanged = "config.changed"
        case sessionsChanged = "sessions.changed"
        case sessionReaction = "session.reaction"
        case sessionObserver = "session.observer"
        case seqGap
        case health
        case chat
        case sideResult = "chat.side_result"
        case sessionMessage = "session.message"
        case sessionTool = "session.tool"
        case agent
        case progressCardChanged = "progressCard.changed"
        case sessionPullRequestsChanged = "controlUi.sessionPullRequests.changed"
        case questionRequested = "question.requested"
        case questionResolved = "question.resolved"
        case presence
        case sessionTyping = "session.typing"
        case sessionApproval = "session.approval"
        case sessionSuggestion = "session.suggestion"
    }

    private static func preferenceEvent(_ change: PreferencesChangedPayload?) -> OpenClawChatTransportEvent? {
        let keys = change?.keys ?? []
        if keys.contains("ui.railShortcuts") { return .personalPinsChanged }
        return keys.contains { $0.hasPrefix(ChatModelFavorites.keyPrefix) } ? .modelFavoritesChanged : nil
    }

    /// Checks only the name, before a transport buffers or decodes the payload.
    /// Session, agent, reason, and stream selection remain with the event consumers.
    public static func acceptsEvent(_ frame: EventFrame) -> Bool {
        EventKind(rawValue: frame.event) != nil
    }

    public static func event(from frame: EventFrame) -> OpenClawChatTransportEvent? {
        guard let kind = EventKind(rawValue: frame.event) else { return nil }
        func decode<T: Decodable>(_ type: T.Type) -> T? {
            frame.payload.flatMap { try? GatewayPayloadDecoding.decode($0, as: type) }
        }

        switch kind {
        case .tick:
            return .tick
        case .chatMetadataChanged:
            return self.metadataChangeEvent(decode(MetadataChangedPayload.self))
        case .preferencesChanged:
            return self.preferenceEvent(decode(PreferencesChangedPayload.self))
        case .configChanged:
            #if os(iOS)
            return self.configChangeEvent(decode(ConfigChangedPayload.self))
            #else
            return .modelSelectionChanged
            #endif
        case .sessionsChanged:
            return decode(OpenClawChatSessionsChangedEvent.self).map(OpenClawChatTransportEvent.sessionsChanged)
        case .sessionReaction:
            guard let event = decode(SessionReactionEvent.self),
                  let reaction = try? self.reactionEvent(event) else { return nil }
            return .sessionReaction(reaction)
        case .sessionObserver:
            return decode(SessionObserverDigest.self).map(OpenClawChatTransportEvent.sessionObserver)
        case .seqGap:
            return .seqGap
        case .health:
            return frame.payload.map { _ in .health(ok: decode(OpenClawGatewayHealthOK.self)?.ok ?? true) }
        case .chat:
            let event = self.chatDelta(frame.payload) ?? decode(OpenClawChatEventPayload.self)
            return event.map(OpenClawChatTransportEvent.chat)
        case .sideResult:
            return decode(OpenClawChatSideResultEvent.self).map(OpenClawChatTransportEvent.sideResult)
        case .sessionMessage:
            return decode(OpenClawSessionMessageEventPayload.self).map { .sessionMessage(self.canonicalized($0)) }
        // The Gateway mirrors the same tool payload under session.tool for attached viewers.
        case .agent, .sessionTool:
            let event = self.agentEvent(frame.payload) ?? decode(OpenClawAgentEventPayload.self)
            return event.map(OpenClawChatTransportEvent.agent)
        case .progressCardChanged:
            return decode(ProgressCardChangedEvent.self).map(OpenClawChatTransportEvent.progressCardChanged)
        case .sessionPullRequestsChanged:
            return decode(OpenClawSessionPullRequestsChangedEvent.self)
                .map(OpenClawChatTransportEvent.sessionPullRequestsChanged)
        case .questionRequested:
            return decode(QuestionRecord.self).map(OpenClawChatTransportEvent.questionRequested)
        case .questionResolved:
            return decode(OpenClawQuestionResolvedEvent.self).map(OpenClawChatTransportEvent.questionResolved)
        case .presence, .sessionTyping, .sessionApproval, .sessionSuggestion:
            return self.peopleEvent(kind, frame)
        }
    }

    private static func chatDelta(_ payload: AnyCodable?) -> OpenClawChatEventPayload? {
        guard let fields = payload?.value as? [String: AnyCodable],
              fields["state"]?.stringValue == "delta",
              let runID = fields["runId"]?.stringValue,
              let sessionKey = fields["sessionKey"]?.stringValue,
              let message = fields["message"], !(message.value is NSNull),
              fields["phase"] == nil, fields["retry"] == nil, fields["errorMessage"] == nil
        else { return nil }
        let agentID = fields["agentId"]?.stringValue
        let seq = fields["seq"]?.value as? Int
        guard agentID != nil || fields["agentId"] == nil, seq != nil || fields["seq"] == nil else { return nil }
        var event = OpenClawChatEventPayload(
            runId: runID,
            sessionKey: sessionKey,
            agentId: agentID,
            state: "delta",
            message: message,
            errorMessage: nil)
        event.seq = seq
        return event
    }

    private static func agentEvent(_ payload: AnyCodable?) -> OpenClawAgentEventPayload? {
        guard let fields = payload?.value as? [String: AnyCodable],
              let runID = fields["runId"]?.stringValue,
              let seq = fields["seq"]?.value as? Int,
              let stream = fields["stream"]?.stringValue,
              let ts = fields["ts"]?.value as? Int,
              let data = fields["data"]?.value as? [String: AnyCodable]
        else { return nil }
        return OpenClawAgentEventPayload(runId: runID, seq: seq, stream: stream, ts: ts, data: data)
    }

    /// Presence, typing, approvals, and suggestions for shared chats.
    private static func peopleEvent(_ kind: EventKind, _ frame: EventFrame) -> OpenClawChatTransportEvent? {
        guard let payload = frame.payload else { return nil }
        func decode<T: Decodable>(_ type: T.Type) -> T? {
            try? GatewayPayloadDecoding.decode(payload, as: type)
        }
        switch kind {
        case .sessionTyping:
            return decode(OpenClawSessionTypingEvent.self).map(OpenClawChatTransportEvent.sessionTyping)
        case .sessionApproval:
            // Only your own turn's waiting status; the creator's review keeps its own events.
            guard decode(ApprovalPhase.self)?.phase == "participant" else { return nil }
            return decode(OpenClawSessionParticipantApproval.self)
                .map(OpenClawChatTransportEvent.sessionParticipantApproval)
        case .sessionSuggestion:
            return decode(OpenClawSessionSuggestionEvent.self).map(OpenClawChatTransportEvent.sessionSuggestion)
        default:
            return (try? JSONEncoder().encode(payload)).map(OpenClawChatTransportEvent.presence)
        }
    }

    /// Live events carry durable transcript identity on their envelope. Preserve it on the row so history
    /// cannot replay the same message.
    private static func canonicalized(
        _ message: OpenClawSessionMessageEventPayload) -> OpenClawSessionMessageEventPayload
    {
        guard var canonicalMessage = message.message,
              canonicalMessage.transcriptMessageID?
                  .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false,
                  let messageID = message.messageId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !messageID.isEmpty
        else { return message }
        canonicalMessage.transcriptMessageID = messageID
        return OpenClawSessionMessageEventPayload(
            sessionKey: message.sessionKey,
            agentId: message.agentId,
            message: canonicalMessage,
            messageId: message.messageId,
            messageSeq: message.messageSeq,
            hasActiveRun: message.hasActiveRun,
            activeRunIds: message.activeRunIds,
            activeRunIdsPresent: message.activeRunIdsPresent)
    }
}
