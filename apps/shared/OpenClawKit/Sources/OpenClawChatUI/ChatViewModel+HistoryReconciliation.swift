import Foundation
import OpenClawKit

extension OpenClawChatViewModel {
    struct HistoryRefreshPolicy: Equatable {
        var preservingOptimisticLocalMessages = true
        var syncThinkingOptions = false
        var canonicalReadID: UUID?
    }

    static func decodeMessages(from payload: OpenClawChatHistoryPayload) async -> [OpenClawChatMessage] {
        if let messages = payload.decodedMessages {
            return await self.ingestHistoryRows(messages, activity: payload.activity) ?? []
        }
        return await self.decodeMessages(payload.messages ?? [], activity: payload.activity)
    }

    static func decodeMessages(
        _ raw: [AnyCodable],
        activity: [OpenClawChatHistoryActivity]? = nil) async -> [OpenClawChatMessage]
    {
        await self.decodeHistoryRows(raw, activity: activity, isDelta: false) ?? []
    }

    static func decodeHistoryDelta(_ payload: OpenClawChatHistoryPayload) async -> [OpenClawChatMessage]? {
        guard ChatPayloadDecoding.trimmedNonEmptyString(payload.deltaCursor) != nil,
              let envelopes = payload.messages else { return nil }
        return await Self.decodeHistoryRows(envelopes, activity: payload.activity, isDelta: true)
    }

    @concurrent
    private nonisolated static func decodeHistoryRows(
        _ raw: [AnyCodable],
        activity: [OpenClawChatHistoryActivity]?,
        isDelta: Bool) async -> [OpenClawChatMessage]?
    {
        var decoded: [OpenClawChatMessage] = []
        decoded.reserveCapacity(raw.count)
        for item in raw {
            guard !Task.isCancelled else { return nil }
            let row: AnyCodable
            if isDelta {
                guard let message = item.dictionaryValue?["message"],
                      // Anchored activities can precede the accepted cursor. Reload canonical order
                      // before decoding drops placement metadata that native rows cannot compose.
                      message.dictionaryValue?["__openclaw"]?.dictionaryValue?["transcriptPosition"]?
                          .dictionaryValue?["activity"] == nil else { return nil }
                row = message
            } else {
                row = item
            }
            if let message = try? GatewayPayloadDecoding.decode(row, as: OpenClawChatMessage.self) {
                decoded.append(message)
            } else if isDelta {
                return nil
            }
        }
        return await self.ingestHistoryRows(decoded, activity: activity)
    }

    @concurrent
    private nonisolated static func ingestHistoryRows(
        _ decoded: [OpenClawChatMessage],
        activity: [OpenClawChatHistoryActivity]?) async -> [OpenClawChatMessage]?
    {
        let byID = Dictionary(
            (activity ?? []).lazy.map { ($0.messageId, $0.items) },
            uniquingKeysWith: { _, next in next })
        var seen = Set<String>()
        var messages: [OpenClawChatMessage] = []
        messages.reserveCapacity(decoded.count)
        for var message in decoded {
            guard !Task.isCancelled else { return nil }
            if let id = message.transcriptMessageID { message.activity = byID[id] }
            for ingested in message.ingestedMessages {
                let clean = Self.stripInboundMetadata(from: ingested)
                if Self.isFirstOccurrence(clean, seen: &seen) {
                    messages.append(clean)
                }
            }
        }
        return messages
    }

    nonisolated static func stripInboundMetadata(from message: OpenClawChatMessage) -> OpenClawChatMessage {
        guard message.role.lowercased() == "user" else {
            return message
        }

        var sanitized = message
        sanitized.content = message.content.map { content in
            guard let text = content.text else { return content }
            var sanitized = content
            sanitized.text = ChatMarkdownPreprocessor.preprocess(markdown: text, extractImages: false).cleaned
            return sanitized
        }
        return sanitized
    }

    nonisolated static func messageContentFingerprint(for message: OpenClawChatMessage) -> String {
        var fingerprint = ""
        for (index, item) in message.content.enumerated() {
            let type = (item.type ?? "text").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if index > 0 { fingerprint += "\\u{001E}" }
            fingerprint += type
            for field in [
                item.text, item.id, item.name, item.fileName, item.artifactId, item.url, item.openUrl, item.mimeType,
            ] {
                fingerprint += "\\u{001F}"
                if let field { fingerprint += field.trimmingCharacters(in: .whitespacesAndNewlines) }
            }
        }
        return fingerprint
    }

