import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

enum ChatSideChat {
    static func canCreate(scopes: Set<String>) -> Bool {
        !scopes.isDisjoint(with: ["operator.admin", "operator.write", "operator.sessions.write"])
    }

    static func supportedRoute(on gateway: GatewayNodeSession, gatewayID: String) async -> GatewayNodeSessionRoute? {
        guard let route = await gateway.currentRoute(ifGatewayID: gatewayID),
              await gateway.supportsServerMethod("sessions.create", ifCurrentRoute: route) == true,
              let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: route),
              self.canCreate(scopes: scopes) else { return nil }
        return route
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
    let key: String
    let model: OpenClawChatViewModel

    init(key: String, appModel: NodeAppModel) {
        self.key = key
        let store = appModel.makeChatOfflineStore()
        let owner = appModel.chatViewModelOwnerID
        self.model = OpenClawChatViewModel(
            sessionKey: key,
            transport: appModel.makeChatTransport(outboxGatewayID: store?.gatewayID),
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
    let options: OpenClawChatDisplayOptions
    @Environment(\.dismiss) private var dismiss

    private var title: String {
        let prefix = String(localized: "Side chat")
        guard let row = self.visit.model.activeSessionEntry(),
              let title = SessionPresentation.title(row, includesRoutingFallback: false),
              !title.isEmpty, title != prefix else { return prefix }
        return "\(prefix) · \(title)"
    }

    var body: some View {
        NavigationStack {
            OpenClawChatView(
                viewModel: self.visit.model,
                sideChatKey: self.visit.key,
                displayOptions: self.options,
                assistantName: self.assistantName,
                showsAssistantAvatars: false,
                composerChrome: .clean,
                showsEmptyStateNotice: false,
                showsTurnRecap: false)
                .navigationTitle(Text(verbatim: self.title))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    OpenClawSheetCloseItem(identifier: "chat-side-chat-close") { self.dismiss() }
                }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-side-chat-sheet")
        .onDisappear { self.visit.model.detachTransport() }
    }
}
