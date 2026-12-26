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

    static func agentID(for target: OpenClawChatSessionTarget) -> String? {
        target.agentID ?? OpenClawChatSessionKey.agentID(from: target.sessionKey)
    }

    /// The key an unsent side chat reserves; its first send creates the session under it.
    static func draftKey(agentID: String) -> String {
        "agent:\(agentID):dashboard:\(UUID().uuidString.lowercased())"
    }

    /// Forks the parent into a side chat. With `turn`, the side chat is created under `key` with that first
    /// message in the same request.
    static func request(
        target: OpenClawChatSessionTarget,
        running: Bool,
        incognito: Bool,
        key: String? = nil,
        turn: OpenClawChatOpeningTurn? = nil) -> OpenClawChatGatewayRequest
    {
        let fork = OpenClawChatGatewayRequests.forkSession(
            parentSessionKey: target.sessionKey,
            agentID: self.agentID(for: target),
            fromLastCompleted: running)
        var params = fork.params
        params["surface"] = AnyCodable("side-chat")
        if incognito { params["incognito"] = AnyCodable(true) }
        if let key { params["key"] = AnyCodable(key) }
        var timeoutMs = fork.timeoutMs
        if let turn {
            params["idempotencyKey"] = AnyCodable(turn.idempotencyKey)
            if !turn.message.isEmpty { params["message"] = AnyCodable(turn.message) }
            OpenClawChatGatewayRequests.addTurnContent(
                mentions: turn.mentions,
                attachments: turn.attachments,
                to: &params)
            if !turn.attachments.isEmpty {
                let upload = OpenClawChatGatewayRequests.sendTimeoutMs(turn.attachments)
                timeoutMs = upload == 0 ? 0 : fork.timeoutMs + Double(upload)
            }
        }
        return OpenClawChatGatewayRequest(method: fork.method, params: params, timeoutMs: timeoutMs)
    }

    /// Whether `key` names a session the person can read (`sessions.describe` answers null for a missing one).
    static func sessionExists(
        _ key: String,
        agentID: String,
        on gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async throws -> Bool
    {
        struct Description: Decodable { let session: OpenClawChatSessionEntry? }
        let data = try await gateway.request(
            OpenClawChatGatewayRequest(
                method: "sessions.describe",
                params: ["key": AnyCodable(key), "agentId": AnyCodable(agentID)],
                timeoutMs: 10000),
            ifCurrentRoute: route)
        return try JSONDecoder().decode(Description.self, from: data).session != nil
    }

    /// The run the first message started in the side chat created under `key`.
    static func openedTurn(_ data: Data, key: String, turn: OpenClawChatOpeningTurn) throws
        -> OpenClawChatSendResponse
    {
        let response = try JSONDecoder().decode(OpenClawChatCreateSessionResponse.self, from: data)
        guard response.ok != false, response.key == key else { throw CocoaError(.coderInvalidValue) }
        if let error = response.runError {
            throw OpenClawChatOpeningTurnRejected(message: error.message?.trimmedNonEmpty ?? String(
                localized: "Side chat started, but your message wasn’t sent. Try sending it again."))
        }
        if response.creationReplayed == true, response.runStarted != true, response.runId == nil {
            throw OpenClawChatOpeningTurnRejected(message: String(
                localized: "Side chat is ready. Check whether your message arrived before sending it again."))
        }
        return OpenClawChatSendResponse(
            runId: response.runId ?? turn.idempotencyKey,
            status: response.runStarted == true ? "started" : "ok")
    }
}

/// Who an unsent side chat belongs to: the Gateway and the signed-in person. A reconnect keeps both; signing in
/// as someone else or to another Gateway changes them.
struct ChatSideChatOwner: Equatable {
    let gateway: String
    let profileID: String?
}

/// An unsent side chat. A reconnect to the same Gateway and person closes its sheet but keeps it, so reopening
/// Side chat on the same chat brings back the text, attachments and any create that may have reached the Gateway.
@MainActor
struct ChatSideChatDraft {
    let visit: ChatSideChatVisit
    let opening: ChatSideChatOpening
    let parent: OpenClawChatSessionTarget
    let owner: ChatSideChatOwner

    func resumes(parent: OpenClawChatSessionTarget, owner: ChatSideChatOwner?) -> Bool {
        self.parent == parent && self.owner == owner && self.visit.model.isAwaitingSessionOpen
    }
}

extension ChatSideChat {
    /// Whether the app's shared voice-note recorder holds a note started in Side chat. While the sheet is open the
    /// parent's composer is behind it, so a note that starts then is Side chat's until the recorder is free.
    static func ownsVoiceNote(recorderBusy: Bool, sheetOpen: Bool, ownedBefore: Bool) -> Bool {
        recorderBusy && (sheetOpen || ownedBefore)
    }

    /// What happens to a closed side chat's note: a note being sent stays Side chat's until the send settles
    /// (nil), a note still held is discarded (true), and a settled one leaves nothing to discard (false).
    static func discardsClosedVoiceNote(_ state: OpenClawVoiceNoteRecorder.State) -> Bool? {
        switch state {
        case .staging: nil
        case .requestingPermission, .recording, .finished: true
        case .idle, .failed: false
        }
    }
}

