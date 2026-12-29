import Foundation
import OpenClawKit
import OpenClawProtocol

extension OpenClawChatViewModel {
    private struct ProgressCardRequest {
        let session: SessionSnapshot
        let id: UInt64
        let generation: UInt64
        let pendingRuns: Set<String>
    }

    @discardableResult
    func handleProgressCardChanged(_ event: ProgressCardChangedEvent) -> Task<Void, Never>? {
        let session = self.currentSessionSnapshot()
        let target = self.progressCardTarget(for: session)
        let canonical = target?.sessionKey ?? session.key
        let owner = target?.agentID ?? session.deliveryAgentID
        let matchesGlobalCardID = canonical == "global" && owner.map {
            event.sessionkey == "agent:\($0):global"
        } == true
        guard matchesGlobalCardID || Self.matchesCurrentSessionKey(
            incoming: event.sessionkey,
            current: canonical,
            mainSessionKey: self.resolvedMainSessionKey,
            activeAgentId: owner)
        else { return nil }

        // Global and ordinary rows can share a wire key. Events invalidate; only the
        // captured target's get response may publish or clear its durable card.
        return self.scheduleProgressCardFetch(for: session)
    }

    @discardableResult
    func scheduleProgressCardFetch(for session: SessionSnapshot? = nil) -> Task<Void, Never>? {
        let session = session ?? self.currentSessionSnapshot()
        guard self.isCurrentSession(session) else { return nil }
        self.loadedProgressCardTarget = nil
        self.lastIssuedProgressCardRequestID &+= 1
        let request = ProgressCardRequest(
            session: session,
            id: self.lastIssuedProgressCardRequestID,
            generation: self.progressCardGeneration,
            pendingRuns: self.pendingRuns)
        return Task { [weak self] in
            guard let self else { return }
            let storeAvailable = await self.transport.gatewayAdvertisesMethod("progressCard.get")
            let refreshAvailable = await self.transport.gatewayAdvertisesMethod("progressCard.refresh")
            guard self.isCurrentProgressCardRequest(request) else { return }
            self.progressCardStoreAvailable = storeAvailable
            self.progressCardRefreshAvailable = refreshAvailable == true
            // Gateways without the durable store reject the fetch outright
            // (2026.7.x: "missing scope: operator.admin"); the legacy
            // stream:"plan" fallback owns the card there.
            guard storeAvailable != false else { return }
            await self.fetchProgressCard(request)
        }
    }

    func refreshProgressCard(from info: OpenClawChatSessionInfo?, for request: HistoryRequest) {
        // History may finish on an old physical route. Its canonical target is
        // reusable only within the session and progress generation that admitted it.
        guard request.progressCardGeneration == self.progressCardGeneration,
              self.isCurrentSession(request.session)
        else { return }
        self.preparedProgressCardTarget = nil
        if let key = info?.key,
           let owner = info?.agentId ?? OpenClawChatSessionKey.agentID(from: key),
           request.session.deliveryAgentID == nil || request.session.deliveryAgentID == owner,
           key == "global" || OpenClawChatSessionKey.agentID(from: key) == owner
        {
            self.preparedProgressCardTarget = (
                request.session,
                request.progressCardGeneration,
                OpenClawChatSessionTarget(sessionKey: key, agentID: owner))
        }
        let isRunning = self.hasBlockingRunActivity && info?.hasActiveRun == true
        let loaded = self.loadedProgressCardTarget
        if !isRunning || loaded?.generation != self.progressCardGeneration ||
            loaded?.pendingRuns != self.pendingRuns || loaded?.target != self.progressCardTarget(for: request.session)
        {
            self.scheduleProgressCardFetch(for: request.session)
        }
        self.watchSessionPullRequests()
    }

    func invalidateProgressCardTarget() {
        self.progressCardGeneration &+= 1
        self.preparedProgressCardTarget = nil
        self.finishProgressCardRefresh()
    }

    /// Clears the saved card for every viewer of this session, as the web client's bin does.
    func clearSavedProgressCard() {
        let session = self.currentSessionSnapshot()
        guard let card = self.progressCard,
              let target = self.progressCardTarget(for: session), let owner = target.agentID
        else { return }
        Task { [weak self] in
            do {
                try await self?.transport.clearProgressCard(
                    sessionKey: target.sessionKey,
                    agentID: owner,
                    expectedRevision: card.revision)
                // The change event can be lost across a reconnect; the read decides.
                self?.scheduleProgressCardFetch(for: session)
            } catch {
                guard let self, self.isCurrentSession(session), !(error is CancellationError) else { return }
                self.errorText = String(localized: "Couldn’t clear the plan.")
            }
        }
    }

