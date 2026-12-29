import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

enum ChatSideChat {
    static func title(_ title: String?) -> String {
        let prefix = String(localized: "Side chat")
        guard let title, !title.isEmpty, title != prefix else { return prefix }
        return "\(prefix) · \(title)"
    }

    static func canCreate(scopes: Set<String>) -> Bool {
        !scopes.isDisjoint(with: ["operator.admin", "operator.write", "operator.sessions.write"])
    }

    static func supportedRoute(on gateway: GatewayNodeSession, gatewayID: String) async -> GatewayNodeSessionRoute? {
        guard let route = await gateway.currentRoute(ifGatewayID: gatewayID),
              await gateway.supportsServerMethod("sessions.create", ifCurrentRoute: route) == true,
              await gateway.supportsServerCapability(.sessionSideChat, ifCurrentRoute: route) == true,
              let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: route),
              self.canCreate(scopes: scopes) else { return nil }
        return route
    }

    static func creationFailure(_ error: Error) -> String {
        if let refusal = error as? GatewayResponseError {
            if refusal.isAuthorizationFailure || refusal.code == "FORBIDDEN" {
                return String(localized: "Side chat needs write access. Ask the session owner for permission.")
            }
            if refusal.code == "UNAVAILABLE" || refusal.retryable == true {
                return String(localized: "Side chat is temporarily unavailable. Try again in a moment.")
            }
            return String(localized: "This conversation can’t start a side chat. Try a new chat instead.")
        }
        return String(localized: "Couldn’t open Side chat. Check your Gateway connection and try again.")
    }

    static func request(
        target: OpenClawChatSessionTarget,
        running: Bool,
        incognito: Bool) -> OpenClawChatGatewayRequest
    {
        let fork = OpenClawChatGatewayRequests.forkSession(
            parentSessionKey: target.sessionKey,
            agentID: target.agentID ?? OpenClawChatSessionKey.agentID(from: target.sessionKey),
            fromLastCompleted: running)
        var params = fork.params
        params["surface"] = AnyCodable("side-chat")
        if incognito { params["incognito"] = AnyCodable(true) }
        return OpenClawChatGatewayRequest(method: fork.method, params: params, timeoutMs: fork.timeoutMs)
    }
}

@MainActor
struct ChatSideChatVisit: Identifiable {
    let id = UUID()
    let model: OpenClawChatViewModel
    private let currentOwner: () -> NodeAppModel?
    private let parentRequestID: Int

    var isComposerSendEnabled: Bool {
        self.model.isDraftSubmissionAllowed || self.currentOwner()?.canStartNewChat == true
    }

    func recoveryStatus(choose: @escaping @MainActor @Sendable () -> Void) -> OpenClawChatStatus? {
        guard self.model.isNewChatDraft, !self.model.isDraftSubmissionAllowed,
              let appModel = self.currentOwner() else { return nil }
        let empty = appModel.displayAgents.isEmpty
        if !empty, !self.model.canCarryNewChatDraft {
            return OpenClawChatStatus(
                id: "side-draft-agent",
                priority: OpenClawChatStatusPriority.composerReplacement,
                text: String(localized: "Remove attachments to switch agents."),
                tone: .info,
                scope: .app)
        }
        let title = empty ? String(localized: "Try again") : String(localized: "Choose agent")
        return OpenClawChatStatus(
            id: "side-draft-agent",
            priority: OpenClawChatStatusPriority.composerReplacement,
            text: empty ? String(localized: "No agents available") : String(localized: "Agent unavailable"),
            tone: .info,
            action: .init(title: title) { [weak appModel] in
                if empty {
                    await appModel?.refreshSidebarAgentRoster()
                } else {
                    choose()
                }
            },
            scope: .app)
    }

    func survivesParentChange(from old: OpenClawChatSessionTarget?, to new: OpenClawChatSessionTarget?) -> Bool {
        guard let appModel = self.currentOwner(), appModel.openChatRequestID == self.parentRequestID else {
            return false
        }
        return appModel.isHomeReroute(from: old, to: new)
    }

    static func agentID(for model: OpenClawChatViewModel) -> String? {
        OpenClawChatSessionKey.agentID(from: model.sessionKey) ?? model.currentSessionTarget.agentID
    }

