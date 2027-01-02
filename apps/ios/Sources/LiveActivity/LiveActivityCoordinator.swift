import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol

/// Feeds the Live Activity from the app: the open chat's turn, its approval, voice chat, the
/// connection and the agent's identity. No view owns this, because chat, Control and iPad can all
/// start work or Talk.
@MainActor
final class LiveActivityCoordinator {
    private weak var appModel: NodeAppModel?
    private var observationGeneration = 0

    func start(appModel: NodeAppModel) {
        guard self.appModel == nil else { return }
        self.appModel = appModel
        OpenClawActivityIntentRouter.handler = { [weak appModel] command in
            guard let appModel else { return }
            await Self.perform(command, appModel: appModel)
        }
        LiveActivityManager.shared.onPreferenceChange = { [weak self] in
            self?.preferenceChanged()
        }
        self.preferenceChanged()
    }

    private func preferenceChanged() {
        self.observationGeneration &+= 1
        guard LiveActivityPreference.isEnabled else { return }
        let generation = self.observationGeneration
        self.observeContext(generation: generation)
        self.observeVoice(generation: generation)
        self.observeAudioLevel(generation: generation)
        self.observeProducerAvailability(generation: generation)
    }

    // MARK: - Turn

    private func observeContext(generation: Int) {
        guard self.observationGeneration == generation, let appModel else { return }
        let input = withObservationTracking {
            let owner = appModel.chatPresentation
            return (
                Self.turnInput(appModel: appModel),
                owner.presentationAgentName,
                owner.presentationAgentBadge,
                owner.presentationAgentAvatar,
                owner.presentationAgentID)
        } onChange: { [weak self] in
            Task { @MainActor in self?.observeContext(generation: generation) }
        }
        LiveActivityManager.shared.updateContext(
            input.0,
            agentName: input.1,
            badge: input.2,
            avatar: input.3,
            agentID: input.4)
    }

    static func turnInput(appModel: NodeAppModel) -> LiveActivityTurnInput? {
        guard let viewModel = appModel.chatPresentation.viewModel else { return nil }
        var turn = viewModel.liveTurn
        turn.sessionTitle = viewModel.currentSessionEntry().flatMap(SessionPresentation.lockScreenTitle)
        let approval = appModel.pendingApproval(
            forSession: turn.sessionKey,
            agentID: appModel.chatPresentation.presentationAgentID).map { item in
            Self.approvalInput(item.prompt)
        }
        return LiveActivityTurnInput(
            turn: turn,
            approval: approval,
            isConnected: appModel.isOperatorGatewayConnected)
    }

    static func approvalInput(_ prompt: NodeAppModel.ExecApprovalPrompt) -> LiveActivityApprovalInput {
        let isCommand = prompt.kind == nil || prompt.kind == ApprovalKind.exec.rawValue
        let command = isCommand ? (prompt.commandPreview ?? prompt.commandText).trimmedNonEmpty : nil
        return LiveActivityApprovalInput(
            id: prompt.id,
            command: command,
            summary: prompt.descriptionText?.trimmedNonEmpty,
            allowedDecisions: prompt.requiresLoginReview ? prompt.cardDecisions.map(\.rawValue) : prompt
                .allowedDecisions)
    }

    // MARK: - Voice

    private func observeVoice(generation: Int) {
        guard self.observationGeneration == generation, let appModel else { return }
        let input = withObservationTracking {
            Self.voiceInput(appModel: appModel)
        } onChange: { [weak self] in
            Task { @MainActor in self?.observeVoice(generation: generation) }
        }
        LiveActivityManager.shared.updateVoice(input)
    }

    static func voiceInput(appModel: NodeAppModel) -> LiveActivityVoiceInput? {
        let talk = appModel.talkMode
        guard talk.isEnabled else { return nil }
        return LiveActivityVoiceInput(
            isListening: talk.isListening,
            isSpeaking: talk.isSpeaking,
            isMuted: talk.isMicrophoneMuted,
            samples: nil)
    }

    private func observeAudioLevel(generation: Int) {
        guard self.observationGeneration == generation, let appModel else { return }
        let level = withObservationTracking {
            appModel.talkMode.isSpeaking ? appModel.talkMode.playbackLevel :
                appModel.talkMode.isListening ? appModel.talkMode.micLevel : nil
        } onChange: { [weak self] in
            Task { @MainActor in self?.observeAudioLevel(generation: generation) }
        }
        LiveActivityManager.shared.updateVoiceLevel(level)
    }

    // MARK: - Producer availability

    private func observeProducerAvailability(generation: Int) {
        guard self.observationGeneration == generation, let appModel else { return }
        let available = withObservationTracking {
            !appModel.isBackgrounded && appModel.isOperatorGatewayConnected
        } onChange: { [weak self] in
            Task { @MainActor in self?.observeProducerAvailability(generation: generation) }
        }
        LiveActivityManager.shared.setProducerCanRenew(available)
    }

    // MARK: - Buttons

    static func perform(_ command: OpenClawActivityIntentRouter.Command, appModel: NodeAppModel) async {
        switch command {
        case let .approval(id, decision):
            guard let item = appModel.pendingExecApprovalInboxItems.first(where: {
                ExecApprovalIdentifier.matches($0.prompt.id, id)
            }) else { return }
            let answer: ApprovalDecision = decision == .allowOnce ? .allowOnce : .deny
            // The Gateway accepts only the decisions the request lists.
            guard item.prompt.cardDecisions.contains(answer) else { return }
            await appModel.resolveSessionApproval(item, decision: answer)
        case .toggleMute:
            await appModel.talkMode.setMicrophoneMuted(!appModel.talkMode.isMicrophoneMuted)
        case .endCall:
            appModel.setTalkEnabled(false)
        case let .stopWork(sessionKey):
            guard let chat = appModel.chatPresentation.viewModel, chat.liveTurn.sessionKey == sessionKey,
                  chat.liveTurn.isActive, appModel.talkMode.isEnabled else { return }
            chat.abort()
            LiveActivityManager.shared.workStoppedByUser()
        case let .answerQuestion(id, optionNumber):
            await appModel.chatPresentation.viewModel?.answerLiveQuestion(id: id, optionNumber: optionNumber)
        }
    }
}