    static func finalMessageContentFingerprint(for message: OpenClawChatMessage) -> String {
        message.content.map { item in
            let type = (item.type ?? "text").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return [type, item.text, item.artifactId, item.url, item.openUrl]
                .map { ($0 ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
                .joined(separator: "\\u{001F}")
        }.joined(separator: "\\u{001E}")
    }

    nonisolated static func messageIdentityKey(for message: OpenClawChatMessage) -> String? {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !role.isEmpty else { return nil }

        // The gateway persists this key with the canonical user row. Prefer it
        // so a server timestamp change cannot replace the optimistic row's ID.
        if let key = Self.correlatedMessageIdentityKey(for: message, role: role) { return key }

        let timestamp: String = {
            guard let value = message.timestamp, value.isFinite else { return "" }
            return String(format: "%.3f", value)
        }()

        let contentFingerprint = Self.messageContentFingerprint(for: message)
        let toolCallId = (message.toolCallId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let toolName = (message.toolName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if timestamp.isEmpty, contentFingerprint.isEmpty, toolCallId.isEmpty, toolName.isEmpty {
            return nil
        }
        return [role, timestamp, toolCallId, toolName, contentFingerprint].joined(separator: "|")
    }

    static func userRefreshIdentityKey(for message: OpenClawChatMessage) -> String? {
        let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard role == "user" else { return nil }

        let contentFingerprint = Self.messageContentFingerprint(for: message)
        let toolCallId = (message.toolCallId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let toolName = (message.toolName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if contentFingerprint.isEmpty, toolCallId.isEmpty, toolName.isEmpty {
            return nil
        }
        return [role, toolCallId, toolName, contentFingerprint].joined(separator: "|")
    }

    private static func isFinalAssistantMessage(_ message: OpenClawChatMessage) -> Bool {
        // Like src/sessions/transcript-events.ts, exclude intermediate tool rows:
        // they carry the same run ID but cannot settle the final reply.
        self.isAssistantMessage(message) &&
            message.streamSegmentID == nil &&
            !["tooluse", "tool_use", "tool_calls"].contains(message.stopReason?.lowercased() ?? "") &&
            !message.content.contains {
                ["toolcall", "tool_call", "tooluse", "tool_use", "functioncall"]
                    .contains($0.type?.lowercased() ?? "")
            }
    }

    private static func finalMessageRunID(for message: OpenClawChatMessage) -> String? {
        guard self.isFinalAssistantMessage(message) else { return nil }
        // v2026.8.1 projected run correlation through idempotencyKey. Prefer the
        // current recorded run ID so a foreign run never matches a legacy key.
        return ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptRunID) ?? ChatPayloadDecoding
            .trimmedNonEmptyString(message.idempotencyKey)
    }

    static func finalMessageReconciliationKey(for message: OpenClawChatMessage) -> String? {
        guard self.isFinalAssistantMessage(message) else { return nil }

        // chat.final and session.message can serialize the same final row with
        // different timestamps/content ids. Reconciliation prefers the durable
        // gateway run key, with user-turn scope as a legacy fallback.
        #if os(iOS)
        if message.isInterruptedReply, message.content.isEmpty, let run = message.workRunID {
            return "interrupted:\(run)"
        }
        #endif
        let contentFingerprint = Self.finalMessageContentFingerprint(for: message)
        let toolCallId = (message.toolCallId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let toolName = (message.toolName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if contentFingerprint.isEmpty, toolCallId.isEmpty, toolName.isEmpty {
            return nil
        }
        return ["assistant", toolCallId, toolName, contentFingerprint].joined(separator: "|")
    }

    private nonisolated static func correlatedMessageIdentityKey(
        for message: OpenClawChatMessage,
        role: String) -> String?
    {
        if let segmentID = message.streamSegmentID {
            let runID = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptRunID) ??
                ChatPayloadDecoding.trimmedNonEmptyString(message.streamFallback?.runId) ?? ""
            return [role, "segment", runID, segmentID].joined(separator: "|")
        }
        if let idempotencyKey = ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey) {
            return [role, "idempotency", idempotencyKey].joined(separator: "|")
        }
        guard let id = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID) else { return nil }
        // Split results share a carrier ID; calls and runs still own distinct output.
        if message.isToolResult {
            let callID = ChatPayloadDecoding.trimmedNonEmptyString(message.toolCallId)
            return [
                role,
                "transcript",
                id,
                message.workRunID ?? "",
                callID ?? Self.messageContentFingerprint(for: message),
            ].joined(separator: "|")
        }
        return [role, "transcript", id].joined(separator: "|")
    }

    static func adoptingCanonicalMessage(
        _ incoming: OpenClawChatMessage,
        over existing: OpenClawChatMessage) -> OpenClawChatMessage
    {
        var adopted = incoming
        adopted.id = existing.id
        adopted.content = self.preservingLocalAudioDurations(in: incoming.content, from: existing.content)
        #if os(iOS)
        if incoming.role.lowercased() == "user", existing.role.lowercased() == "user",
           let key = ChatPayloadDecoding.trimmedNonEmptyString(incoming.idempotencyKey),
           key == ChatPayloadDecoding.trimmedNonEmptyString(existing.idempotencyKey)
        {
            ChatMessagePhotoAlbum.preservePreviewIDs(in: &adopted.content, from: existing.content)
        }
        #endif
        if existing.privateCommandRedactedContent != nil,
           incoming.privateCommandRedactedContent == nil,
           (incoming.transcriptMessageID != nil && incoming.transcriptMessageID == existing.transcriptMessageID) ||
           (Self.finalMessageRunID(for: incoming) != nil &&
               Self.finalMessageRunID(for: incoming) == Self.finalMessageRunID(for: existing))
        {
            adopted.privateCommandRedactedContent = incoming.content
            adopted.content = existing.content
        }
        #if os(iOS)
        if existing.isInterruptedReply, incoming.role.lowercased() == "assistant" {
            // The saved row has no blocks that only the live stop carried, such as an inline widget. An older
            // Gateway saves the whole buffer, starting with the text the live stop already left out.
            adopted.isOwnerAborted = true
            if let removed = existing.removedSavedText,
               let content = Self.removingSavedText(removed, from: adopted.content)
            {
                adopted.content = content
                adopted.removedSavedText = removed
            }
            for block in existing.content
                where !ChatMessageVisibleText.isVisibleContentType(block.type, role: "assistant") &&
                !adopted.content.contains(block)
            {
                adopted.content.append(block)
            }
        }
        #endif
        adopted.timestamp = incoming.timestamp ?? existing.timestamp
        adopted.transcriptMessageID = incoming.transcriptMessageID ?? existing.transcriptMessageID
        adopted.transcriptRunID = incoming.transcriptRunID ?? existing.transcriptRunID
        adopted.provenance = incoming.provenance ?? existing.provenance
        adopted.historyMarker = incoming.historyMarker ?? existing.historyMarker
        return adopted
    }

    private static func preservingLocalAudioDurations(
        in incoming: [OpenClawChatMessageContent],
        from existing: [OpenClawChatMessageContent]) -> [OpenClawChatMessageContent]
    {
        var previous = existing.lazy.filter { $0.mediaKind == .audio }.makeIterator()
        var result = incoming
        for index in incoming.indices where incoming[index].mediaKind == .audio {
            guard let audio = previous.next() else { break }
            if incoming[index].durationSeconds == nil, let duration = audio.durationSeconds {
                result[index].durationSeconds = duration
            }
        }
        return result
    }

    func currentRunMessageScope() -> RunMessageScope {
        RunMessageScope(
            session: self.currentSessionSnapshot(),
            latestUserTurn: Self.latestUserTurn(in: self.conversationMessages))
    }

    func runMessageScope(for runId: String?) -> RunMessageScope {
        guard let runId = ChatPayloadDecoding.trimmedNonEmptyString(runId),
              let scope = self.runMessageScopesByRunID[runId],
              self.isCurrentSession(scope.session)
        else {
            return self.currentRunMessageScope()
        }
        return scope
    }

    static func isSameUserTurnBoundary(_ lhs: LatestUserTurn?, _ rhs: LatestUserTurn?) -> Bool {
        switch (lhs, rhs) {
        case (nil, nil):
            return true
        case let (lhs?, rhs?):
            if let lhsIdempotencyKey = lhs.idempotencyKey,
               let rhsIdempotencyKey = rhs.idempotencyKey,
               lhsIdempotencyKey == rhsIdempotencyKey
            {
                return true
            }
            if let lhsKey = lhs.refreshKey, let rhsKey = rhs.refreshKey {
                return lhsKey == rhsKey && lhs.occurrence == rhs.occurrence
            }
            if lhs.idempotencyKey != nil || rhs.idempotencyKey != nil {
                return false
            }
            return lhs.refreshKey == nil &&
                rhs.refreshKey == nil &&
                lhs.occurrence == rhs.occurrence &&
                lhs.timestamp == rhs.timestamp
        default:
            return false
        }
    }

    static func containsUserTurn(
        _ latestUserTurn: LatestUserTurn?,
        in messages: [OpenClawChatMessage]) -> Bool
    {
        guard let latestUserTurn else { return false }
        if let idempotencyKey = latestUserTurn.idempotencyKey {
            return messages.contains { message in
                message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                    ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey) == idempotencyKey
            }
        }
        if let refreshKey = latestUserTurn.refreshKey {
            let occurrenceCount = messages.count { Self.userRefreshIdentityKey(for: $0) == refreshKey }
            return occurrenceCount >= latestUserTurn.occurrence
        }
        guard let timestamp = latestUserTurn.timestamp else { return false }
        return messages.contains { message in
            message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                message.timestamp == timestamp
        }
    }

    static func indexAfterLatestUserTurn(
        _ latestUserTurn: LatestUserTurn?,
        in messages: [OpenClawChatMessage])
        -> [OpenClawChatMessage].Index
    {
        guard let latestUserTurn else { return messages.startIndex }
        if let idempotencyKey = latestUserTurn.idempotencyKey,
           let index = messages.lastIndex(where: { message in
               message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                   ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey) == idempotencyKey
           })
        {
            return messages.index(after: index)
        } else if let refreshKey = latestUserTurn.refreshKey {
            var occurrence = 0
            for index in messages.indices {
                guard self.userRefreshIdentityKey(for: messages[index]) == refreshKey else { continue }
                occurrence += 1
                if occurrence == latestUserTurn.occurrence {
                    return messages.index(after: index)
                }
            }
        } else if let timestamp = latestUserTurn.timestamp,
                  let index = messages.lastIndex(where: { message in
                      message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                          message.timestamp == timestamp
                  })
        {
            return messages.index(after: index)
        }

        return messages.lastIndex(where: { message in
            message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user"
        }).map { messages.index(after: $0) } ?? messages.startIndex
    }

    static func messageRange(
        after latestUserTurn: LatestUserTurn?,
        in messages: [OpenClawChatMessage]) -> Range<[OpenClawChatMessage].Index>
    {
        let start = self.indexAfterLatestUserTurn(latestUserTurn, in: messages)
        guard latestUserTurn != nil, start < messages.endIndex else {
            return start..<messages.endIndex
        }
        // Without an exact assistant run key, any user row is a turn boundary.
        // Steering and channel-originated turns are both metadata-free, so
        // widening this range would make distinct replies indistinguishable.
        let end = messages[start...].firstIndex { message in
            message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user"
        } ?? messages.endIndex
        return start..<end
    }

    func canonicalFinalMessageIndex(
        _ message: OpenClawChatMessage,
        scope: RunMessageScope) -> Int?
    {
        guard let key = Self.finalMessageReconciliationKey(for: message) else { return nil }
        guard self.isCurrentSession(scope.session) else { return nil }
        if let runId = Self.finalMessageRunID(for: message) {
            return self.messages.firstIndex { existing in
                self.provisionalFinalMessagesByID[existing.id] == nil &&
                    Self.finalMessageRunID(for: existing) == runId
            }
        }
        let conversation = self.conversationMessages
        let searchRange = Self.messageRange(after: scope.latestUserTurn, in: conversation)
        guard !searchRange.isEmpty else { return nil }

        let match = conversation[searchRange].first { existing in
            self.provisionalFinalMessagesByID[existing.id] == nil &&
                ChatPayloadDecoding.trimmedNonEmptyString(existing.transcriptRunID) == nil &&
                Self.finalMessageReconciliationKey(for: existing) == key
        }
        return match.flatMap { match in self.messages.firstIndex { $0.id == match.id } }
    }

    func adoptingProvisionalFinalMessageIDs(
        in incoming: [OpenClawChatMessage]) -> [OpenClawChatMessage]
    {
        guard !self.provisionalFinalMessagesByID.isEmpty, !incoming.isEmpty else { return incoming }
        var reconciled = incoming
        var claimedIncomingIndices = Set<Int>()

        // Provider-owned transcripts may replace the gateway run id with their
        // own durable idempotency key. Preserve the provisional row's UI identity
        // by falling back to content within the same user-turn boundary.
        for existing in self.messages {
            guard let provisional = self.provisionalFinalMessagesByID[existing.id] else { continue }
            let exactRunIndex = provisional.runId.flatMap { runId in
                reconciled.indices.last { index in
                    !claimedIncomingIndices.contains(index) &&
                        Self.finalMessageRunID(for: reconciled[index]) == runId
                }
            }
            let matchingIndex = exactRunIndex ?? {
                guard Self.containsUserTurn(provisional.scope.latestUserTurn, in: reconciled) else {
                    return nil
                }
                let range = Self.messageRange(after: provisional.scope.latestUserTurn, in: reconciled)
                return range.last { index in
                    !claimedIncomingIndices.contains(index) &&
                        ChatPayloadDecoding.trimmedNonEmptyString(reconciled[index].transcriptRunID) == nil &&
                        Self.finalMessageReconciliationKey(for: reconciled[index]) == provisional.reconciliationKey
                }
            }()
            guard let matchingIndex else { continue }
            claimedIncomingIndices.insert(matchingIndex)
            reconciled[matchingIndex] = Self.adoptingCanonicalMessage(
                reconciled[matchingIndex],
                over: existing)
        }
        return reconciled
    }

    func prunePendingLocalUserEchoMessageIDs() {
        guard !self.pendingLocalUserEchoMessageIDsByRunID.isEmpty else { return }
        let visibleMessageIDs = Set(messages.map(\.id))
        self.pendingLocalUserEchoMessageIDsByRunID = self.pendingLocalUserEchoMessageIDsByRunID.filter {
            self.pendingRuns.contains($0.key) && visibleMessageIDs.contains($0.value)
        }
    }

    func pruneProvisionalFinalMessages() {
        if !self.sideQuestionIDsByReplyID.isEmpty {
            let visible = Set(messages.map(\.id))
            self.sideQuestionIDsByReplyID = self.sideQuestionIDsByReplyID.filter { visible.contains($0.key) }
        }
        guard !self.provisionalFinalMessagesByID.isEmpty else { return }
        let visibleMessageIDs = Set(messages.map(\.id))
        self.provisionalFinalMessagesByID = self.provisionalFinalMessagesByID.filter { entry in
            visibleMessageIDs.contains(entry.key) && self.isCurrentSession(entry.value.scope.session)
        }
    }

    func clearProvisionalFinalMarkersAdoptedByHistory(_ incoming: [OpenClawChatMessage]) {
        let adoptedMessageIDs = Set(incoming.map(\.id))
        self.provisionalFinalMessagesByID = self.provisionalFinalMessagesByID.filter {
            !adoptedMessageIDs.contains($0.key)
        }
    }

    func pruneRunMessageScopes() {
        self.runMessageScopesByRunID = self.runMessageScopesByRunID.filter { entry in
            self.isCurrentSession(entry.value.session)
        }
        guard self.runMessageScopesByRunID.count > 64 else { return }
        let referencedRunIDs = Set(self.pendingRuns)
            .union(self.provisionalFinalMessagesByID.values.compactMap(\.runId))
        self.runMessageScopesByRunID = self.runMessageScopesByRunID.filter { entry in
            referencedRunIDs.contains(entry.key)
        }
    }

    func adoptCorrelatedUserMessage(
        incoming: OpenClawChatMessage,
        precedingMessages: [OpenClawChatMessage] = []) -> Bool
    {
        guard incoming.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" else {
            return false
        }
        // The final event can clear pending bookkeeping before session.message
        // arrives. The persisted key still identifies the exact user turn, so
        // adopt the durable row without losing the optimistic row's UI identity.
        guard let incomingKey = ChatPayloadDecoding.trimmedNonEmptyString(incoming.idempotencyKey) else { return false }
        let matchIndex = self.messages.lastIndex { existing in
            existing.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                ChatPayloadDecoding.trimmedNonEmptyString(existing.idempotencyKey) == incomingKey
        }
        guard let matchIndex else {
            return false
        }

        let existing = self.messages[matchIndex]
        self.pendingLocalUserEchoMessageIDsByRunID = self.pendingLocalUserEchoMessageIDsByRunID.filter {
            $0.value != existing.id
        }
        var updated = self.messages
        updated[matchIndex] = Self.adoptingCanonicalMessage(incoming, over: existing)
        updated.insert(contentsOf: precedingMessages, at: matchIndex)
        if incoming.steerTargetRunID != nil, existing.steerTargetRunID == nil,
           self.outboxStatesByMessageID[existing.id] != nil, let run = existing.workRunID,
           self.sendWaitsForReply(runID: run, queueMode: .steer)
        {
            let held = Set(self.messageQueue.held.map(\.id))
            let steer = updated.remove(at: matchIndex + precedingMessages.count)
            updated = updated.filter { !held.contains($0.id) } + [steer] + updated.filter { held.contains($0.id) }
        }
        self.replaceMessages(Self.dedupeMessages(updated))
        self.prunePendingLocalUserEchoMessageIDs()
        return true
    }

    func rekeyLocalUserEcho(
        messageID: UUID?,
        runId: String) -> (pendingMessageID: UUID?, scope: RunMessageScope)?
    {
        guard let messageID, let matchIndex = self.messages.firstIndex(where: { $0.id == messageID }) else {
            return nil
        }
        let existing = self.messages[matchIndex]
        let remoteKey = "\(runId):user"
        let canonical = self.messages.last { message in
            message.id != messageID &&
                message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey) == remoteKey
        }
        var updated = self.messages
        if let canonical {
            updated[matchIndex] = Self.adoptingCanonicalMessage(canonical, over: existing)
        } else {
            updated[matchIndex].idempotencyKey = remoteKey
        }
        self.replaceMessages(Self.dedupeMessages(updated))
        guard let survivingIndex = self.messages.firstIndex(where: { message in
            message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" &&
                ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey) == remoteKey
        }) else {
            return nil
        }
        let survivingMessage = self.messages[survivingIndex]
        let scope = RunMessageScope(
            session: self.currentSessionSnapshot(),
            latestUserTurn: Self.userTurn(at: survivingIndex, in: self.messages))
        let pendingMessageID = survivingMessage.id == messageID ? messageID : nil
        return (pendingMessageID, scope)
    }

    func rescopeProvisionalFinalMessages(runId: String, scope: RunMessageScope) {
        let matchingMessageIDs = self.provisionalFinalMessagesByID.compactMap { messageID, provisional in
            provisional.runId == runId ? messageID : nil
        }
        for messageID in matchingMessageIDs {
            self.provisionalFinalMessagesByID[messageID]?.scope = scope
        }
    }

    func hasRecordedFinalMessage(runId: String) -> Bool {
        if self.provisionalFinalMessagesByID.values.contains(where: { $0.runId == runId }) {
            return true
        }
        return self.messages.contains { message in
            Self.finalMessageRunID(for: message) == runId
        }
    }

    func adoptProvisionalFinalMessage(incoming: OpenClawChatMessage) -> Bool {
        guard !self.provisionalFinalMessagesByID.isEmpty else { return false }
        let incomingRunId = Self.finalMessageRunID(for: incoming)
        let incomingKey = Self.finalMessageReconciliationKey(for: incoming)
        guard incomingRunId != nil || incomingKey != nil else { return false }
        lazy var canonicalUserTurn = Self.latestUserTurn(in: self.conversationMessages)
        guard let matchIndex = messages.indices.last(where: { index in
            let existing = self.messages[index]
            guard let provisional = self.provisionalFinalMessagesByID[existing.id] else { return false }
            if let incomingRunId, provisional.runId == incomingRunId {
                return true
            }
            return ChatPayloadDecoding.trimmedNonEmptyString(incoming.transcriptRunID) == nil &&
                provisional.reconciliationKey == incomingKey &&
                Self.isSameUserTurnBoundary(provisional.scope.latestUserTurn, canonicalUserTurn)
        }) else {
            return false
        }

        let existing = self.messages[matchIndex]
        let provisional = self.provisionalFinalMessagesByID[existing.id]
        var updated = self.messages
        updated.remove(at: matchIndex)
        // The durable session.message arrives at its transcript position. A
        // steering row may have been delivered after chat.final, so append the
        // adopted row here while retaining the provisional UUID.
        updated.append(Self.adoptingCanonicalMessage(incoming, over: existing))
        self.provisionalFinalMessagesByID.removeValue(forKey: existing.id)
        if let runId = provisional?.runId {
            self.runMessageScopesByRunID.removeValue(forKey: runId)
        }
        self.replaceMessages(Self.dedupeMessages(updated))
        self.pruneProvisionalFinalMessages()
        self.pruneRunMessageScopes()
        return true
    }

    static func reconcileMessageIDs(
        previous: [OpenClawChatMessage],
        incoming: [OpenClawChatMessage]) -> [OpenClawChatMessage]
    {
        guard !previous.isEmpty, !incoming.isEmpty else { return incoming }

        var previousMessagesByKey: [String: ArraySlice<OpenClawChatMessage>] = [:]
        for message in previous {
            guard let key = Self.messageIdentityKey(for: message) else { continue }
            previousMessagesByKey[key, default: []].append(message)
        }

        return incoming.map { message in
            guard let key = Self.messageIdentityKey(for: message),
                  let existing = previousMessagesByKey[key]?.popFirst()
            else {
                return message
            }
            guard existing.id != message.id else { return message }
            return Self.adoptingCanonicalMessage(message, over: existing)
        }
    }

    static func reconcileRunRefreshMessages(
        previous: [OpenClawChatMessage],
        incoming: [OpenClawChatMessage],
        pendingLocalUserEchoIDs: Set<UUID>) -> [OpenClawChatMessage]
    {
        guard !previous.isEmpty else { return incoming }
        guard !incoming.isEmpty else { return previous }

        var reconciled = Self.reconcileMessageIDs(previous: previous, incoming: incoming)
        let incomingIdempotencyKeys = Set(reconciled.compactMap { message in
            ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey)
        })
        let incomingIdentityKeys = Set(reconciled.compactMap(Self.messageIdentityKey(for:)))
        let lastCanonicalPreviousIndex = previous.lastIndex { message in
            guard let identityKey = Self.messageIdentityKey(for: message) else { return false }
            return incomingIdentityKeys.contains(identityKey)
        }
        let trailingLocalCandidates = lastCanonicalPreviousIndex.map { index in
            previous[previous.index(after: index)...]
        } ?? []

        let pendingLocalUsers = previous.filter { message in
            guard pendingLocalUserEchoIDs.contains(message.id), message.role.lowercased() == "user" else {
                return false
            }
            guard let key = ChatPayloadDecoding.trimmedNonEmptyString(message.idempotencyKey) else { return true }
            return !incomingIdempotencyKeys.contains(key)
        }
        var remainingIncomingUserRefreshCounts: [String: Int] = [:]
        if !trailingLocalCandidates.isEmpty {
            let known = Set(previous.lazy.map(\.id))
            for message in reconciled where !known.contains(message.id) {
                if let key = Self.userRefreshIdentityKey(for: message) {
                    remainingIncomingUserRefreshCounts[key, default: 0] += 1
                }
            }
        }
        let trailingLocalUsers = trailingLocalCandidates.filter { message in
            guard message.role.lowercased() == "user" else { return false }
            guard !pendingLocalUserEchoIDs.contains(message.id) else { return false }
            guard let userKey = Self.userRefreshIdentityKey(for: message) else { return true }
            let remaining = remainingIncomingUserRefreshCounts[userKey] ?? 0
            if remaining > 0 {
                remainingIncomingUserRefreshCounts[userKey] = remaining - 1
                return false
            }
            return true
        }
        let optimisticUserMessages = pendingLocalUsers + trailingLocalUsers

        guard !optimisticUserMessages.isEmpty else {
            return reconciled
        }

        for message in optimisticUserMessages {
            guard let messageTimestamp = message.timestamp else {
                reconciled.append(message)
                continue
            }

            // Reconciled IDs retain known transcript predecessors. Clock skew must
            // not move an echo before those anchors and out of the next refresh's tail.
            let precedingMessageIDs = Set(previous.prefix { $0.id != message.id }.map(\.id))
            let insertionStart = reconciled.lastIndex(where: { precedingMessageIDs.contains($0.id) })
                .map { reconciled.index(after: $0) } ?? reconciled.startIndex
            let insertIndex = reconciled[insertionStart...].firstIndex { existing in
                guard let existingTimestamp = existing.timestamp else { return false }
                return existingTimestamp > messageTimestamp
            } ?? reconciled.endIndex
            reconciled.insert(message, at: insertIndex)
        }

        return Self.dedupeMessages(reconciled)
    }

    /// Retained local rows keep their place after their nearest surviving predecessor, or before their nearest
    /// surviving successor when no predecessor survives. A row with neither is newer than every history row and
    /// goes to the end. Appending them moved unpersisted voice consult answers below every later turn.
    /// A user message follows every row it was sent after, even one that history moved below its neighbor.
    static func insertingRetainedMessages(
        _ retainedIDs: Set<UUID>,
        from previous: [OpenClawChatMessage],
        into reconciled: [OpenClawChatMessage]) -> [OpenClawChatMessage]
    {
        guard !retainedIDs.isEmpty else { return reconciled }
        let anchors = Dictionary(
            reconciled.lazy.enumerated().map { ($0.element.id, $0.offset) },
            uniquingKeysWith: { first, _ in first })
        var retained: [UUID?: [Int]] = [:]
        var firstAnchor: UUID?
        var anchor: UUID?
        var lastAnchor: (id: UUID, position: Int)?
        var count = 0
        for index in previous.indices {
            let id = previous[index].id
            if let position = anchors[id] {
                firstAnchor = firstAnchor ?? id
                anchor = id
                if position >= lastAnchor?.position ?? 0 { lastAnchor = (id, position) }
            } else if retainedIDs.contains(id) {
                if previous[index].role.lowercased() == "user" { anchor = lastAnchor?.id }
                retained[anchor, default: []].append(index)
                count += 1
            }
        }
        guard count > 0 else { return reconciled }
        var result: [OpenClawChatMessage] = []
        result.reserveCapacity(reconciled.count + count)
        func appendRetained(after anchor: UUID?) {
            guard let indices = retained.removeValue(forKey: anchor) else { return }
            for index in indices {
                result.append(previous[index])
            }
        }
        for message in reconciled {
            if message.id == firstAnchor { appendRetained(after: nil) }
            result.append(message)
            appendRetained(after: message.id)
        }
        if firstAnchor == nil { appendRetained(after: nil) }
        return result
    }

    static func dedupeMessages(_ messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        var seen = Set<String>(minimumCapacity: messages.count)
        var kept: [OpenClawChatMessage] = []
        var start = messages.startIndex
        for index in messages.indices {
            guard !Self.isFirstOccurrence(messages[index], seen: &seen) else { continue }
            kept.append(contentsOf: messages[start..<index])
            start = index + 1
        }
        guard start != messages.startIndex else { return messages }
        kept.append(contentsOf: messages[start...])
        return kept
    }

    private nonisolated static func isFirstOccurrence(
        _ message: OpenClawChatMessage,
        seen: inout Set<String>) -> Bool
    {
        guard let key = dedupeKey(for: message) else { return true }
        let first = seen.insert(key).inserted
        if message.modelFallback != nil,
           let id = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptMessageID)
        {
            return seen.insert("model-fallback|\(id)").inserted && first
        }
        return first
    }

    nonisolated static func dedupeKey(for message: OpenClawChatMessage) -> String? {
        if let key = correlatedMessageIdentityKey(for: message, role: message.role) { return key }
        // Retained history can have only a sequence. Scope the content key to its source
        // so equal rows survive and results projected from one carrier stay distinct.
        let sourcePrefix = Self.historySourceIdentity(for: message).map { "\($0)|" } ?? ""
        if message.isToolResult, ChatPayloadDecoding.trimmedNonEmptyString(message.toolCallId) != nil {
            // Parallel calls can return identical output at the carrier's timestamp.
            return Self.messageIdentityKey(for: message).map { "\(sourcePrefix)\($0)|\(message.workRunID ?? "")" }
        }
        guard let timestamp = message.timestamp else { return nil }
        let text = message.content.compactMap(\.text).joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        return "\(sourcePrefix)\(message.role)|\(timestamp)|\(text)"
    }
}