    /// Asks the agent to bring the card up to date. The new card arrives as a change event.
    func requestProgressCardRefresh() {
        let session = self.currentSessionSnapshot()
        guard !self.progressCardRefreshPending,
              let target = self.progressCardTarget(for: session), let owner = target.agentID
        else { return }
        self.progressCardRefreshPending = true
        // A refresh whose answer never came may still be running. Until a new card settles it, a retry
        // repeats the same key so the Gateway does not start the work twice. The web client does the same.
        let retry = self.progressCardRefreshIntent != nil
        var intent = self.progressCardRefreshIntent ?? (
            key: UUID().uuidString, baseline: self.progressCard?.revision ?? 0, accepted: false)
        intent.accepted = false
        self.progressCardRefreshIntent = intent
        let key = intent.key
        // A repeated request is only acknowledged again: it does not replay a change event that was missed,
        // so the saved card is read to let a newer revision settle the refresh.
        if retry { self.scheduleProgressCardFetch(for: session) }
        self.progressCardRefreshTask = Task { [weak self] in
            do {
                let receipt = try await self?.transport.refreshProgressCard(
                    sessionKey: target.sessionKey,
                    agentID: owner,
                    idempotencyKey: key)
                guard let receipt, !Task.isCancelled,
                      var acceptedIntent = self?.progressCardRefreshIntent, acceptedIntent.key == key else { return }
                // Copy before mutation so tuple writeback cannot overlap a property read.
                acceptedIntent.baseline = max(acceptedIntent.baseline, receipt.revision)
                acceptedIntent.accepted = true
                self?.progressCardRefreshIntent = acceptedIntent
                // A change read can beat acceptance; only a post-baseline card settles this intent.
                self?.reconcileProgressCardRefresh()
                guard self?.progressCardRefreshPending == true else { return }
                let timeoutMs = NativeTimeouts.milliseconds("chat.progressCardRefresh", default: 120_000)
                try await Task.sleep(for: .milliseconds(timeoutMs))
            } catch {
                guard !Task.isCancelled else { return }
                if !(error is CancellationError) {
                    // The Gateway says this attempt ended without a new card: the next tap is new work.
                    if (error as? GatewayResponseError)?.details["code"]?.value as? String
                        == "PROGRESS_CARD_REFRESH_TERMINAL"
                    {
                        self?.progressCardRefreshIntent = nil
                    }
                    self?.errorText = String(localized: "Couldn’t refresh the plan.")
                }
            }
            self?.progressCardRefreshPending = false
        }
    }

    private func reconcileProgressCardRefresh() {
        guard let intent = self.progressCardRefreshIntent, intent.accepted,
              let revision = self.progressCard?.revision, revision > intent.baseline
        else { return }
        self.finishProgressCardRefresh()
    }

    private func finishProgressCardRefresh() {
        self.progressCardRefreshTask?.cancel()
        self.progressCardRefreshTask = nil
        self.progressCardRefreshPending = false
        self.progressCardRefreshIntent = nil
    }

    func clearProgressCard() {
        self.invalidateProgressCardTarget()
        self.applyProgressCard(nil)
    }

    private func progressCardTarget(for session: SessionSnapshot) -> OpenClawChatSessionTarget? {
        if let prepared = self.preparedProgressCardTarget,
           prepared.generation == self.progressCardGeneration,
           self.isCurrentSession(prepared.session)
        {
            return prepared.target
        }
        // A literal global key and selected owner are already canonical;
        // aliases wait for admitted history instead of guessing a main key.
        guard session.key == "global", let owner = session.deliveryAgentID else { return nil }
        return OpenClawChatSessionTarget(sessionKey: "global", agentID: owner)
    }

    private func fetchProgressCard(_ request: ProgressCardRequest) async {
        let session = request.session
        guard let target = self.progressCardTarget(for: session), let owner = target.agentID else {
            self.logDiagnostic("chat.ui progress card waits for canonical history identity")
            return
        }
        let expectedKey = target.sessionKey == "global" ? "agent:\(owner):global" : target.sessionKey
        do {
            let card = try await self.transport.fetchProgressCard(
                sessionKey: target.sessionKey,
                agentID: owner)
            guard self.isCurrentProgressCardRequest(request) else { return }
            if let card, card.sessionkey != expectedKey {
                self.logDiagnostic("chat.ui progress card response rejected: session identity changed")
                return
            }
            self.applyProgressCard(card)
            if card != nil {
                self.loadedProgressCardTarget = (request.generation, request.pendingRuns, target)
            }
            if self.errorText == OpenClawChatTransportUpgradeMessage.progressCardAgentScope {
                self.errorText = nil
            }
        } catch {
            guard self.isCurrentProgressCardRequest(request) else { return }
            if let response = error as? GatewayResponseError,
               response.details["code"]?.stringValue == "SESSION_PARTICIPATION_REQUIRED"
            {
                self.applyProgressCard(nil)
            }
            if error is OpenClawChatProgressCardError, self.errorText == nil {
                self.errorText = error.localizedDescription
            }
            // Unsupported or transient refresh failures retain the last durable card.
            // Explicit denial removes its content while preserving the canonical retry target.
            self.logDiagnostic(
                "chat.ui progress card fetch failed sessionKey=\(session.key) "
                    + "error=\(error.localizedDescription)")
        }
    }

