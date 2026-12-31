import Foundation
import OpenClawKit
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatSideChatTests {
    @Test(arguments: [false, true])
    @MainActor func `quoted Side Chat follows the current roster without changing parent focus`(
        incognito: Bool) async throws
    {
        let app = NodeAppModel()
        app.connectedGatewayID = "quoted-side-" + UUID().uuidString
        try #require(app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil))
        defer { app.voiceWake.stop() }
        let bravo = AgentSummary(id: "bravo")
        let charlie = AgentSummary(id: "charlie")
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [bravo, charlie]
        let parent = app.chatSessionKey
        let key = "agent:bravo:dashboard:child"
        let visit = ChatSideChatVisit(key: key, appModel: app, incognito: incognito)
        let side = visit.model
        defer { side.detachTransport() }
        let focus = ChatExcerptFocus()
        app.gatewayAgents = []
        #expect(!focus.startNewChat(in: side))
        #expect(side.sessionKey == key)
        app.gatewayAgents = [charlie]
        try #require(focus.startNewChat(in: side))
        let quote = OpenClawChatReplyTarget(messageID: UUID(), excerpt: "Chosen words", senderLabel: "Writer")
        side.replyTarget = quote
        #expect(side.currentSessionTarget.agentID == nil)
        #expect(OpenClawChatSessionKey.agentID(from: side.currentSessionTarget.sessionKey) == "charlie")
        #expect(ChatSideChatVisit.agentID(for: side) == "charlie")
        #expect(OpenClawChatSessionEntry(key: side.sessionKey).isIncognitoSession == incognito)
        #expect(side.newChatDraft?.excerptFocus === focus)
        #expect(side.replyTarget == quote)
        #expect(app.selectedAgentId == nil)
        #expect(app.chatSessionKey == "agent:charlie:main")
        #expect(parent == "agent:bravo:main")
        side.input = "Keep this quote"
        #expect(side.canSend)
        app.gatewayAgents = [bravo]
        #expect(!side.canSend)
        side.input += " here"
        #expect(side.replyTarget == quote)
        app.gatewayAgents = []
        #expect(!side.canSend)
        app.gatewayAgents = [charlie]
        #expect(side.canSend)
        #expect(side.input == "Keep this quote here")
        if incognito {
            #expect(side.outbox == nil)
            #expect(side.composerDraftStore == nil)
        }
        app.gatewayAgents = [bravo]
        #expect(!(visit.isComposerSendEnabled && side.canSend))
        if incognito {
            let file = OpenClawPendingAttachment(
                url: nil, data: Data([1]), fileName: "note.txt", mimeType: "text/plain", preview: nil)
            side.attachments.append(file)
            let blocked = visit.recoveryStatus(choose: {})
            #expect(blocked?.text == String(localized: "Remove attachments to switch agents."))
            #expect(blocked?.action?.title == nil)
            side.removeAttachment(file.id)
            #expect(visit.recoveryStatus(choose: {})?.action?.title == String(localized: "Choose agent"))
            #expect(side.input == "Keep this quote here")
            #expect(side.replyTarget == quote)
        }
        side.input = "/new with text"
        #expect(!side.canSend)
        side.input = "/new"
        app.gatewayAgents = []
        #expect(!visit.isComposerSendEnabled)
        app.gatewayAgents = [bravo]
        try #require(visit.isComposerSendEnabled && side.canSend)
        let previous = side.sessionKey
        await side.send()?.value
        #expect(side.isNewChatDraft)
        #expect(side.sessionKey != previous)
        #expect(ChatSideChatVisit.agentID(for: side) == "bravo")
        #expect(OpenClawChatSessionEntry(key: side.sessionKey).isIncognitoSession == incognito)
        #expect(side.input.isEmpty)
        #expect(side.replyTarget == nil)
        try #require(app.apply(.dropped, to: .operator, route: nil))
        #expect(!app.isOperatorGatewayConnected)
        #expect(!focus.startNewChat(in: side))
    }

    @Test(arguments: [false, true], [false, true])
    @MainActor func `a Home reroute preserves the visit but navigation and disconnect do not`(
        incognito: Bool, newDraft: Bool) throws
    {
        let app = NodeAppModel()
        app.connectedGatewayID = "side-visit-" + UUID().uuidString
        try #require(app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil))
        app.gatewayDefaultAgentId = "alpha"
        app.gatewayAgents = [AgentSummary(id: "bravo")]
        let home = OpenClawChatSessionTarget(sessionKey: app.chatSessionKey, agentID: nil)
        let key = incognito ? "agent:bravo:dashboard:incognito-child" : "agent:bravo:dashboard:child"
        let visit = ChatSideChatVisit(key: key, appModel: app, incognito: incognito)
        defer {
            visit.model.detachTransport()
            app.voiceWake.stop()
        }
        if newDraft { try #require(visit.model.openNewChatDraft?(false) == true) }
        try #require(visit.model.isNewChatDraft == newDraft)
        let target = visit.model.currentSessionTarget
        visit.model.input = "Unsent edit"
        app.gatewayAgents = [AgentSummary(id: "charlie")]
        let next = OpenClawChatSessionTarget(sessionKey: app.chatSessionKey, agentID: nil)
        try #require(home.sessionKey == "agent:bravo:main" && next.sessionKey == "agent:charlie:main")
        #expect(visit.survivesParentChange(from: home, to: next))
        #expect(visit.model.currentSessionTarget == target)
        #expect(visit.model.input == "Unsent edit")
        if incognito {
            #expect(visit.model.composerDraftStore == nil)
            #expect(visit.model.outbox == nil)
        }
        let other = OpenClawChatSessionTarget(sessionKey: "agent:charlie:thread", agentID: nil)
        #expect(!visit.survivesParentChange(from: home, to: other))
        #expect(!visit.survivesParentChange(from: other, to: next))
        if newDraft {
            app.openChat(sessionKey: nil)
        } else {
            try #require(app.apply(.dropped, to: .operator, route: nil))
        }
        #expect(!visit.survivesParentChange(from: home, to: next))
    }

    @Test(arguments: ["empty", "pending", "failed"])
    @MainActor func `a created Side Chat keeps new and explains the roster state`(state: String) async throws {
        let app = NodeAppModel()
        app.connectedGatewayID = "side-new-" + UUID().uuidString
        try #require(app.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil))
        let key = "agent:bravo:dashboard:child"
        let visit = ChatSideChatVisit(key: key, appModel: app, incognito: false)
        let side = visit.model
        defer {
            side.detachTransport()
            app.voiceWake.stop()
        }
        let expected: String
        switch state {
        case "empty":
            app.gatewayAgents = [AgentSummary(id: "bravo")]
            app.gatewayAgents = []
            expected = "No agents available. Ask your administrator for access."
        case "failed":
            await app.refreshGatewayOverviewIfConnected()
            try #require(app.showsGatewayAgentRosterRetry)
            expected = "Couldn’t load agents. Open the sidebar and retry."
        default:
            try #require(app.isVerifyingChatRoster)
            expected = "Agents are loading. Wait a moment and try again."
        }
        side.input = "/new"
        try #require(visit.isComposerSendEnabled && side.canSend)
        await side.send()?.value
        #expect(app.toasts.current?.toast.text == expected)
        #expect(side.input == "/new")
        #expect(side.sessionKey == key)
        #expect(!side.isNewChatDraft)
        app.gatewayAgents = [AgentSummary(id: "charlie")]
        await side.send()?.value
        #expect(side.isNewChatDraft)
        #expect(ChatSideChatVisit.agentID(for: side) == "charlie")
        #expect(side.input.isEmpty)
    }

    @Test func `side chat immediately follows new chat for a saved chat only`() {
        let saved = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: false,
            offersArchive: true,
            canShare: true,
            canSideChat: true)
        #expect(saved.first == [.newChat, .sideChat, .share])
        #expect(saved.last == [.archive])
        let draft = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: false,
            hasInfoPage: false,
            hasContextUsage: false,
            offersArchive: false,
            canSideChat: true)
        #expect(draft.first == [.newChat])
    }

    @Test func `creating a side chat requires write access`() {
        #expect(!ChatSideChat.canCreate(scopes: ["operator.read"]))
        #expect(ChatSideChat.canCreate(scopes: ["operator.write"]))
        #expect(ChatSideChat.canCreate(scopes: ["operator.sessions.write"]))
        #expect(ChatSideChat.canCreate(scopes: ["operator.admin"]))
    }

    @Test func `creation refusals give distinct next steps without exposing session keys`() {
        func refusal(_ code: String) -> String {
            ChatSideChat.creationFailure(GatewayResponseError(
                method: "sessions.create", code: code, message: "Session private-key is busy", details: nil))
        }
        let messages = [refusal("UNAVAILABLE"), refusal("FORBIDDEN"), refusal("INVALID_REQUEST")]
        #expect(Set(messages).count == 3)
        #expect(messages.allSatisfy { !$0.isEmpty && !$0.contains("private-key") })

        // The session owner can't lift the Gateway's upload policy; sending without the attachment works.
        let uploadsBlocked = ChatSideChat.creationFailure(GatewayResponseError(
            method: "sessions.create", code: "FORBIDDEN", message: "File and image uploads are disabled",
            details: ["code": AnyCodable("UPLOADS_DISABLED")]))
        #expect(uploadsBlocked == String(
            localized: "This Gateway blocks uploads. Remove the attachment and send again."))
    }

    @Test func `an incognito side chat is forked on open without a turn`() {
        let request = ChatSideChat.request(
            target: .init(sessionKey: "agent:design:dashboard:review", agentID: nil), running: false, incognito: false)
        #expect(request.method == "sessions.create")
        #expect(request.params["parentSessionKey"]?.value as? String == "agent:design:dashboard:review")
        #expect(request.params["agentId"]?.value as? String == "design")
        #expect(request.params["fork"]?.value as? Bool == true)
        #expect(request.params["surface"]?.value as? String == "side-chat")
        #expect(request.params["message"] == nil)
        #expect(request.params["forkFrom"] == nil)
        #expect(request.params["incognito"] == nil)
    }

    @Test @MainActor func `a parent whose accepted message has no run on its row yet is still replying`() {
        let parent = OpenClawChatViewModel(
            sessionKey: "agent:main:main", transport: IOSGatewayChatTransport(gateway: GatewayNodeSession()))
        defer { parent.clearPendingRuns() }
        #expect(!ChatSideChat.parentIsReplying(parent))
        parent.pendingRuns.insert("accepted-run")
        #expect(!parent.isSending)
        #expect(ChatSideChat.parentIsReplying(parent))
    }

    @Test func `the first message forks the parent in the same request`() {
        let key = ChatSideChat.draftKey(agentID: "design")
        let turn = OpenClawChatOpeningTurn(
            message: "@Ana what changed?",
            mentions: [OpenClawChatHumanMention(profileId: "ana", start: 0, end: 4)],
            attachments: [OpenClawChatAttachmentPayload(
                type: "image", mimeType: "image/png", fileName: "shot.png", content: "AAAA")],
            idempotencyKey: "run-1")
        let request = ChatSideChat.request(
            target: .init(sessionKey: "agent:design:dashboard:review", agentID: nil),
            running: true,
            incognito: false,
            key: key,
            turn: turn)
        #expect(key.hasPrefix("agent:design:dashboard:"))
        #expect(key == key.lowercased())
        #expect(request.method == "sessions.create")
        #expect(request.params["key"]?.value as? String == key)
        #expect(request.params["parentSessionKey"]?.value as? String == "agent:design:dashboard:review")
        #expect(request.params["fork"]?.value as? Bool == true)
        #expect(request.params["forkFrom"]?.value as? String == "last-completed")
        #expect(request.params["surface"]?.value as? String == "side-chat")
        #expect(request.params["message"]?.value as? String == "@Ana what changed?")
        #expect(request.params["idempotencyKey"]?.value as? String == "run-1")
        #expect((request.params["mentions"]?.value as? [Any])?.count == 1)
        #expect((request.params["attachments"]?.value as? [Any])?.count == 1)
        #expect(request.params["incognito"] == nil)
        let forkTimeout = OpenClawChatGatewayRequests.forkSession(
            parentSessionKey: "agent:design:dashboard:review", agentID: "design").timeoutMs
        #expect(request.timeoutMs == forkTimeout + Double(OpenClawChatGatewayRequests.sendTimeoutMs(turn.attachments)))
        let textOnly = ChatSideChat.request(
            target: .init(sessionKey: "agent:design:dashboard:review", agentID: nil),
            running: false,
            incognito: false,
            key: key,
            turn: OpenClawChatOpeningTurn(message: "hi", mentions: [], attachments: [], idempotencyKey: "run-2"))
        #expect(textOnly.timeoutMs == forkTimeout + 30000)
    }

    @Test func `the create response gives the first run or hands the message back`() throws {
        let key = "agent:main:dashboard:side"
        let turn = OpenClawChatOpeningTurn(message: "hi", mentions: [], attachments: [], idempotencyKey: "local-run")
        func opened(_ fields: [String: Any]) throws -> OpenClawChatSendResponse {
            let body = fields.merging(["ok": true, "key": key]) { field, _ in field }
            return try ChatSideChat.openedTurn(
                JSONSerialization.data(withJSONObject: body), key: key, turn: turn)
        }
        let started = try opened(["runStarted": true, "runId": "server-run"])
        #expect(started.runId == "server-run")
        #expect(started.status == "started")

        let refusal = ["code": "UNAVAILABLE", "message": "Model unavailable"]
        let rejected = #expect(throws: OpenClawChatOpeningTurnRejected.self) {
            try opened(["runStarted": false, "runError": refusal])
        }
        #expect(rejected?.message == "Model unavailable")
        #expect(throws: CocoaError.self) {
            try opened(["key": "agent:main:dashboard:other", "runStarted": true])
        }
    }

    @Test func `a create answered only from its stored record hands the message back`() throws {
        let key = "agent:main:dashboard:side"
        let turn = OpenClawChatOpeningTurn(message: "hi", mentions: [], attachments: [], idempotencyKey: "local-run")
        let body: [String: Any] = ["ok": true, "key": key, "runStarted": false, "creationReplayed": true]
        #expect(throws: OpenClawChatOpeningTurnRejected.self) {
            try ChatSideChat.openedTurn(JSONSerialization.data(withJSONObject: body), key: key, turn: turn)
        }
    }

    @Test @MainActor func `reopening an unsent fork renews submission only for its current owner`() throws {
        let app = NodeAppModel()
        app.connectedGatewayID = "side-reconnect-" + UUID().uuidString
        defer { app.voiceWake.stop() }
        let info = GatewaySessionInfo(profileID: "ana")
        try #require(app.apply(.connected(info), to: .operator, route: nil))
        let parent = OpenClawChatSessionTarget(sessionKey: "agent:main:main", agentID: "main")
        let owner = ChatSideChatOwner(gateway: app.chatViewModelOwnerID, profileID: "ana")
        let visit = ChatSideChatVisit(key: "agent:main:dashboard:side", appModel: app, incognito: false)
        defer { visit.model.detachTransport() }
        visit.model.opensSessionOnFirstSend { turn in
            OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "ok")
        }
        visit.model.input = "Unsent"
        let draft = ChatSideChatDraft(
            visit: visit, opening: ChatSideChatOpening(key: visit.model.sessionKey), parent: parent, owner: owner)
        try #require(app.apply(.dropped, to: .operator, route: nil))
        #expect(draft.resumedVisit(parent: parent, appModel: app) == nil)
        try #require(app.apply(.connected(info), to: .operator, route: nil))
        #expect(!visit.model.isDraftSubmissionAllowed)
        let resumed = try #require(draft.resumedVisit(parent: parent, appModel: app))
        #expect(resumed.id == visit.id && resumed.model === visit.model)
        #expect(resumed.model.input == "Unsent")
        #expect(resumed.model.isDraftSubmissionAllowed)
        try #require(app.apply(.dropped, to: .operator, route: nil))
        try #require(app.apply(.connected(GatewaySessionInfo(profileID: "ben")), to: .operator, route: nil))
        #expect(draft.resumedVisit(parent: parent, appModel: app) == nil)
        #expect(!resumed.model.isDraftSubmissionAllowed)
    }

    @Test @MainActor func `an unsent side chat resumes only for the same chat, Gateway and person`() {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        let parent = OpenClawChatSessionTarget(sessionKey: "agent:main:main", agentID: "main")
        let owner = ChatSideChatOwner(gateway: "gateway|a", profileID: "ana")
        let visit = ChatSideChatVisit(key: "agent:main:dashboard:side", appModel: app, incognito: false)
        defer { visit.model.detachTransport() }
        visit.model.opensSessionOnFirstSend { turn in
            OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "ok")
        }
        let draft = ChatSideChatDraft(
            visit: visit, opening: ChatSideChatOpening(key: visit.model.sessionKey), parent: parent, owner: owner)

        #expect(draft.resumes(parent: parent, owner: owner))
        #expect(!draft.resumes(parent: parent, owner: ChatSideChatOwner(gateway: "gateway|a", profileID: "ben")))
        #expect(!draft.resumes(parent: parent, owner: ChatSideChatOwner(gateway: "gateway|b", profileID: "ana")))
        #expect(!draft.resumes(parent: parent, owner: nil))
        #expect(!draft.resumes(
            parent: OpenClawChatSessionTarget(sessionKey: "agent:main:other", agentID: "main"), owner: owner))
    }

    @Test @MainActor func `the model chip waits for the side chat to exist`() {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        let visit = ChatSideChatVisit(key: "agent:main:dashboard:side", appModel: app, incognito: false)
        defer { visit.model.detachTransport() }
        #expect(visit.model.showsPhoneModelChip)
        visit.model.opensSessionOnFirstSend { turn in
            OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "ok")
        }
        #expect(!visit.model.showsPhoneModelChip)
    }

    @Test @MainActor func `an unconfirmed create is repeated exactly instead of forking again`() async throws {
        let opening = ChatSideChatOpening(key: "agent:main:dashboard:side")
        let target = OpenClawChatSessionTarget(sessionKey: "agent:main:main", agentID: "main")
        func turn(_ message: String) -> OpenClawChatOpeningTurn {
            OpenClawChatOpeningTurn(message: message, mentions: [], attachments: [], idempotencyKey: UUID().uuidString)
        }
        func request(_ turn: OpenClawChatOpeningTurn) -> OpenClawChatGatewayRequest {
            ChatSideChat.request(target: target, running: false, incognito: false, key: opening.key, turn: turn)
        }
        let created = Data(#"{"ok":true,"key":"agent:main:dashboard:side","runStarted":true,"runId":"r1"}"#.utf8)
        // Before a replay the side chat's key is looked up; here it names no session yet.
        func noLookup(_: String) async throws -> Bool {
            false
        }
        var sent: [String] = []
        func record(_ request: OpenClawChatGatewayRequest) -> String {
            let id = request.params["idempotencyKey"]?.value as? String ?? ""
            sent.append(id)
            return id
        }

        let first = turn("What changed?")
        await #expect(throws: URLError.self) {
            try await opening.open(first) { request(first) } exists: { try await noLookup($0) } send: {
                _ = record($0)
                throw URLError(.timedOut)
            }
        }
        let retry = turn("What changed?")
        let response = try await opening.open(retry) { request(retry) } exists: { try await noLookup($0) } send: {
            _ = record($0)
            return created
        }
        #expect(response.runId == "r1")
        #expect(sent == [first.idempotencyKey, first.idempotencyKey])

        let edited = ChatSideChatOpening(key: opening.key)
        let original = turn("Original")
        await #expect(throws: URLError.self) {
            try await edited.open(original) { request(original) } exists: { try await noLookup($0) } send: { _ in
                throw URLError(.networkConnectionLost)
            }
        }
        let rewrite = turn("Rewritten")
        await #expect(throws: OpenClawChatOpeningTurnRejected.self) {
            try await edited.open(rewrite) { request(rewrite) } exists: { try await noLookup($0) } send: {
                _ = record($0)
                return created
            }
        }
        #expect(sent.last == original.idempotencyKey)

        let refused = ChatSideChatOpening(key: opening.key)
        let denied = turn("Denied")
        await #expect(throws: GatewayResponseError.self) {
            try await refused.open(denied) { request(denied) } exists: { try await noLookup($0) } send: { _ in
                throw GatewayResponseError(method: "sessions.create", code: "FORBIDDEN", message: "no", details: nil)
            }
        }
        let again = turn("Denied")
        _ = try await refused.open(again) { request(again) } exists: { try await noLookup($0) } send: {
            _ = record($0)
            return created
        }
        #expect(sent.last == again.idempotencyKey)

        // A replay that never reaches the Gateway, or gets no answer, never gives way to a new create.
        let stuck = ChatSideChatOpening(key: opening.key)
        let first2 = turn("Keep this one")
        await #expect(throws: URLError.self) {
            try await stuck.open(first2) { request(first2) } exists: { try await noLookup($0) } send: { _ in
                throw URLError(.timedOut)
            }
        }
        let replayFailures: [any Error] = [
            GatewayNodeSessionRequestError.routeChangedBeforeDispatch,
            OpenClawChatTransportSendError.notDispatched,
            URLError(.networkConnectionLost),
        ]
        for failure in replayFailures {
            let retry2 = turn("Keep this one")
            await #expect(throws: (any Error).self) {
                try await stuck.open(retry2) { request(retry2) } exists: { try await noLookup($0) } send: {
                    _ = record($0)
                    throw failure
                }
            }
        }
        let last = turn("Keep this one")
        _ = try await stuck.open(last) { request(last) } exists: { try await noLookup($0) } send: {
            _ = record($0)
            return created
        }
        #expect(Array(sent.suffix(4)) == Array(repeating: first2.idempotencyKey, count: 4))

        // The Gateway refusing the repeated request (no side chat under the key) settles it: the corrected draft
        // goes out as a new create.
        let refusedReplay = ChatSideChatOpening(key: opening.key)
        let withMention = OpenClawChatOpeningTurn(
            message: "@Ana what changed?",
            mentions: [OpenClawChatHumanMention(profileId: "ana", start: 0, end: 4)],
            attachments: [],
            idempotencyKey: UUID().uuidString)
        await #expect(throws: URLError.self) {
            try await refusedReplay.open(withMention) { request(withMention) } exists: {
                try await noLookup($0)
            } send: {
                _ = record($0)
                throw URLError(.timedOut)
            }
        }
        let refusal = GatewayResponseError(
            method: "sessions.create", code: "INVALID_REQUEST", message: "Pick the people to mention again.",
            details: nil)
        // The person removed the mention before sending again; the repeated request still carries it.
        let editedDraft = turn("What changed?")
        await #expect(throws: GatewayResponseError.self) {
            try await refusedReplay.open(editedDraft) { request(editedDraft) } exists: {
                try await noLookup($0)
            } send: {
                _ = record($0)
                throw refusal
            }
        }
        // The refusal is explained by the turn that was sent, not the edited draft.
        let refusedAttempt = refusedReplay.lastAttempt
        #expect(refusedAttempt?.turn.message == withMention.message)
        #expect(refusedAttempt?.isReplay == true)
        #expect(ChatSideChat.creationFailure(refusal, attempt: refusedAttempt) == "Pick the people to mention again.")
        let corrected = turn("What changed?")
        _ = try await refusedReplay.open(corrected) { request(corrected) } exists: { try await noLookup($0) } send: {
            _ = record($0)
            return created
        }
        #expect(Array(sent.suffix(3)) == [
            withMention.idempotencyKey, withMention.idempotencyKey, corrected.idempotencyKey,
        ])
        #expect(refusedReplay.lastAttempt?.turn.message == "What changed?")
        let otherRefusal = GatewayResponseError(
            method: "sessions.create", code: "INVALID_REQUEST", message: "internal detail", details: nil)
        #expect(ChatSideChat.creationFailure(otherRefusal, attempt: refusedAttempt) == String(
            localized: "Side chat couldn’t start with your earlier message. Send your message again."))
        #expect(ChatSideChat.creationFailure(refusal, attempt: nil) != refusal.message)
    }

    @Test @MainActor func `an unconfirmed create is looked up before it is repeated`() async throws {
        let target = OpenClawChatSessionTarget(sessionKey: "agent:main:main", agentID: "main")
        let created = Data(#"{"ok":true,"key":"agent:main:dashboard:side","runStarted":true,"runId":"r2"}"#.utf8)
        func turn(_ message: String) -> OpenClawChatOpeningTurn {
            OpenClawChatOpeningTurn(message: message, mentions: [], attachments: [], idempotencyKey: UUID().uuidString)
        }
        let first = turn("What changed?")
        func timedOut(_ opening: ChatSideChatOpening) async {
            await #expect(throws: URLError.self) {
                try await opening.open(first) {
                    ChatSideChat.request(
                        target: target, running: false, incognito: false, key: opening.key, turn: first)
                } exists: { _ in
                    Issue.record("A first send has nothing to look up")
                    return false
                } send: { _ in throw URLError(.timedOut) }
            }
        }
        let retry = turn("What changed?")
        var creates = 0

        // The side chat exists: it opens with the message back in the composer, and nothing is sent again.
        let landed = ChatSideChatOpening(key: "agent:main:dashboard:side")
        await timedOut(landed)
        await #expect(throws: OpenClawChatOpeningTurnRejected.self) {
            try await landed.open(retry) {
                ChatSideChat.request(target: target, running: false, incognito: false, key: landed.key, turn: retry)
            } exists: { _ in true } send: { _ in
                creates += 1
                return created
            }
        }
        #expect(creates == 0)

        // The lookup fails: nothing is sent and the request stays for the next try.
        let unknown = ChatSideChatOpening(key: "agent:main:dashboard:side")
        await timedOut(unknown)
        await #expect(throws: URLError.self) {
            try await unknown.open(retry) {
                ChatSideChat.request(target: target, running: false, incognito: false, key: unknown.key, turn: retry)
            } exists: { _ in throw URLError(.networkConnectionLost) } send: { _ in
                creates += 1
                return created
            }
        }
        #expect(creates == 0)

        // No side chat under the key yet: the original request is repeated, never a new one.
        var sentKeys: [String] = []
        _ = try await unknown.open(retry) {
            ChatSideChat.request(target: target, running: false, incognito: false, key: unknown.key, turn: retry)
        } exists: { _ in false } send: { request in
            sentKeys.append(request.params["idempotencyKey"]?.value as? String ?? "")
            return created
        }
        #expect(sentKeys == [first.idempotencyKey])
    }

    @Test @MainActor func `an edited retry hands back the edit with the reply the earlier message started`() async {
        let opening = ChatSideChatOpening(key: "agent:main:dashboard:side")
        let target = OpenClawChatSessionTarget(sessionKey: "agent:main:main", agentID: "main")
        let created = Data(#"{"ok":true,"key":"agent:main:dashboard:side","runStarted":true,"runId":"r1"}"#.utf8)
        let first = OpenClawChatOpeningTurn(message: "Original", mentions: [], attachments: [], idempotencyKey: "a")
        let edit = OpenClawChatOpeningTurn(message: "Edited", mentions: [], attachments: [], idempotencyKey: "b")
        func request(_ turn: OpenClawChatOpeningTurn) -> OpenClawChatGatewayRequest {
            ChatSideChat.request(target: target, running: false, incognito: false, key: opening.key, turn: turn)
        }
        await #expect(throws: URLError.self) {
            try await opening.open(first) { request(first) } exists: { _ in false } send: { _ in
                throw URLError(.timedOut)
            }
        }
        let rejected = await #expect(throws: OpenClawChatOpeningTurnRejected.self) {
            try await opening.open(edit) { request(edit) } exists: { _ in false } send: { _ in created }
        }
        #expect(rejected?.runID == "r1")
    }

    @Test func `dictation running when Side chat opens stays the parent's until it ends`() {
        #expect(ChatSideChat.parentHoldsDictation(dictating: true, sheetOpening: true, heldBefore: false))
        #expect(ChatSideChat.parentHoldsDictation(dictating: true, sheetOpening: false, heldBefore: true))
        #expect(!ChatSideChat.parentHoldsDictation(dictating: false, sheetOpening: false, heldBefore: true))
        // Started in the open side chat.
        #expect(!ChatSideChat.parentHoldsDictation(dictating: true, sheetOpening: false, heldBefore: false))
    }

    @Test func `a voice note started in Side chat stays Side chat's until the recorder is free`() {
        #expect(ChatSideChat.ownsVoiceNote(recorderBusy: true, sheetOpen: true, ownedBefore: false))
        #expect(ChatSideChat.ownsVoiceNote(recorderBusy: true, sheetOpen: false, ownedBefore: true))
        #expect(!ChatSideChat.ownsVoiceNote(recorderBusy: true, sheetOpen: false, ownedBefore: false))
        #expect(!ChatSideChat.ownsVoiceNote(recorderBusy: false, sheetOpen: true, ownedBefore: true))
    }

    @Test func `a partial incognito row stays private without a flag`() throws {
        let data = Data(#"{"key":"agent:main:dashboard:incognito-demo","createdSurface":"side-chat"}"#.utf8)
        let row = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: data)
        #expect(row.isIncognitoSession)
        #expect(row.createdSurface == "side-chat")
        #expect(!OpenClawChatSessionEntry(key: "agent:main:dashboard:ordinary").isIncognitoSession)
    }

    @Test @MainActor func `private side chats bypass durable storage before session metadata arrives`() async throws {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        let gatewayID = "side-chat-\(UUID().uuidString)"
        app.connectedGatewayID = gatewayID
        let databases = try #require(await app.prepareClientDatabases())
        defer { try? databases.removeGatewayData(gatewayID: gatewayID) }
        let key = "agent:main:dashboard:child"
        let ordinary = ChatSideChatVisit(key: key, appModel: app, incognito: false).model
        defer { ordinary.detachTransport() }
        let transport = try #require(ordinary.transport as? IOSGatewayChatTransport)
        #expect(ordinary.transcriptCache != nil)
        #expect(ordinary.outbox != nil)
        let store = try #require(ordinary.composerDraftStore)
        #expect(transport.imageCacheProvider != nil)

        for (childKey, privateParent) in [(key, true), ("agent:main:dashboard:incognito-child", false)] {
            let child = ChatSideChatVisit(key: childKey, appModel: app, incognito: privateParent).model
            defer { child.detachTransport() }
            let childTransport = try #require(child.transport as? IOSGatewayChatTransport)
            #expect(child.transcriptCache == nil)
            #expect(child.outbox == nil)
            #expect(child.composerDraftStore == nil)
            #expect(childTransport.outboxGatewayID == nil)
            #expect(childTransport.imageCacheProvider == nil)
            child.input = "private draft"
            await child.persistComposerDraft()
            #expect(await store.loadComposerDraft(key: childKey) == .empty)
        }
    }

    @Test func `busy private sessions keep their scope and last complete reply`() {
        let request = ChatSideChat.request(
            target: .init(sessionKey: "global", agentID: "design"), running: true, incognito: true)
        #expect(request.params["agentId"]?.value as? String == "design")
        #expect(request.params["forkFrom"]?.value as? String == "last-completed")
        #expect(request.params["incognito"]?.value as? Bool == true)
    }
}