extension OpenClawChatViewModel {
    @discardableResult
    public func resumeFromForeground() -> Task<Void, Never> {
        self.expireOverdueQuestions()
        return Task { _ = await self.refreshRunStateAfterForeground() }
    }

    /// Reconciles wall-clock expiry before presenting controls, even if a sleeping task has not resumed yet.
    func expireOverdueQuestions() {
        let now = Date()
        for model in self.questionCards where model.localExpiryDelay(at: now) == 0 {
            self.expireQuestionIfNeeded(model, at: now)
        }
    }

    func refreshRunStateAfterForeground() async -> RunHistoryRefreshResult {
        guard !self.isAwaitingSessionOpen else { return .failed }
        if self.usesWebConversation {
            self.loadWebConversationChrome()
            return .failed
        }
        guard await self.transport.hasLiveConnection() != false else {
            await self.pollHealthIfNeeded(force: true, sessionSnapshot: self.currentSessionSnapshot())
            return .failed
        }
        let wasPending = self.needsForegroundCatchUp
        self.needsForegroundCatchUp = false
        let context = self.beginHistoryRequest()
        let refresh = await refreshHistoryAfterRun(historyRequest: context)
        guard self.isCurrentSession(context.session) else { return refresh }
        if wasPending, !refresh.applied { self.needsForegroundCatchUp = true }
        if refresh.applied,
           refresh.runSnapshotApplied,
           context.runOwnershipGeneration == self.runOwnershipGeneration,
           !self.isSending,
           refresh.supportsInFlightRunState,
           !refresh.hasInFlightRun
        {
            if refresh.sessionHasActiveRun,
               Self.hasUnansweredLatestUser(in: self.conversationMessages)
            {
                self.clearStreamingActivity()
                // Keep a known run ID authoritative so its stream and terminal
                // events still route here. Synthesize activity only after the
                // client has no run identity to preserve.
                self.updateActiveSessionRunWithoutChatSnapshot(self.pendingRuns.isEmpty)
            } else {
                self.updateActiveSessionRunWithoutChatSnapshot(false)
                clearPendingRuns(hapticEvent: assistantHapticEventAfterLatestUser())
                self.clearStreamingActivity()
            }
        }
        await pollHealthIfNeeded(force: true, sessionSnapshot: context.session)
        if refresh.applied { await self.markCurrentSessionReadIfPresented(context.session) }
        return refresh
    }

