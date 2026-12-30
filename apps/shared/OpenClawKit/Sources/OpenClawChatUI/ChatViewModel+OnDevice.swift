import Foundation

extension OpenClawChatViewModel {
    private var onDeviceStore: OpenClawChatSQLiteTranscriptCache? {
        self.outbox as? OpenClawChatSQLiteTranscriptCache
    }

    public func attachOnDeviceAnswers(_ answers: OpenClawOnDeviceAnswers) {
        self.onDeviceAnswers = answers
        answers.viewModel = self
        self.loadOnDeviceTurns()
    }

    private var onDeviceChat: OpenClawOnDeviceAnswers.Chat? {
        guard let onDeviceStore else { return nil }
        let session = self.currentSessionSnapshot()
        let agentID = self.outboxAgentID(for: session)
        return self.outboxDeliverySessionKey(for: session, agentID: agentID).map {
            .init(gatewayID: onDeviceStore.gatewayID, sessionKey: $0, agentID: agentID)
        }
    }

    func loadOnDeviceTurns() {
        guard let onDeviceAnswers, let onDeviceStore, !self.usesWebConversation, let chat = self.onDeviceChat
        else { return }
        onDeviceAnswers.load(sessionKey: chat.sessionKey, store: onDeviceStore)
    }

    var onDeviceTurns: [OpenClawOnDeviceTurn] {
        guard let onDeviceAnswers, onDeviceAnswers.hasTurns, let chat = self.onDeviceChat else { return [] }
        return onDeviceAnswers.turns(in: chat)
    }

    var onDeviceAnsweringMessageID: UUID? {
        guard let id = self.onDeviceAnswers?.answering?.commandID else { return nil }
        return self.outboxMessageIDsByCommandID[id]
    }

    func canAnswerOnDevice(_ messageID: UUID) -> Bool {
        guard let onDeviceAnswers, onDeviceAnswers.isEnabled, !self.healthOK, !self.isTransportDetached,
              self.onDeviceEligibleMessageIDs.contains(messageID),
              self.outboxStatesByMessageID[messageID] == .queued,
              self.onDeviceRefusal(messageID) == nil,
              self.lastRecordedMessageID(before: messageID) != nil else { return false }
        return onDeviceAnswers.canStart
    }

    /// Nil in a chat the Gateway has not recorded yet. It exists only as its queued messages, so answering the
    /// last one here would leave no way back to it.
    private func lastRecordedMessageID(before messageID: UUID) -> String? {
        self.messages.prefix { $0.id != messageID }.last { $0.transcriptMessageID != nil }?.transcriptMessageID
    }

    private func onDeviceRefusal(_ messageID: UUID) -> OpenClawOnDeviceModelError? {
        self.outboxCommandIDsByMessageID[messageID].flatMap { self.onDeviceAnswers?.refusals[$0] }
    }

    /// Why this device leaves the message to the agent, next to “Queued”.
    func onDeviceRefusalNote(_ messageID: UUID, agentName: String? = nil) -> String? {
        guard !self.healthOK, let onDeviceAnswers, let reason = self.onDeviceRefusal(messageID) else { return nil }
        guard reason == .needsAgent else {
            return String(format: String(localized: "This %@ can’t answer it"), onDeviceAnswers.deviceName)
        }
        return agentName.map { String(format: String(localized: "Needs %@"), $0) }
            ?? String(localized: "Needs your agent")
    }

    func answerOnDeviceAction(_ messageID: UUID) -> (title: String, start: @MainActor () -> Void)? {
        guard self.canAnswerOnDevice(messageID), let name = self.onDeviceAnswers?.deviceName else { return nil }
        return (
            String(format: String(localized: "Answer on this %@"), name),
            { [weak self] in self?.answerOnDevice(messageID) })
    }

    func answerOnDevice(_ messageID: UUID) {
        guard self.canAnswerOnDevice(messageID), let onDeviceAnswers, let onDeviceStore,
              let commandID = self.outboxCommandIDsByMessageID[messageID], let chat = self.onDeviceChat,
              let afterMessageID = self.lastRecordedMessageID(before: messageID) else { return }
        let history = self.onDeviceHistory(before: messageID)
        let messages = self.messages
        // The saved copy of a long chat starts later than the chat does, and a huge message is only a placeholder.
        let isComplete = messages.first { $0.transcriptMessageID != nil }?.sourceMetadata?.seq == 1 &&
            !messages.contains(where: \.isTruncated)
        onDeviceAnswers.answer(
            commandID: commandID,
            messageID: messageID,
            afterMessageID: afterMessageID,
            sessionKey: chat.sessionKey,
            agentID: chat.agentID,
            store: onDeviceStore)
        { question, contextTokens, historyScale in
            let quoted = question.replyToID.flatMap { id in messages.first { $0.transcriptMessageID == id } }
                .map { ChatMessageVisibleText.visibleText(in: $0).prefix(1000) }
            return OpenClawOnDevicePrompt.make(
                question: quoted.map { "In reply to: “\($0)”\n\n\(question.text)" } ?? question.text,
                history: history,
                historyIsComplete: isComplete,
                contextTokens: contextTokens,
                historyScale: historyScale)
        }
        self.markTimelineChanged()
    }

