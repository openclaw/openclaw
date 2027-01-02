import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI
@testable import OpenClawKit

struct ChatSideChatTests {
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

    @Test func `moving a side chat out names the exact session`() {
        var chat = OpenClawChatSessionEntry(key: "agent:main:dashboard:herbs", updatedAt: 1, label: nil)
        chat.sessionId = "herbs"
        let request = ChatSideChat.moveToTopLevelRequest(chat)
        #expect(request.method == "sessions.patch")
        #expect(request.params["key"]?.value as? String == "agent:main:dashboard:herbs")
        #expect(request.params["expectedSessionId"]?.value as? String == "herbs")
        #expect(request.params["sidebarRoot"]?.value as? Bool == true)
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
        var draft = ChatSideChatDraft(
            visit: visit, opening: ChatSideChatOpening(key: visit.model.sessionKey), parent: parent, owner: owner)

        #expect(draft.resumes(parent: parent, owner: owner))
        #expect(!draft.resumes(parent: parent, owner: ChatSideChatOwner(gateway: "gateway|a", profileID: "ben")))
        #expect(!draft.resumes(parent: parent, owner: ChatSideChatOwner(gateway: "gateway|b", profileID: "ana")))
        #expect(!draft.resumes(parent: parent, owner: nil))
        #expect(!draft.resumes(
            parent: OpenClawChatSessionTarget(sessionKey: "agent:main:other", agentID: "main"), owner: owner))

        #expect(draft.opensBeforeLatest(parent: parent, owner: owner))
        draft.isSetAside = true
        #expect(!draft.opensBeforeLatest(parent: parent, owner: owner))
        #expect(draft.resumes(parent: parent, owner: owner))
    }

    @Test func `side chats list the most recently used first and only for their own chat`() throws {
        let rows = try JSONDecoder().decode([OpenClawChatSessionEntry].self, from: Data(#"""
        [{"key":"old","createdSurface":"side-chat","parentSessionKey":"main","createdAt":1,"lastInteractionAt":5},
         {"key":"new","createdSurface":"side-chat","parentSessionKey":"main","createdAt":2,"lastInteractionAt":9},
         {"key":"unused","createdSurface":"side-chat","parentSessionKey":"main","createdAt":7},
         {"key":"archived","createdSurface":"side-chat","parentSessionKey":"main","createdAt":20,"archived":true},
         {"key":"elsewhere","createdSurface":"side-chat","parentSessionKey":"other","createdAt":20},
         {"key":"child","parentSessionKey":"main","createdAt":20}]
        """#.utf8))
        #expect(ChatSideChat.existing(in: rows, parentKey: "main").map(\.key) == ["new", "unused", "old"])
        let request = ChatSideChat.existingRequest(parentKey: "main")
        #expect(request.method == "sessions.list")
        #expect(request.params["spawnedBy"]?.value as? String == "main")
        let found = ChatSideChatLookup(owner: ChatSideChatOwner(gateway: "a", profileID: "ana"), chats: rows)
        #expect(found.rows(for: ChatSideChatOwner(gateway: "a", profileID: "ana")).count == rows.count)
        #expect(found.rows(for: ChatSideChatOwner(gateway: "b", profileID: "ana")).isEmpty)
        #expect(found.rows(for: nil).isEmpty)
    }

    @Test func `archived and deleted side chats leave the lookup`() throws {
        let owner = ChatSideChatOwner(gateway: "a", profileID: "ana")
        let rows = try JSONDecoder().decode([OpenClawChatSessionEntry].self, from: Data(#"""
        [{"key":"one","createdSurface":"side-chat","parentSessionKey":"main"},
         {"key":"two","createdSurface":"side-chat","parentSessionKey":"main"},
         {"key":"three","createdSurface":"side-chat","parentSessionKey":"main"}]
        """#.utf8))
        var found = ChatSideChatLookup(owner: owner, chats: rows)
        for payload in [
            #"{"sessionKey":"one","reason":"patch","session":{"key":"one","archived":true}}"#,
            #"{"sessionKey":"two","reason":"patch","session":{"key":"two","archived":false}}"#,
            #"{"sessionKey":"three","reason":"delete"}"#,
        ] {
            try found.apply(JSONDecoder().decode(EventFrame.self, from: Data(
                #"{"type":"event","event":"sessions.changed","payload":\#(payload)}"#.utf8)))
        }
        #expect(found.rows(for: owner).map(\.key) == ["two"])
        found.remove("two")
        #expect(found.rows(for: owner).isEmpty)
        found.restore(rows[1])
        found.restore(rows[1])
        #expect(found.rows(for: owner).map(\.key) == ["two"])
    }

    @Test func `a side chat still being archived does not reopen`() throws {
        let rows = try JSONDecoder().decode([OpenClawChatSessionEntry].self, from: Data(#"""
        [{"key":"new","createdSurface":"side-chat","parentSessionKey":"main","createdAt":2},
         {"key":"old","createdSurface":"side-chat","parentSessionKey":"main","createdAt":1}]
        """#.utf8))
        #expect(ChatSideChat.existing(in: rows, parentKey: "main").map(\.key) == ["new", "old"])
        #expect(ChatSideChat.existing(in: rows, parentKey: "main", except: ["new"]).map(\.key) == ["old"])
    }

    @Test func `only a saved, idle side chat can be archived`() throws {
        func canArchive(
            _ json: String, isReplying: Bool = false, holdsVoiceNote: Bool = false) throws -> Bool
        {
            try ChatSideChat.canArchive(
                JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(json.utf8)),
                isReplying: isReplying,
                holdsVoiceNote: holdsVoiceNote)
        }
        #expect(try canArchive(#"{"key":"side","sessionId":"s1"}"#))
        #expect(try !canArchive(#"{"key":"side"}"#))
        #expect(try !canArchive(#"{"key":"side","sessionId":"s1"}"#, isReplying: true))
        #expect(try !canArchive(#"{"key":"side","sessionId":"s1"}"#, holdsVoiceNote: true))
        #expect(try !canArchive(#"{"key":"side","sessionId":"s1","hasActiveRun":true}"#))
        #expect(try !canArchive(#"{"key":"side","sessionId":"s1","hasActiveSubagentRun":true}"#))
        #expect(try !canArchive(#"{"key":"side","sessionId":"s1","archived":true}"#))
    }

    @Test func `a side chat is behind only once the main chat was used after it`() throws {
        func row(_ json: String) throws -> OpenClawChatSessionEntry {
            try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(json.utf8))
        }
        let side = try row(#"{"key":"side","createdSurface":"side-chat","lastInteractionAt":5}"#)
        let running = try row(
            #"{"key":"side","createdSurface":"side-chat","lastInteractionAt":5,"hasActiveRun":true}"#)
        let earlier = try row(#"{"key":"main","lastInteractionAt":4}"#)
        let later = try row(#"{"key":"main","lastInteractionAt":6}"#)
        #expect(!ChatSideChat.isBehind(side, parent: earlier))
        #expect(ChatSideChat.isBehind(side, parent: later))
        #expect(!ChatSideChat.isBehind(running, parent: later))
        #expect(!ChatSideChat.isBehind(later, parent: later))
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
        // After a refused replay the side chat's key is looked up; here it names no session.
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
            GatewayResponseError(method: "sessions.create", code: "UNAVAILABLE", message: "busy", details: nil),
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
        #expect(Array(sent.suffix(5)) == Array(repeating: first2.idempotencyKey, count: 5))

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

    @MainActor
    private func openSideChat(
        _ opening: ChatSideChatOpening,
        turnID: String,
        exists: Result<Bool, any Error> = .failure(CancellationError()),
        reconnects: Bool = false,
        answers: [Result<Data, any Error>]) async
        -> (result: Result<OpenClawChatSendResponse, any Error>, sent: [String], lookups: Int)
    {
        let target = OpenClawChatSessionTarget(sessionKey: "agent:main:main", agentID: "main")
        let turn = OpenClawChatOpeningTurn(message: "Hello", mentions: [], attachments: [], idempotencyKey: turnID)
        var sent: [String] = []
        var lookups = 0
        do {
            let response = try await opening.open(turn) {
                ChatSideChat.request(target: target, running: false, incognito: false, key: opening.key, turn: turn)
            } exists: { _ in
                lookups += 1
                return try exists.get()
            } reconnected: { _ in
                reconnects
            } send: { request in
                sent.append(request.params["idempotencyKey"]?.value as? String ?? "")
                return try answers[sent.count - 1].get()
            }
            return (.success(response), sent, lookups)
        } catch { return (.failure(error), sent, lookups) }
    }

    @Test @MainActor func `a create whose connection drops is repeated exactly after the reconnect`() async throws {
        let created = Data(#"{"ok":true,"key":"agent:main:dashboard:side","runStarted":true,"runId":"r1"}"#.utf8)
        let replayed = Data(#"{"ok":true,"key":"agent:main:dashboard:side","creationReplayed":true}"#.utf8)
        let lost = Result<Data, any Error>.failure(GatewayRequestSocketLost())

        let back = await self.openSideChat(
            ChatSideChatOpening(key: "agent:main:dashboard:side"),
            turnID: "first", reconnects: true, answers: [lost, .success(created)])
        #expect(try back.result.get().runId == "r1")
        #expect(back.sent == ["first", "first"])

        let forgotten = await self.openSideChat(
            ChatSideChatOpening(key: "agent:main:dashboard:side"),
            turnID: "first", reconnects: true, answers: [lost, .success(replayed)])
        #expect(throws: OpenClawChatOpeningTurnRejected.self) { try forgotten.result.get() }
        #expect(forgotten.sent == ["first", "first"])

        let offline = ChatSideChatOpening(key: "agent:main:dashboard:side")
        let away = await self.openSideChat(offline, turnID: "first", answers: [lost])
        #expect(throws: GatewayRequestSocketLost.self) { try away.result.get() }
        let again = await self.openSideChat(offline, turnID: "second", answers: [.success(created)])
        #expect(try again.result.get().runId == "r1")
        #expect(away.sent + again.sent == ["first", "first"])
        #expect(back.lookups + forgotten.lookups + away.lookups + again.lookups == 0)
    }

    @Test @MainActor func `a create is not repeated by itself once the time to repeat it safely is over`() async {
        let late = await self.openSideChat(
            ChatSideChatOpening(key: "agent:main:dashboard:side", replayWindow: .zero),
            turnID: "first", exists: .success(false), reconnects: true,
            answers: [.failure(GatewayRequestSocketLost()), .failure(CancellationError())])
        #expect(throws: GatewayRequestSocketLost.self) { try late.result.get() }
        #expect(late.sent == ["first"])
        #expect(late.lookups == 0)
    }

    @Test(.timeLimit(.minutes(1)), arguments: ["ana", "ben", nil])
    @MainActor func `a side chat uses a connection only for the account that wrote in it`(
        account: String?) async throws
    {
        let socketSession = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let request = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": #require(request["id"] as? String), "ok": true,
                    "payload": account.map { ["profile": ["id": $0]] } ?? [:],
                ] as [String: Any])))
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect", methods: ["users.self", "sessions.create"]))
            })
        })
        let gateway = GatewayNodeSession()
        let gatewayID = "side-chat-account-\(UUID().uuidString)"
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = gatewayID
        try await gateway.connect(
            url: #require(URL(string: "ws://side-chat-account-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: socketSession),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        let ana = ChatSideChatOwner(gateway: gatewayID, profileID: "ana")
        let unknown = ChatSideChatOwner(gateway: gatewayID, profileID: nil)
        let forAna = await ChatSideChat.route(on: gateway, gatewayID: gatewayID, of: ana)
        let forUnknown = await ChatSideChat.route(on: gateway, gatewayID: gatewayID, of: unknown)
        let elsewhere = await ChatSideChat.route(on: gateway, gatewayID: "other", of: ana)
        await gateway.disconnect()
        #expect((forAna != nil) == (account == "ana"))
        #expect(forUnknown != nil)
        #expect(elsewhere == nil)
    }

    @Test @MainActor func `a refused repeat is settled only by what the Gateway knows of the side chat`() async {
        let created = Data(#"{"ok":true,"key":"agent:main:dashboard:side","runStarted":true,"runId":"r1"}"#.utf8)
        let refusal = GatewayResponseError(method: "sessions.create", code: "FORBIDDEN", message: "no", details: nil)
        let unsent = OpenClawChatTransportSendError.notDispatched
        let outcomes: [(error: any Error, exists: Result<Bool, any Error>, opens: Bool, next: String)] = [
            (refusal, .success(true), true, "second"),
            (refusal, .success(false), false, "second"),
            (refusal, .failure(URLError(.timedOut)), false, "first"),
            (unsent, .success(true), true, "second"),
            (unsent, .success(false), false, "first"),
        ]
        for outcome in outcomes {
            let opening = ChatSideChatOpening(key: "agent:main:dashboard:side")
            let refused = await self.openSideChat(
                opening, turnID: "first", exists: outcome.exists, reconnects: true,
                answers: [.failure(GatewayRequestSocketLost()), .failure(outcome.error)])
            #expect(refused.sent == ["first", "first"])
            #expect(refused.lookups == 1)
            #expect(throws: (any Error).self) { try refused.result.get() }
            if case let .failure(error) = refused.result {
                #expect((error is OpenClawChatOpeningTurnRejected) == outcome.opens)
            }
            let next = await self.openSideChat(opening, turnID: "second", answers: [.success(created)])
            #expect(next.sent == [outcome.next])
        }
    }

    @Test @MainActor func `a create too old to repeat safely is looked up first`() async {
        let created = Data(#"{"ok":true,"key":"agent:main:dashboard:side","runStarted":true,"runId":"r1"}"#.utf8)
        let outcomes: [(exists: Result<Bool, any Error>, sent: [String])] = [
            (.success(true), []),
            (.success(false), ["first"]),
            (.failure(URLError(.timedOut)), []),
        ]
        for outcome in outcomes {
            let opening = ChatSideChatOpening(key: "agent:main:dashboard:side", replayWindow: .zero)
            _ = await self.openSideChat(opening, turnID: "first", answers: [.failure(URLError(.timedOut))])
            let late = await self.openSideChat(
                opening, turnID: "second", exists: outcome.exists, answers: [.success(created)])
            #expect(late.lookups == 1)
            #expect(late.sent == outcome.sent)
            let next = await self.openSideChat(
                opening, turnID: "third", exists: .success(false), answers: [.success(created)])
            #expect(next.sent == [(try? outcome.exists.get()) == nil ? "first" : "third"])
        }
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

    @Test @MainActor func `a side chat keeps its owner through a reconnect, until the login or account changes`() async throws {
        let isolation = await GatewayRegistryTestIsolation()
        defer { isolation.restore() }
        let url = try #require(URL(string: "ws://127.0.0.1:29475"))
        func config(_ token: String) -> GatewayConnectConfig {
            GatewayConnectConfig(
                url: url,
                stableID: "side-chat-owner",
                token: token,
                nodeOptions: GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions)
        }
        let app = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        app.activeGatewayConnectConfig = config("synthetic-first")
        app.apply(.connected(GatewaySessionInfo(profileID: "ana")), to: .operator, route: nil)
        let visit = ChatSideChatVisit(key: "agent:main:dashboard:side", appModel: app, incognito: true)
        defer { visit.model.detachTransport() }
        let owner = try #require(visit.owner)
        #expect(owner.profileID == "ana")
        func current() -> ChatSideChatOwner? {
            ChatSideChatOwner.current(app, continuing: [visit])
        }

        app.apply(.dropped, to: .operator, route: nil)
        #expect(current() == owner)
        app.apply(.connected(GatewaySessionInfo(profileID: nil)), to: .operator, route: nil)
        #expect(ChatSideChatOwner(app)?.profileID == nil)
        #expect(current() == owner)
        let next = ChatSideChatVisit(
            key: "agent:main:dashboard:next", appModel: app, incognito: true, owner: current())
        defer { next.model.detachTransport() }
        #expect(ChatSideChatOwner.current(app, continuing: [next]) == owner)
        let unknown = ChatSideChatVisit(key: "agent:main:dashboard:unknown", appModel: app, incognito: true)
        defer { unknown.model.detachTransport() }
        #expect(ChatSideChatOwner.current(app, continuing: [unknown]) == unknown.owner)
        app.apply(.connected(GatewaySessionInfo(profileID: "ana")), to: .operator, route: nil)
        #expect(current() == owner)

        app.apply(.connected(GatewaySessionInfo(profileID: "ben")), to: .operator, route: nil)
        #expect(current()?.profileID == "ben")
        app.apply(.connected(GatewaySessionInfo(profileID: "ana")), to: .operator, route: nil)
        app.activeGatewayConnectConfig = config("synthetic-second")
        #expect(current() != owner)
        #expect(current()?.profileID == nil)
        app.apply(.connected(GatewaySessionInfo(profileID: nil)), to: .operator, route: nil)
        #expect(current() != owner)
        #expect(ChatSideChatOwner.current(app, continuing: [unknown]) != unknown.owner)
        app.apply(.connected(GatewaySessionInfo(profileID: "ana")), to: .operator, route: nil)
        #expect(current() == owner)
    }

    @Test @MainActor func `side chat lookup subscribes only to session changes`() async {
        let gateway = GatewayNodeSession()
        let subscription = await ChatSideChatLookup.makeSessionEventSubscription(gateway: gateway)
        await gateway._test_broadcastServerEvent(EventFrame(type: "event", event: "sessions.changed"))
        for index in 0..<50 {
            await gateway._test_broadcastServerEvent(EventFrame(
                type: "event", event: index.isMultiple(of: 2) ? "chat" : "agent"))
        }
        await gateway._test_broadcastServerEvent(EventFrame(type: "event", event: "sessions.changed"))
        subscription.cancel()
        var events: [String] = []
        for await frame in subscription.events {
            events.append(frame.event)
        }
        #expect(events == ["sessions.changed", "sessions.changed"])
    }
}