    func canApplyHistory(_ request: HistoryRequest) -> Bool {
        request.id >= max(self.latestAppliedHistoryRequestID, self.latestAppliedHistoryCursorRequestID) &&
            self.isCurrentSession(request.session) &&
            request.cursorGeneration == self.historyCursorGeneration
    }

    func invalidateHistoryCursor(replacingCanonicalHistory: Bool = false, cuttingTranscript: Bool = false) {
        // A new route/session must not wait for an unresponsive old transport.
        self.historyRefresh?.task.cancel()
        self.historyRefresh = nil
        self.completedHistoryRefresh = nil
        self.historyDeltaCursor = nil
        if replacingCanonicalHistory { self.historyRouteLocalUserEchoIDs = [] }
        self.historyRequiresCanonicalReplacement = self.historyRequiresCanonicalReplacement || replacingCanonicalHistory
        self.historyCutsTranscript = self.historyCutsTranscript || cuttingTranscript
        #if os(iOS)
        self.pendingRewind?.historyRevision = nil
        self.appliedRewindRevision = nil
        #endif
        self.historyCursorGeneration &+= 1
    }

    func advanceSessionGeneration() {
        self.pendingCachedSelection?.task.cancel()
        self.pendingCachedSelection = nil
        self.cancelHistoryInvalidationRefresh()
        self.cancelTranscriptCacheRead()
        #if os(iOS)
        self.pendingRewind = nil
        #endif
        self.runsHeldAcrossGap = nil
        self.sessionGeneration &+= 1
        self.invalidateHistoryCursor()
    }

