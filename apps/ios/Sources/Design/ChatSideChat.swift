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
    private let isPrivate: Bool

    func installNewChatHandler(appModel: NodeAppModel, dismiss: @escaping @MainActor () -> Void) {
        self.model.openNewChat = { [weak appModel, weak model = self.model] onAccepted in
            guard let appModel, let model, model.canCreateSessionForImmediateSwitch(),
                  appModel.requestNewChat(onAccepted: onAccepted) else { return false }
            dismiss()
            return true
        }
    }

    func startQuote(_ excerpt: OpenClawChatReplyTarget, appModel: NodeAppModel, focus: Bool) -> Bool {
        guard !self.isPrivate else {
            self.model.errorText = String(
                localized: "Incognito quotes stay in Side Chat. Use Add to Chat to reply here.")
            return false
        }
        let owner = appModel.chatPresentation
        guard self.model.canCreateSessionForImmediateSwitch(), let parent = owner.viewModel else { return false }
        return owner.startQuotedNewChat(
            in: parent,
            quoting: excerpt,
            appModel: appModel,
            focusReplacementComposer: focus,
            dismissesSource: true)
    }

    init(key: String, appModel: NodeAppModel, incognito: Bool) {
        let isPrivate = incognito || OpenClawChatSessionEntry(key: key).isIncognitoSession
        self.isPrivate = isPrivate
        let store = isPrivate ? nil : appModel.makeChatOfflineStore()
        let owner = appModel.chatViewModelOwnerID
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
    }
}

struct ChatSideChatSheet: View {
    let visit: ChatSideChatVisit
    let assistantName: String
    let userAccent: Color
    let options: OpenClawChatDisplayOptions
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss

    private var title: String {
        ChatSideChat.title(self.visit.model.activeSessionEntry().flatMap {
            SessionPresentation.title($0, includesRoutingFallback: false)
        })
    }

    var body: some View {
        NavigationStack {
            OpenClawChatView(
                viewModel: self.visit.model,
                startQuotedNewChat: { excerpt in
                    guard self.visit.startQuote(
                        excerpt, appModel: self.appModel, focus: UIDevice.current.userInterfaceIdiom == .phone)
                    else { return false }
                    self.dismiss()
                    return true
                },
                canStartQuotedNewChat: self.appModel.canStartNewChat,
                userAccent: self.userAccent,
                displayOptions: self.options,
                assistantName: self.assistantName,
                showsAssistantAvatars: false,
                composerChrome: .clean,
                showsEmptyStateNotice: false,
                showsTurnRecap: false)
                .environment(
                    \.openClawChatComposerAccessory,
                    AnyView(
                        ChatSessionApproval(
                            sessionKey: self.visit.model.sessionKey,
                            agentID: self.visit.model.currentSessionTarget.agentID,
                            agentName: self.assistantName)
                            .id(self.visit.model.sessionKey)))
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
        .onAppear {
            let dismiss = self.dismiss
            self.visit.installNewChatHandler(appModel: self.appModel) { dismiss() }
        }
        .onDisappear {
            self.visit.model.openNewChat = nil
            self.visit.model.detachTransport()
        }
    }
}