/// Sends the request that creates one side chat. When a create may have landed without a reply, later sends
/// repeat that exact request while the Gateway can still answer it from its stored result, instead of forking
/// again. After that window, the side chat's key is looked up instead: if the side chat exists it opens with the
/// message back in the composer, and only a missing one is created anew. Closing the side chat abandons the request
/// with its reserved key.
@MainActor
final class ChatSideChatOpening {
    /// packages/gateway-protocol/src/session-limits.ts: SESSION_CREATE_RETRY_WINDOW_MS.
    static let retryWindow: TimeInterval = 4 * 60

    let key: String
    private var unconfirmed: (request: OpenClawChatGatewayRequest, turn: OpenClawChatOpeningTurn, sentAt: Date)?

    init(key: String) {
        self.key = key
    }

    /// `exists` reads whether the side chat's key names a session (`sessions.describe`).
    func open(
        _ turn: OpenClawChatOpeningTurn,
        now: Date = Date(),
        request makeRequest: () -> OpenClawChatGatewayRequest,
        exists: (String) async throws -> Bool,
        send: (OpenClawChatGatewayRequest) async throws -> Data) async throws -> OpenClawChatSendResponse
    {
        if let stale = self.unconfirmed, now.timeIntervalSince(stale.sentAt) >= Self.retryWindow {
            // Replaying now could fork again under the same key. A failed lookup keeps the request and the draft.
            guard try await exists(self.key) else {
                self.unconfirmed = nil
                return try await self.open(turn, now: now, request: makeRequest, exists: exists, send: send)
            }
            self.unconfirmed = nil
            throw OpenClawChatOpeningTurnRejected(message: String(
                localized: "Side chat is ready. Check whether your message arrived before sending it again."))
        }
        let replay = self.unconfirmed
        let request = replay?.request ?? makeRequest()
        let sent = replay?.turn ?? turn
        let response: OpenClawChatSendResponse
        do {
            let data = try await send(request)
            response = try ChatSideChat.openedTurn(data, key: self.key, turn: sent)
        } catch let rejected as OpenClawChatOpeningTurnRejected {
            self.unconfirmed = nil
            throw rejected
        } catch {
            // Once a create may have reached the Gateway, only its answer settles it: a replay that fails, even
            // before dispatch or with a refusal, is repeated again rather than replaced by a new create.
            self.unconfirmed = (replay != nil || Self.reachedGateway(error))
                ? (request, sent, replay?.sentAt ?? now) : nil
            throw error
        }
        self.unconfirmed = nil
        if let replay, !Self.sameContent(replay.turn, turn) {
            throw OpenClawChatOpeningTurnRejected(
                message: String(localized: "Side chat started with your earlier message. Send this one again."),
                runID: response.status == "started" ? response.runId : nil)
        }
        return response
    }

    /// The request may have created the side chat: anything but a Gateway refusal or a send that never left.
    private static func reachedGateway(_ error: Error) -> Bool {
        if error is GatewayResponseError || error is GatewayNodeSessionRequestError { return false }
        if case .notDispatched? = error as? OpenClawChatTransportSendError { return false }
        return true
    }

    private static func sameContent(_ lhs: OpenClawChatOpeningTurn, _ rhs: OpenClawChatOpeningTurn) -> Bool {
        lhs.message == rhs.message && lhs.mentions == rhs.mentions &&
            lhs.attachments.map { [$0.type, $0.mimeType, $0.fileName, $0.content] } ==
            rhs.attachments.map { [$0.type, $0.mimeType, $0.fileName, $0.content] }
    }
}

@MainActor
struct ChatSideChatVisit: Identifiable {
    let id = UUID()
    let model: OpenClawChatViewModel

    init(key: String, appModel: NodeAppModel, incognito: Bool) {
        let isPrivate = incognito || OpenClawChatSessionEntry(key: key).isIncognitoSession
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
    let options: OpenClawChatDisplayOptions
    /// The app's dictation and voice-note capture; each composer receives what it starts.
    let dictationControl: OpenClawChatDictationControl?
    let voiceNoteControl: OpenClawChatVoiceNoteControl?
    /// The presenter decides whether a closed sheet's chat ends or is kept for a reconnect.
    let onClose: () -> Void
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
                displayOptions: self.options,
                assistantName: self.assistantName,
                showsAssistantAvatars: false,
                composerChrome: .clean,
                showsEmptyStateNotice: false,
                showsTurnRecap: false,
                dictationControl: self.dictationControl,
                voiceNoteControl: self.voiceNoteControl)
                .environment(
                    \.openClawChatComposerAccessory,
                    AnyView(
                        ChatSessionApproval(
                            sessionKey: self.visit.model.sessionKey,
                            agentID: self.visit.model.currentSessionTarget.agentID,
                            agentName: self.assistantName)
                            .id(self.visit.model.sessionKey)))
                .openClawChatComposerPanels(viewModel: self.visit.model)
                .navigationTitle(Text(verbatim: self.title))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    OpenClawSheetCloseItem(identifier: "chat-side-chat-close") { self.dismiss() }
                }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-side-chat-sheet")
        .onDisappear(perform: self.onClose)
    }
}