    func invalidateRunSnapshots() {
        self.runOwnershipGeneration &+= 1
    }

    func invalidateHistorySnapshots(after event: OpenClawChatTransportEvent? = nil) {
        self.historyMutationGeneration &+= 1
        if case .routeChanged? = event { self.invalidateHistoryCursor(replacingCanonicalHistory: true) }
    }

    func cancelHistoryInvalidationRefresh() {
        self.historyInvalidationRefresh?.task.cancel()
        self.historyInvalidationRefresh = nil
    }

    func beginHistoryRequest(
        for sessionSnapshot: SessionSnapshot? = nil,
        captureLatestUserTurn: Bool = true) -> HistoryRequest
    {
        self.lastIssuedHistoryRequestID &+= 1
        return HistoryRequest(
            deltaCursor: self.historyDeltaCursor,
            cursorGeneration: self.historyCursorGeneration,
            replacingCanonicalHistory: self.historyRequiresCanonicalReplacement,
            id: self.lastIssuedHistoryRequestID,
            session: sessionSnapshot ?? self.currentSessionSnapshot(),
            pendingRunIDs: self.pendingRuns,
            outboxReceiptIDs: self.outboxCommandIDsByMessageID.compactMap { messageID, commandID in
                switch self.outboxStatesByMessageID[messageID] {
                case .sending, .confirming, .failed(reason: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError):
                    commandID
                default:
                    nil
                }
            }.sorted(),
            visibleMessages: self.messages,
            historyMutationGeneration: self.historyMutationGeneration,
            progressCardGeneration: self.progressCardGeneration,
            runOwnershipGeneration: self.runOwnershipGeneration,
            settingsPatchRevision: self.settingsPatchRevisionsByTarget[self.currentModelPatchTarget(), default: 0],
            latestUserTurn: captureLatestUserTurn ? Self.latestUserTurn(in: self.conversationMessages) : nil)
    }

