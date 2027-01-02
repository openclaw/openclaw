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

    /// Archiving stops a chat's work, so one that is still working waits, as it does in the other chat menus.
    /// Closing the side chat discards its unsent voice note, so that waits too.
    static func canArchive(
        _ chat: OpenClawChatSessionEntry,
        isReplying: Bool = false,
        holdsVoiceNote: Bool = false) -> Bool
    {
        !chat.isArchived && !isReplying && !holdsVoiceNote &&
            ChatSessionSidebarModel.canArchiveSession(chat, mainSessionKey: chat.parentSessionKey ?? "main")
    }

    static func canCreate(scopes: Set<String>) -> Bool {
        !scopes.isDisjoint(with: ["operator.admin", "operator.write", "operator.sessions.write"])
    }

    static func route(
        on gateway: GatewayNodeSession,
        gatewayID: String?,
        of owner: ChatSideChatOwner) async -> GatewayNodeSessionRoute?
    {
        guard let gatewayID, let route = await gateway.currentRoute(ifGatewayID: gatewayID),
              let access = await gateway.currentReactionAccess(ifCurrentRoute: route),
              owner.profileID == nil || access.userID == owner.profileID else { return nil }
        return route
    }

    static func supportedRoute(on gateway: GatewayNodeSession, gatewayID: String) async -> GatewayNodeSessionRoute? {
        guard let route = await gateway.currentRoute(ifGatewayID: gatewayID),
              await gateway.supportsServerMethod("sessions.create", ifCurrentRoute: route) == true,
              await gateway.supportsServerCapability(.sessionSideChat, ifCurrentRoute: route) == true,
              let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: route),
              self.canCreate(scopes: scopes) else { return nil }
        return route
    }

    /// `attempt` is the turn the failed request carried, which a repeated create keeps even after the draft changed.
    static func creationFailure(_ error: Error, attempt: ChatSideChatOpening.Attempt? = nil) -> String {
        if let refusal = error as? GatewayResponseError {
            if refusal.details["code"]?.stringValue == "UPLOADS_DISABLED" {
                return String(localized: "This Gateway blocks uploads. Remove the attachment and send again.")
            }
            // The Gateway's mention refusals tell the person what to change, e.g. pick the people again.
            if attempt?.turn.mentions.isEmpty == false, refusal.message.localizedCaseInsensitiveContains("mention") {
                return refusal.message
            }
            if attempt?.isReplay == true, !refusal.isAuthorizationFailure, refusal.code != "FORBIDDEN",
               refusal.code != "UNAVAILABLE", refusal.retryable != true
            {
                return String(localized: "Side chat couldn’t start with your earlier message. Send your message again.")
            }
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

    /// A reply is under way, so the fork takes the conversation through the last completed one. The composer frees
    /// up once the Gateway accepts a message, before the session row shows its run; the pending run covers that gap.
    @MainActor
    static func parentIsReplying(_ parent: OpenClawChatViewModel) -> Bool {
        parent.activeSessionEntry()?.hasActiveRun == true || parent.isSending || parent.pendingRunCount > 0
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
            // The reply waits for the copy and then for the first turn's admission, as `chat.send` would.
            let send = OpenClawChatGatewayRequests.sendTimeoutMs(turn.attachments)
            timeoutMs = send == 0 ? 0 : fork.timeoutMs + Double(send)
        }
        return OpenClawChatGatewayRequest(method: fork.method, params: params, timeoutMs: timeoutMs)
    }

    static func moveToTopLevelRequest(_ session: OpenClawChatSessionEntry) -> OpenClawChatGatewayRequest {
        var params = ["key": AnyCodable(session.key), "sidebarRoot": AnyCodable(true)]
        if let sessionID = session.sessionId { params["expectedSessionId"] = AnyCodable(sessionID) }
        return OpenClawChatGatewayRequest(method: "sessions.patch", params: params, timeoutMs: 15000)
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

    /// Asks the Gateway for a chat's side chats, for ones too old to be in the loaded session list.
    static func existingRequest(parentKey: String) -> OpenClawChatGatewayRequest {
        OpenClawChatGatewayRequests.sessionsList(
            limit: 200,
            search: nil,
            archived: false,
            includeGlobal: false,
            spawnedBy: parentKey)
    }

    static func findExisting(
        parentKey: String,
        on gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute) async throws -> [OpenClawChatSessionEntry]
    {
        let data = try await gateway.request(self.existingRequest(parentKey: parentKey), ifCurrentRoute: route)
        let list = try JSONDecoder().decode(OpenClawChatSessionsListResponse.self, from: data)
        return self.existing(in: list.sessions, parentKey: parentKey)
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
    var login: GatewayConnectConfig.ControlUIInputs?
}

extension ChatSideChatOwner {
    @MainActor
    init?(_ appModel: NodeAppModel) {
        guard let gateway = appModel.chatTranscriptCacheGatewayID else { return nil }
        self.init(
            gateway: appModel.chatViewModelOwnerID(for: gateway),
            profileID: appModel.sidebarProfileID,
            login: appModel.sidebarProfileID == nil ? appModel.activeGatewayConnectConfig?.controlUIInputs : nil)
    }

    @MainActor
    static func current(_ appModel: NodeAppModel, continuing visits: [ChatSideChatVisit]) -> ChatSideChatOwner? {
        guard let current = ChatSideChatOwner(appModel), current.profileID == nil else {
            return ChatSideChatOwner(appModel)
        }
        return visits.first { $0.login == current.login && $0.owner?.gateway == current.gateway }?.owner ?? current
    }
}

struct ChatSideChatLookup {
    let id = UUID()
    let owner: ChatSideChatOwner
    private(set) var chats: [OpenClawChatSessionEntry]

    static func makeSessionEventSubscription(gateway: GatewayNodeSession) async -> GatewayServerEventSubscription {
        await gateway.makeServerEventSubscription(matching: { $0.event == "sessions.changed" })
    }

    /// The loaded session list does not hold these rows, so an archive or delete has to reach them here.
    @discardableResult
    mutating func apply(_ frame: EventFrame) -> Bool {
        guard frame.event == "sessions.changed",
              case let .sessionsChanged(change) = OpenClawChatGatewayPayloadCodec.event(from: frame),
              change.reason == "delete" || change.session?.archived == true,
              let key = change.session?.key ?? change.sessionKey else { return false }
        let before = self.chats.count
        self.remove(key)
        return self.chats.count != before
    }

    mutating func remove(_ key: String) {
        self.chats.removeAll { $0.key == key }
    }

    mutating func restore(_ chat: OpenClawChatSessionEntry) {
        self.remove(chat.key)
        self.chats.append(chat)
    }

    /// Rows belong to the Gateway and person that returned them.
    func rows(for owner: ChatSideChatOwner?) -> [OpenClawChatSessionEntry] {
        self.owner == owner ? self.chats : []
    }
}

/// An unsent side chat, with its text, attachments and any create that may have reached the Gateway.
@MainActor
struct ChatSideChatDraft {
    let visit: ChatSideChatVisit
    let opening: ChatSideChatOpening
    let parent: OpenClawChatSessionTarget
    let owner: ChatSideChatOwner
    /// The person switched to another side chat. New brings this draft back; opening Side chat shows the latest chat.
    var isSetAside = false

    func resumes(parent: OpenClawChatSessionTarget, owner: ChatSideChatOwner?) -> Bool {
        self.parent == parent && self.owner == owner && self.visit.model.isAwaitingSessionOpen
    }

    func opensBeforeLatest(parent: OpenClawChatSessionTarget, owner: ChatSideChatOwner?) -> Bool {
        !self.isSetAside && self.resumes(parent: parent, owner: owner)
    }
}

extension ChatSideChat {
    /// Whether the app's shared microphone is still taking the parent chat's dictation. Side chat offers no
    /// dictation until that ends; dictation started in an open side chat is its own.
    static func parentHoldsDictation(dictating: Bool, sheetOpening: Bool, heldBefore: Bool) -> Bool {
        dictating && (sheetOpening || heldBefore)
    }

    /// Whether the app's shared voice-note recorder holds a note started in Side chat. While the sheet is open the
    /// parent's composer is behind it, so a note that starts then is Side chat's until the recorder is free.
    static func ownsVoiceNote(recorderBusy: Bool, sheetOpen: Bool, ownedBefore: Bool) -> Bool {
        recorderBusy && (sheetOpen || ownedBefore)
    }
}

/// Sends the request that creates one side chat, and repeats it exactly while it may have landed without a reply.
/// Closing the side chat abandons the request with its reserved key.
@MainActor
final class ChatSideChatOpening {
    /// The turn a create request carried, and whether it repeated an earlier unconfirmed one.
    struct Attempt {
        let turn: OpenClawChatOpeningTurn
        let isReplay: Bool
    }

    let key: String
    private let replayWindow: Duration
    private var unconfirmed: (
        request: OpenClawChatGatewayRequest, turn: OpenClawChatOpeningTurn, since: ContinuousClock.Instant)?
    /// The last request sent, for explaining its failure.
    private(set) var lastAttempt: Attempt?

    init(key: String, replayWindow: Duration = .seconds(240)) {
        self.key = key
        self.replayWindow = replayWindow
    }

    /// `exists` reads whether the side chat's key names a session (`sessions.describe`).
    func open(
        _ turn: OpenClawChatOpeningTurn,
        request makeRequest: () -> OpenClawChatGatewayRequest,
        exists: (String) async throws -> Bool,
        reconnected: (ContinuousClock.Instant) async -> Bool = { _ in false },
        send: (OpenClawChatGatewayRequest) async throws -> Data) async throws -> OpenClawChatSendResponse
    {
        self.lastAttempt = nil
        if let since = self.unconfirmed?.since, ContinuousClock.now - since >= self.replayWindow {
            try await self.openIfCreated(exists)
        }
        let replay = self.unconfirmed
        let since = replay?.since ?? .now
        let request = replay?.request ?? makeRequest()
        let sent = replay?.turn ?? turn
        self.lastAttempt = Attempt(turn: sent, isReplay: replay != nil)
        let response: OpenClawChatSendResponse
        do {
            let data = try await send(request)
            response = try ChatSideChat.openedTurn(data, key: self.key, turn: sent)
        } catch let rejected as OpenClawChatOpeningTurnRejected {
            self.unconfirmed = nil
            throw rejected
        } catch {
            // Once a create may have reached the Gateway, only its answer settles it. A replay that never arrived is
            // repeated again; the Gateway refusing it (the key named no session) settles it, so the current draft
            // goes out as a new create next.
            self.unconfirmed = replay != nil || Self.reachedGateway(error) ? (request, sent, since) : nil
            let isRefused = Self.refusedForGood(error)
            if replay != nil, isRefused || Self.isNotDispatched(error) {
                do { try await self.openIfCreated(exists) } catch let created as OpenClawChatOpeningTurnRejected {
                    throw created
                } catch _ { throw error }
                if isRefused { self.unconfirmed = nil }
            }
            let deadline = since.advanced(by: self.replayWindow)
            guard error is GatewayRequestSocketLost, await reconnected(deadline), deadline > .now else { throw error }
            return try await self.open(
                turn, request: makeRequest, exists: exists, reconnected: reconnected, send: send)
        }
        self.unconfirmed = nil
        if let replay, !Self.sameContent(replay.turn, turn) {
            throw OpenClawChatOpeningTurnRejected(
                message: String(localized: "Side chat started with your earlier message. Send this one again."),
                runID: response.status == "started" ? response.runId : nil)
        }
        return response
    }

    private func openIfCreated(_ exists: (String) async throws -> Bool) async throws {
        guard try await exists(self.key) else { return }
        self.unconfirmed = nil
        throw OpenClawChatOpeningTurnRejected(message: String(
            localized: "Side chat is ready. Check whether your message arrived before sending it again."))
    }

    private static func refusedForGood(_ error: Error) -> Bool {
        (error as? GatewayResponseError).map { $0.code != "UNAVAILABLE" && $0.retryable != true } ?? false
    }

    /// The request may have created the side chat: anything but a Gateway refusal or a send that never left.
    private static func reachedGateway(_ error: Error) -> Bool {
        !(error is GatewayResponseError || error is GatewayNodeSessionRequestError || self.isNotDispatched(error))
    }

    private static func isNotDispatched(_ error: Error) -> Bool {
        if case .notDispatched? = error as? OpenClawChatTransportSendError { return true }
        return false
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
    let owner: ChatSideChatOwner?
    let login: GatewayConnectConfig.ControlUIInputs?

    init(key: String, appModel: NodeAppModel, incognito: Bool, owner: ChatSideChatOwner? = nil) {
        self.owner = owner ?? ChatSideChatOwner(appModel)
        self.login = appModel.activeGatewayConnectConfig?.controlUIInputs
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
        self.model.agentPresentation = appModel.chatAgentPresentation()
        self.model.statusStrip.toasts = appModel.toasts
    }
}

/// The main chat's side chats, for the sheet's title menu and its New button.
@MainActor
struct ChatSideChatSwitcher {
    let chats: [OpenClawChatSessionEntry]
    let parent: OpenClawChatSessionEntry?
    let holdsVoiceNote: Bool
    let select: (String) -> Void
    let startNew: () -> Void
    let moveToTopLevel: (OpenClawChatSessionEntry) -> Void
    let archive: (OpenClawChatSessionEntry) -> Void
}

extension ChatSideChat {
    /// A chat's side chats, most recently used first.
    static func existing(
        in sessions: [OpenClawChatSessionEntry],
        parentKey: String,
        except archiving: Set<String> = []) -> [OpenClawChatSessionEntry]
    {
        sessions
            .filter {
                $0.createdSurface == "side-chat" && $0.archived != true && $0.parentSessionKey == parentKey &&
                    !archiving.contains($0.key)
            }
            .sorted { self.lastUsed($0) > self.lastUsed($1) }
    }

    static func lastUsed(_ session: OpenClawChatSessionEntry) -> Double {
        session.lastInteractionAt ?? session.createdAt ?? 0
    }

    /// The main chat was used after this side chat last was, so its copied context is out of date.
    static func isBehind(_ session: OpenClawChatSessionEntry?, parent: OpenClawChatSessionEntry?) -> Bool {
        guard let session, session.createdSurface == "side-chat", session.hasActiveRun != true else { return false }
        return (parent?.lastInteractionAt ?? 0) > self.lastUsed(session)
    }

    static func shortTitle(_ session: OpenClawChatSessionEntry?) -> String {
        session.flatMap { SessionPresentation.title($0, includesRoutingFallback: false) }
            ?? String(localized: "Side chat")
    }
}

struct ChatSideChatSheet: View {
    let visit: ChatSideChatVisit
    let assistantName: String
    let userAccent: Color
    let options: OpenClawChatDisplayOptions
    /// The app's dictation and voice-note capture; each composer receives what it starts.
    let dictationControl: OpenClawChatDictationControl?
    let voiceNoteControl: OpenClawChatVoiceNoteControl?
    /// The presenter decides whether a closed sheet's chat ends or is set aside.
    let onClose: () -> Void
    var switcher: ChatSideChatSwitcher?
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
                userAccent: self.userAccent,
                displayOptions: self.options,
                assistantName: self.assistantName,
                composerChrome: .clean,
                showsEmptyStateNotice: false,
                showsTurnRecap: false,
                dictationControl: self.dictationControl,
                voiceNoteControl: self.voiceNoteControl)
                .environment(
                    \.openClawChatComposerAccessory,
                    AnyView(
                        VStack(spacing: 0) {
                            ChatSessionApproval(
                                sessionKey: self.visit.model.sessionKey,
                                agentID: self.visit.model.currentSessionTarget.agentID,
                                agentName: self.assistantName)
                                .id(self.visit.model.sessionKey)
                            self.behindNotice
                        }))
                .openClawChatComposerPanels(viewModel: self.visit.model)
                .environment(\.openClawChatArtifactStage, nil)
                .environment(\.openClawChatPanelStage, nil)
                .environment(\.openClawChatPane, nil)
                .navigationTitle(Text(verbatim: self.title))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    OpenClawSheetCloseItem(identifier: "chat-side-chat-close") { self.dismiss() }
                    if let switcher, !switcher.chats.isEmpty {
                        ToolbarItem(placement: .principal) { self.titleMenu(switcher) }
                        if !self.visit.model.isAwaitingSessionOpen {
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("New side chat", systemImage: "square.and.pencil", action: switcher.startNew)
                                    .accessibilityIdentifier("chat-side-chat-new")
                            }
                        }
                    }
                }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-side-chat-sheet")
        .onDisappear(perform: self.onClose)
    }

    private func titleMenu(_ switcher: ChatSideChatSwitcher) -> some View {
        let isNew = self.visit.model.isAwaitingSessionOpen
        let current = self.visit.model.sessionKey
        return Menu {
            Picker("Side chats", selection: Binding(get: { current }, set: { switcher.select($0) })) {
                ForEach(switcher.chats, id: \.key) { chat in
                    Text(verbatim: ChatSideChat.shortTitle(chat)).tag(chat.key)
                }
            }
            if !isNew, let chat = switcher.chats.first(where: { $0.key == current }) {
                Section {
                    Button("Archive this side chat", systemImage: "archivebox") { switcher.archive(chat) }
                        .disabled(!ChatSideChat.canArchive(
                            self.visit.model.activeSessionEntry() ?? chat,
                            isReplying: ChatSideChat.parentIsReplying(self.visit.model),
                            holdsVoiceNote: switcher.holdsVoiceNote))
                        .accessibilityIdentifier("chat-side-chat-archive")
                    Button("Move to top level", systemImage: "arrow.up.right") { switcher.moveToTopLevel(chat) }
                        .disabled(switcher.holdsVoiceNote)
                        .accessibilityIdentifier("chat-side-chat-move")
                }
            }
        } label: {
            VStack(spacing: 0) {
                if !isNew {
                    Text("Side chat")
                        .font(OpenClawType.caption2)
                        .foregroundStyle(.secondary)
                }
                HStack(spacing: 4) {
                    Text(verbatim: isNew
                        ? String(localized: "New side chat")
                        : ChatSideChat.shortTitle(self.visit.model.activeSessionEntry()))
                        .font(OpenClawType.subheadSemiBold)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(OpenClawType.caption2SemiBold)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: 210)
        }
        .menuOrder(.fixed)
        .tint(.primary)
        .accessibilityIdentifier("chat-side-chat-switcher")
    }

    @ViewBuilder
    private var behindNotice: some View {
        if let switcher, ChatSideChat.isBehind(self.visit.model.activeSessionEntry(), parent: switcher.parent) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text("The main chat has moved on.")
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button("Start new", action: switcher.startNew)
                    .font(OpenClawType.footnoteSemiBold)
                    .accessibilityIdentifier("chat-side-chat-start-new")
            }
            .font(OpenClawType.footnote)
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
        }
    }
}