    private func onDeviceHistory(before messageID: UUID) -> [OpenClawOnDevicePrompt.Message] {
        self.addingOnDeviceTurns(to: self.transcriptMessages).prefix { $0.id != messageID }.compactMap { message in
            let role = message.role.lowercased()
            guard role == "user" || role == "assistant", !message.isNestedToolActivity else { return nil }
            let text = ChatMessageVisibleText.visibleText(in: message).trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : .init(role: role == "user" ? .person : .reply, text: text)
        }
    }

    func onDeviceAnswerSettled(in chat: OpenClawOnDeviceAnswers.Chat, failure: (any Error)?) {
        self.markTimelineChanged()
        self.flushOutboxIfNeeded()
        guard let failure, !(failure is CancellationError), self.onDeviceChat?.matches(chat) == true,
              let name = self.onDeviceAnswers?.deviceName else { return }
        if failure as? OpenClawOnDeviceModelError == .notSaved {
            self.errorText = String(localized: "The answer couldn’t be saved. Your message is still queued.")
            return
        }
        let format = failure as? OpenClawOnDeviceModelError == .timedOut
            ? String(localized: "This %@ took too long to answer.")
            : String(localized: "This %@ couldn’t answer. Try again.")
        self.errorText = String(format: format, name)
    }

    func deleteOnDeviceTurn(_ turnID: String) {
        guard let onDeviceAnswers, let onDeviceStore else { return }
        Task {
            guard await onDeviceStore.deleteOnDeviceTurn(id: turnID) else {
                self.errorText = String(localized: "Couldn’t delete the message. Try again.")
                return
            }
            onDeviceAnswers.remove(turnID)
        }
    }

    func deleteOnDeviceTurns(sessionKey: String, agentID: String?) {
        guard let onDeviceAnswers, let onDeviceStore else { return }
        onDeviceAnswers.removeAll(sessionKey: sessionKey, agentID: agentID, store: onDeviceStore)
    }

    /// Moves the question back to the ordinary queue. The local answer goes with it, so a question has one answer.
    func sendOnDeviceTurnToAgent(_ turnID: String) {
        guard let onDeviceAnswers, let turn = self.onDeviceTurns.first(where: { $0.id == turnID }) else { return }
        let session = self.currentSessionSnapshot()
        onDeviceAnswers.remove(turn.id)
        Task {
            let accepted = await self.enqueueOutboxCommand(
                text: turn.question,
                draftInput: nil,
                draftRevision: nil,
                draftComposerKey: self.visibleComposerKey,
                replyToId: turn.replyToID,
                replacingOnDeviceTurn: turn.id,
                session: session)
            if !accepted { onDeviceAnswers.putBack(turn) }
        }
    }

    /// Places each local turn at the time it was asked. It is a projection for the reader and the local model:
    /// history, the transcript cache, exports and the Gateway never include it.
    func addingOnDeviceTurns(to messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        let turns = self.onDeviceTurns
        let answering = self.onDeviceAnswers?.answering
        guard !turns.isEmpty || answering != nil else { return messages }
        let replaced = Set(turns.map(\.outboxKey))
        var rows = messages.filter { message in !(message.idempotencyKey.map(replaced.contains) ?? false) }
        for turn in turns {
            guard let anchor = rows.lastIndex(where: { $0.transcriptMessageID == turn.afterMessageID })
            else { continue }
            let askedAt = turn.askedAt * 1000
            let byTime = rows.lastIndex { ($0.timestamp ?? .infinity) <= askedAt } ?? 0
            rows.insert(contentsOf: turn.messages, at: max(byTime, anchor) + 1)
        }
        // The answer being written has the row it keeps once finished, so the question above it never resizes.
        if let answering, !turns.contains(where: { $0.id == answering.commandID }),
           let asked = self.onDeviceAnsweringMessageID, let question = rows.lastIndex(where: { $0.id == asked })
        {
            var answer = OpenClawChatMessage(
                id: answering.answerMessageID, role: "assistant", content: [], timestamp: rows[question].timestamp)
            answer.presentationOnDeviceTurnID = answering.commandID
            rows.insert(answer, at: question + 1)
        }
        return rows
    }
}

extension OpenClawOnDeviceTurn {
    fileprivate var messages: [OpenClawChatMessage] {
        [
            self.message(role: "user", text: self.question, id: self.questionMessageID),
            self.message(role: "assistant", text: self.answer, id: self.answerMessageID),
        ]
    }

    private func message(role: String, text: String, id: UUID) -> OpenClawChatMessage {
        var message = OpenClawChatMessage(
            id: id,
            role: role,
            content: [OpenClawChatMessageContent(type: "text", text: text)],
            timestamp: self.askedAt * 1000)
        message.presentationOnDeviceTurnID = self.id
        return message
    }
}