    private func markHistoryRequestApplied(_ request: HistoryRequest) {
        self.latestAppliedHistoryRequestID = max(self.latestAppliedHistoryRequestID, request.id)
        if let refresh = self.historyInvalidationRefresh, request.id >= refresh.requestID {
            self.cancelHistoryInvalidationRefresh()
        }
    }

    @discardableResult
    func applyHistoryPayload(
        _ payload: OpenClawChatHistoryPayload,
        for request: HistoryRequest,
        preservingOptimisticLocalMessages: Bool,
        replacingCanonicalHistory: Bool = false,
        syncThinkingOptions: Bool = false,
        decodedMessages: [OpenClawChatMessage]?) -> Bool
    {
        guard self.canApplyHistory(request) else { return false }
        // A retained/cache-painted transcript is display, not evidence against a fresh empty page.
        let preservingOptimisticLocalMessages = preservingOptimisticLocalMessages && !self.isShowingCachedTranscript
        self.applyHistorySessionInfo(payload, for: request)
        #if os(iOS)
        self.restoreSavedModelName()
        if self.settingsAreUnchanged(since: request),
           let row = payload.sessionRow, row.model != nil,
           self.matchesCurrentSessionKey(incoming: row.key, agentId: row.agentId, current: self.sessionKey),
           let active = self.activeSessionEntry(),
           active.model == row.model, active.modelProvider == row.modelProvider
        {
            self.historyModelMetadataGeneration = self.sessionMetadataGeneration
        }
        #endif
        let replacingCanonicalHistory = replacingCanonicalHistory || request.replacingCanonicalHistory
        let isDelta = payload.kind == "delta"
        guard request.deltaCursor == self.historyDeltaCursor else { return false }
        guard let decoded = decodedMessages, !isDelta || request.deltaCursor != nil else { return false }
        let incoming = self.adoptingProvisionalFinalMessageIDs(in: decoded)
        let candidates = isDelta && !incoming.isEmpty ? self.messages.filter {
            !self.historyDeltaMessageIDs.contains($0.id) && !self.olderHistoryMessageIDs.contains($0.id)
        } : self.messages
        let canonical = Self.reconcileMessageIDs(previous: candidates, incoming: incoming)
        // These local echoes outlive old route run IDs until history confirms them.
        self.historyRouteLocalUserEchoIDs.subtract(canonical.map(\.id))
        let unmatchedProvisionalFinalIDs = Set(provisionalFinalMessagesMissing(from: incoming).map(\.id))
        // A queued refresh can observe a lagging page after its predecessor has already
        // published the durable answer. Serializing the reads must not erase that answer.
        let retainsAnsweredTurn = !isDelta && !replacingCanonicalHistory && preservingOptimisticLocalMessages &&
            request.latestUserTurn.map {
                Self.hasAnsweredUser($0, in: self.conversationMessages) && !Self.hasAnsweredUser($0, in: incoming)
            } == true
        var nextMessages = if isDelta, canonical.isEmpty {
            self.messages
        } else if isDelta {
            // The canonical prefix and ordered delta precede local/live-only rows retained by anchor.
            Self.insertingRetainedMessages(
                Set(self.messages.lazy.map(\.id)),
                from: self.messages,
                into: Self.dedupeMessages(
                    self.messages.filter { self.historyDeltaMessageIDs.contains($0.id) } + canonical))
        } else if replacingCanonicalHistory {
            canonical
        } else if preservingOptimisticLocalMessages {
            Self.reconcileRunRefreshMessages(
                previous: self.messages,
                incoming: canonical,
                pendingLocalUserEchoIDs: Set(self.pendingLocalUserEchoMessageIDsByRunID.values))
        } else {
            Self.reconcileMessageIDs(previous: self.messages, incoming: incoming)
        }
        if !isDelta {
            nextMessages = self.retainingLocalMessages(
                in: nextMessages,
                for: request,
                canonical: canonical,
                retainsAnsweredTurn: retainsAnsweredTurn,
                unmatchedProvisionalFinalIDs: unmatchedProvisionalFinalIDs)
        }
        nextMessages = Self.dedupeMessages(nextMessages)
        self.applyOlderHistoryBoundary(
            payload,
            page: canonical,
            isDelta: isDelta,
            replacingCanonicalHistory: replacingCanonicalHistory,
            to: &nextMessages)
        self.provisionalOlderHistoryIDs.formIntersection(self.olderHistoryMessageIDs)
        self.historyRouteLocalUserEchoIDs.formIntersection(nextMessages.map(\.id))
        // An unchanged cursor is not a newer transcript projection. Incomplete reads must not fence
        // an older request that still owns a durable reply for the unanswered turn.
        if !retainsAnsweredTurn {
            if payload.deltaCursor != self.historyDeltaCursor {
                self.latestAppliedHistoryCursorRequestID = request.id
            }
            self.historyDeltaCursor = payload.deltaCursor
        }
        #if os(iOS)
        if replacingCanonicalHistory { self.pendingRewind?.historyRevision = payload.sessionRow?.lifecycleRevision }
        #endif
        self.historyRequiresCanonicalReplacement = false
        if self.historyCutsTranscript {
            self.historyCutsTranscript = false
            self.appliedTranscriptCuts += 1
        }
        self.historyDeltaMessageIDs = (isDelta || retainsAnsweredTurn ? self.historyDeltaMessageIDs : [])
            .union(canonical.map(\.id)).intersection(nextMessages.map(\.id))
        // Explicit idle includes terminal persistence. Only a current, complete
        // snapshot may retire narration absent from canonical history.
        let narrationSettled = payload.sessionInfo?.hasActiveRun == false &&
            payload.inFlightRun == nil &&
            request.runOwnershipGeneration == self.runOwnershipGeneration &&
            request.id >= self.latestAppliedRunSnapshotRequestID &&
            unmatchedProvisionalFinalIDs.isEmpty &&
            (isDelta || !preservingOptimisticLocalMessages || !incoming.isEmpty)
        replaceMessages(nextMessages, narrationSettled: narrationSettled)
        let heldByGateway = payload.heldInputRunIDs.intersection(self.outboxMessageIDsByCommandID.keys)
        self.gatewayHeldInputRunIDs.formUnion(heldByGateway)
        confirmOutboxCommands(
            in: incoming,
            cancelledInputs: payload.cancelledInputs.filter { self.outboxMessageIDsByCommandID[$0.key] != nil },
            consumedEventIDs: payload.consumedInputEventIDs.filter { self.outboxMessageIDsByCommandID[$0.key] != nil })
        self.prunePendingLocalUserEchoMessageIDs()
        self.clearProvisionalFinalMarkersAdoptedByHistory(incoming)
        self.pruneProvisionalFinalMessages()
        self.pruneRunMessageScopes()
        self.rescopeRunsAdoptedAfterHistoryRequest(request)
        if !isDelta { self.sessionId = payload.sessionId }
        self.applyInFlightRunSnapshot(payload, for: request)
        // Incomplete refreshes can arrive before durable assistant history.
        // The latest visible user turn must survive answered before it can reject older replies.
        let canInvalidateOlderHistory = if let latestUserTurn = request.latestUserTurn {
            Self.hasAnsweredUser(latestUserTurn, in: self.conversationMessages)
        } else {
            !Self.hasUnansweredLatestUser(in: self.conversationMessages)
        }
        if canInvalidateOlderHistory {
            self.markHistoryRequestApplied(request)
        }
        self.clearActiveSessionRunIndicatorIfLatestUserAnswered()
        let appliedThinkingLevel = !self.prefersExplicitThinkingLevel
            ? Self.normalizedThinkingLevel(payload.thinkingLevel)
            : nil
        if let level = appliedThinkingLevel {
            self.preferredThinkingLevel = level
            self.hasConfirmedThinkingLevel = true
            self.thinkingLevel = level
        }
        if syncThinkingOptions || appliedThinkingLevel != nil {
            syncThinkingLevelOptions()
        }
        // Live history is the source of truth: it clears the cached marker and
        // is written through so the next cold open pre-paints current rows.
        self.hasAppliedLiveHistory = true
        self.outboxRestoreEvidence.latestAppliedHistoryRequestID = request.id
        let entryIDs = Set(incoming.compactMap(\.branchEntryID))
        self.outboxRestoreEvidence.confirmedEntryIDs = isDelta
            ? self.outboxRestoreEvidence.confirmedEntryIDs.union(entryIDs) : entryIDs
        self.cancelTranscriptCacheRead()
        self.isShowingCachedTranscript = false
        self.recordTranscriptPresentationTarget(from: payload, isDelta: isDelta)
        self.syncSessionReactions()
        // An empty post-send refresh is incomplete by contract: reconciliation
        // preserves the visible transcript, so preserve its last canonical cache too.
        let isCompletePage = replacingCanonicalHistory || !preservingOptimisticLocalMessages || !incoming.isEmpty
        // A tail delta inherits its snapshot's coverage. A new incomplete anchor cannot prove absence.
        let coversHistory = isDelta ? self.outboxRestoreEvidence.latestLiveHistoryRequestID > 0 : isCompletePage
        let hasOlderPage = payload.hasMore ?? (payload.olderCursor != nil)
        if hasOlderPage || (!coversHistory && !retainsAnsweredTurn && payload.deltaCursor != nil) {
            self.outboxRestoreEvidence.latestLiveHistoryRequestID = 0
        } else {
            self.noteLiveHistoryPage(request.id, isComplete: coversHistory && !retainsAnsweredTurn)
        }
        if isCompletePage {
            // The cache store writes only gateway-derived rows. It filters
            // locally retained outbox bubbles until history proves their keys.
            // A stop or /btw answer the Gateway has not saved stays in the open chat only.
            persistTranscriptToCache(
                session: request.session,
                activeEntryID: payload.sessionRow?.activeLeafEntryId,
                messages: self.provisionalOlderHistoryIDs.isEmpty && self.provisionalFinalMessagesByID.isEmpty &&
                    self.sideQuestionIDsByReplyID.isEmpty
                    ? nextMessages : nextMessages.filter {
                        !self.isProvisionalHistoryRow($0.id) &&
                            !self.isUnsavedOpenChatRow($0)
                    },
                canonicalMessageIdempotencyKeys: isDelta
                    ? self.canonicalDeltaKeys(in: nextMessages)
                    : Set(incoming.compactMap(\.idempotencyKey)))
        }
        // Wholesale history replacement drops local-only queued bubbles;
        // re-adopt or re-append them from the durable outbox.
        restoreOutboxMessages(session: request.session)
        self.refreshProgressCard(from: payload.sessionInfo, for: request)
        self.applyDeferredExternalStateIfReady()
        return true
    }