    private func isCurrentProgressCardRequest(_ request: ProgressCardRequest) -> Bool {
        self.progressCardGeneration == request.generation &&
            self.lastIssuedProgressCardRequestID == request.id &&
            self.isCurrentSession(request.session)
    }

    func applyProgressCard(_ card: ProgressCard?) {
        let normalized = Self.normalizedProgressCard(card)
        let previousPresentation = Self.progressCardPresentation(self.progressCard)
        let presentation = Self.progressCardPresentation(normalized)
        let presentationChanged = previousPresentation != presentation
        guard presentationChanged ||
            self.progressCard?.sessionkey != normalized?.sessionkey ||
            self.progressCard?.revision != normalized?.revision
        else { return }
        self.progressCard = normalized
        self.reconcileProgressCardRefresh()
        if presentationChanged {
            self.markTimelineChanged()
        }
    }

    private static func normalizedProgressCard(_ card: ProgressCard?) -> ProgressCard? {
        guard let card else { return nil }
        let markdown = card.markdown?.trimmingCharacters(in: .whitespacesAndNewlines)
        return markdown?.isEmpty == false || card.steps?.isEmpty == false ? card : nil
    }

    private static func progressCardPresentation(_ card: ProgressCard?) -> [String]? {
        guard let card else { return nil }
        return [card.markdown == nil ? "0" : "1", card.markdown ?? ""] +
            (card.steps ?? []).flatMap { [$0.step, $0.status.rawValue] }
    }

    static func parseLegacyProgressCardSteps(_ value: AnyCodable?) -> [ProgressCardStep] {
        guard let rawItems = value?.arrayValue else { return [] }
        return rawItems.compactMap { Self.parseLegacyProgressCardStep($0.value) }
    }

    private static func parseLegacyProgressCardStep(_ rawValue: Any) -> ProgressCardStep? {
        let value = (rawValue as? AnyCodable) ?? AnyCodable(rawValue)
        if let legacyStep = value.stringValue {
            return self.makeLegacyProgressCardStep(text: legacyStep, status: .pending)
        }
        guard let fields = value.dictionaryValue,
              let text = fields["step"]?.stringValue,
              let rawStatus = fields["status"]?.stringValue,
              let status = ProgressCardStepStatus(rawValue: rawStatus)
        else {
            return nil
        }
        return self.makeLegacyProgressCardStep(text: text, status: status)
    }

    private static func makeLegacyProgressCardStep(
        text: String,
        status: ProgressCardStepStatus) -> ProgressCardStep?
    {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return ProgressCardStep(step: trimmed, status: status)
    }
}

/// Session-run activity indicator for runs without a chat snapshot.
extension OpenClawChatViewModel {
    func updateActiveSessionRunWithoutChatSnapshot(_ active: Bool) {
        guard self.hasActiveSessionRunWithoutChatSnapshot != active else { return }
        self.hasActiveSessionRunWithoutChatSnapshot = active
        if active {
            self.armActiveSessionRunIndicatorTimeout()
        } else {
            self.activeSessionRunIndicatorTimeoutTask?.cancel()
            self.activeSessionRunIndicatorTimeoutTask = nil
        }
        self.markTimelineChanged()
    }

    private func armActiveSessionRunIndicatorTimeout() {
        self.activeSessionRunIndicatorTimeoutTask?.cancel()
        let timeoutMs = self.pendingRunWaitTimeoutMs
        self.activeSessionRunIndicatorTimeoutTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(timeoutMs))
            } catch {
                return
            }
            await MainActor.run {
                self?.updateActiveSessionRunWithoutChatSnapshot(false)
            }
        }
    }

    func clearActiveSessionRunIndicatorIfLatestUserAnswered() {
        guard self.hasActiveSessionRunWithoutChatSnapshot,
              !Self.hasUnansweredLatestUser(in: self.conversationMessages)
        else { return }
        self.updateActiveSessionRunWithoutChatSnapshot(false)
    }
}