    init(key: String, appModel: NodeAppModel, incognito: Bool) {
        let isPrivate = incognito || OpenClawChatSessionEntry(key: key).isIncognitoSession
        let store = isPrivate ? nil : appModel.makeChatOfflineStore()
        let owner = appModel.chatViewModelOwnerID
        self.parentRequestID = appModel.openChatRequestID
        self.model = OpenClawChatViewModel(
            sessionKey: key,
            transport: appModel.makeChatTransport(outboxGatewayID: store?.gatewayID, incognito: isPrivate),
            activeAgentId: OpenClawChatSessionKey.agentID(from: key) ?? appModel.chatDeliveryAgentId,
            sessionRoutingContract: appModel.chatSessionRoutingContract,
            displayProfileID: { [weak appModel] in
                guard let appModel, appModel.chatViewModelOwnerID == owner else { return nil }
                return appModel.sidebarProfileID
            },
            transcriptCache: store,
            outbox: store)
        self.model.statusStrip.toasts = appModel.toasts
        let generation = appModel.operatorAuthorityGeneration
        self.model.usesIncognitoDrafts = isPrivate
        self.currentOwner = { [weak appModel, weak model = self.model] in
            guard let appModel, let model, !model.isQuestionAuthorityRetired,
                  appModel.chatViewModelOwnerID == owner, appModel.operatorAuthorityGeneration == generation,
                  appModel.isOperatorGatewayConnected else { return nil }
            return appModel
        }
        self.model.allowsSessionSubmission = { [currentOwner] in currentOwner() != nil }
        self.model.allowsDraftSubmission = { [currentOwner] key in
            guard let appModel = currentOwner(), let agent = OpenClawChatSessionKey.agentID(from: key),
                  !isPrivate || OpenClawChatSessionEntry(key: key).isIncognitoSession else { return false }
            return appModel.displayAgents.contains { $0.id == agent }
        }
        self.model.openNewChatDraft = { [currentOwner, weak model = self.model] focusComposer in
            guard let appModel = currentOwner(), let model else { return false }
            let agents = appModel.displayAgents
            let current = Self.agentID(for: model)
            guard let target = agents.first(where: { $0.id == current })?.id ??
                agents.first(where: { $0.id == appModel.activeAgentID })?.id
            else {
                appModel.toasts.post(.failure(String(localized: "Couldn’t start a new chat. Try again.")))
                return false
            }
            return model.startNewChatDraft(fallbackAgentID: target, focusComposer: focusComposer)
        }
    }
}

struct ChatSideChatSheet: View {
    let visit: ChatSideChatVisit
    @Environment(NodeAppModel.self) private var appModel
    @State private var showsAgents = false
    let assistantName: String
    let userAccent: Color
    let options: OpenClawChatDisplayOptions
    @Environment(\.dismiss) private var dismiss

    private var title: String {
        if self.visit.model.isNewChatDraft { return ChatSideChat.title(self.assistantName) }
        return ChatSideChat.title(self.visit.model.activeSessionEntry().flatMap {
            SessionPresentation.title($0, includesRoutingFallback: false)
        })
    }

    private var recovery: OpenClawChatStatus? {
        self.visit.recoveryStatus { [showsAgents = self.$showsAgents] in showsAgents.wrappedValue = true }
    }

    var body: some View {
        let allowed = self.visit.model.isDraftSubmissionAllowed
        NavigationStack {
            OpenClawChatView(
                viewModel: self.visit.model,
                userAccent: self.userAccent,
                displayOptions: self.options,
                assistantName: self.assistantName,
                showsAssistantAvatars: false,
                composerChrome: .clean,
                isAttachmentInputEnabled: allowed,
                showsEmptyStateNotice: false,
                showsTurnRecap: false)
                .environment(
                    \.openClawChatComposerAccessory,
                    AnyView(
                        ChatSessionApproval(
                            sessionKey: self.visit.model.sessionKey,
                            agentID: ChatSideChatVisit.agentID(for: self.visit.model),
                            agentName: self.assistantName)
                            .id(self.visit.model.sessionKey)))
                .environment(\.openClawChatSendEnabled, self.visit.isComposerSendEnabled)
                .onChange(of: self.recovery, initial: true) { _, status in
                    if let status {
                        self.visit.model.statusStrip.post(status)
                    } else {
                        self.visit.model.statusStrip.clear("side-draft-agent")
                    }
                }
                .confirmationDialog("Choose an agent", isPresented: self.$showsAgents) {
                    ForEach(self.appModel.displayAgents, id: \.id) { agent in
                        Button {
                            let model = self.visit.model
                            guard !model.isDraftSubmissionAllowed, model.canCarryNewChatDraft,
                                  self.appModel.displayAgents.contains(where: { $0.id == agent.id }) else { return }
                            model.startNewChatDraft(agentID: agent.id, focusComposer: true)
                        } label: {
                            Text(verbatim: AgentIdentityPresentation.displayName(for: agent))
                                .font(OpenClawType.body)
                        }
                    }
                }
                .openClawChatComposerPanels(viewModel: self.visit.model)
                .environment(\.openClawChatArtifactStage, nil)
                .navigationTitle(Text(verbatim: self.title))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    OpenClawSheetCloseItem(identifier: "chat-side-chat-close") { self.dismiss() }
                }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-side-chat-sheet")
        .onDisappear {
            self.visit.model.statusStrip.clear("side-draft-agent")
            self.visit.model.detachTransport()
        }
    }
}