    private func isUnsavedOpenChatRow(_ message: OpenClawChatMessage) -> Bool {
        (message.isInterruptedReply && self.provisionalFinalMessagesByID[message.id] != nil) ||
            self.sideExchangeMessageIDs.contains(message.id)
    }

    private func canonicalDeltaKeys(in messages: [OpenClawChatMessage]) -> Set<String> {
        let canonicalIDs = self.historyDeltaMessageIDs
        var keys = Set<String>()
        for index in messages.indices {
            if let key = messages[index].idempotencyKey, canonicalIDs.contains(messages[index].id) {
                keys.insert(key)
            }
        }
        return keys
    }

    private func retainingLocalMessages(
        in reconciled: [OpenClawChatMessage],
        for request: HistoryRequest,
        canonical: [OpenClawChatMessage],
        retainsAnsweredTurn: Bool,
        unmatchedProvisionalFinalIDs: Set<UUID>) -> [OpenClawChatMessage]
    {
        var retainedMessageIDs = unmatchedProvisionalFinalIDs
        let sideExchangeIDs = self.sideExchangeMessageIDs
        retainedMessageIDs.formUnion(sideExchangeIDs)
        if retainsAnsweredTurn {
            var start = max(
                self.messages.startIndex,
                Self.indexAfterLatestUserTurn(request.latestUserTurn, in: self.messages) - 1)
            let pageIDs = Set(canonical.map(\.id))
            if let lastOnPage = self.messages.lastIndex(where: { pageIDs.contains($0.id) }) {
                start = min(start, self.messages.index(after: lastOnPage))
            }
            retainedMessageIDs.formUnion(self.messages[start...].map(\.id))
        }
        if request.historyMutationGeneration != self.historyMutationGeneration {
            for id in request.changedMessageIDs(in: self.messages) {
                if self.provisionalFinalMessagesByID[id] == nil || unmatchedProvisionalFinalIDs.contains(id) {
                    retainedMessageIDs.insert(id)
                }
            }
        }
        retainedMessageIDs.formUnion(self.outboxCommandIDsByMessageID.keys)
        retainedMessageIDs.formUnion(self.pendingLocalUserEchoMessageIDsByRunID.values)
        retainedMessageIDs.formUnion(self.historyRouteLocalUserEchoIDs)
        retainedMessageIDs.formUnion(optimisticSendMessageID.map { [$0] } ?? [])
        guard !retainedMessageIDs.isEmpty else { return reconciled }
        var nextMessages = reconciled
        // With no shared row left to anchor to, only time can keep a side exchange above newer turns.
        let previousIDs = Set(self.messages.map(\.id))
        let sideExchanges = self.messages.filter { sideExchangeIDs.contains($0.id) }
        if let askedAt = sideExchanges.last(where: { $0.role.lowercased() == "user" })?.timestamp,
           !reconciled.contains(where: { previousIDs.contains($0.id) }),
           let newer = reconciled.firstIndex(where: { ($0.timestamp ?? 0) > askedAt })
        {
            nextMessages.insert(contentsOf: sideExchanges, at: newer)
        }
        let lastAnswerIndex = self.messages.lastIndex {
            unmatchedProvisionalFinalIDs.contains($0.id) || sideExchangeIDs.contains($0.id)
        }
        let placedRetainedIDs = lastAnswerIndex.map { index in
            Set(self.messages[...index].map(\.id)).intersection(retainedMessageIDs)
        } ?? []
        nextMessages = Self.insertingRetainedMessages(placedRetainedIDs, from: self.messages, into: nextMessages)
        let reconciledMessageIDs = Set(nextMessages.map(\.id))
        nextMessages.append(contentsOf: self.messages.filter { message in
            retainedMessageIDs.contains(message.id) && !reconciledMessageIDs.contains(message.id)
        })
        return nextMessages
    }

    #if os(iOS)
    private func settingsAreUnchanged(since request: HistoryRequest) -> Bool {
        !self.isUpdatingSessionSettings &&
            request.settingsPatchRevision ==
            self.settingsPatchRevisionsByTarget[self.currentModelPatchTarget(), default: 0]
    }
    #endif

    private func applyHistorySessionInfo(_ payload: OpenClawChatHistoryPayload, for request: HistoryRequest) {
        let reasoningLevel = payload.sessionInfo?.reasoningLevel
        if let key = self.currentSessionEntry()?.key,
           let index = self.sessions.firstIndex(where: { $0.key == key })
        {
            if let reasoningLevel { self.sessions[index].reasoningLevel = reasoningLevel }
            #if os(iOS)
            if self.isLoading, !self.hasCurrentSessionMetadata, self.settingsAreUnchanged(since: request),
               let row = payload.sessionRow,
               self.matchesCurrentSessionKey(incoming: row.key, agentId: row.agentId, current: self.sessionKey),
               (row.updatedAt ?? 0) >= (self.sessions[index].updatedAt ?? 0),
               row.model != self.sessions[index].model || row.modelProvider != self.sessions[index].modelProvider
            {
                self.updateCurrentSessionModel(
                    modelID: row.model,
                    modelProvider: row.modelProvider,
                    sessionKey: key,
                    agentID: row.agentId,
                    syncSelection: false)
            }
            #endif
            return
        }
        // An older chat can sit outside the capped roster; its history row still carries the title and project.
        if var row = payload.sessionRow,
           self.matchesCurrentSessionKey(incoming: row.key, current: self.sessionKey),
           (row.updatedAt ?? 0) >= (self.retainedActiveSession?.updatedAt ?? 0)
        {
            row.agentId = OpenClawChatSessionKey.agentID(from: row.key) ?? row.agentId
            row.reasoningLevel = reasoningLevel ?? self.retainedActiveSession?.reasoningLevel
            self.retainedActiveSession = row
        } else if let reasoningLevel {
            var entry = self.retainedActiveSession ?? OpenClawChatSessionEntry(key: self.sessionKey)
            entry.reasoningLevel = reasoningLevel
            self.retainedActiveSession = entry
        }
    }

    private func provisionalFinalMessagesMissing(
        from incoming: [OpenClawChatMessage]) -> [OpenClawChatMessage]
    {
        // Adoption above assigns each canonical row at most one provisional ID.
        // Re-matching by content here could consume a second, distinct reply.
        let incomingMessageIDs = Set(incoming.map(\.id))
        return self.messages.filter { message in
            self.provisionalFinalMessagesByID[message.id] != nil && !incomingMessageIDs.contains(message.id)
        }
    }

    private func rescopeRunsAdoptedAfterHistoryRequest(_ request: HistoryRequest) {
        for runId in self.pendingRuns {
            let scope = self.runMessageScopesByRunID[runId]
            if !request.pendingRunIDs.contains(runId) || scope?.latestUserTurn == nil {
                self.runMessageScopesByRunID[runId] = self.currentRunMessageScope()
            }
        }
    }
}
