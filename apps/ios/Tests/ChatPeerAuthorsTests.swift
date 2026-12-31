import Foundation
import SwiftUI
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatPeerAuthorsTests {
    private static func message(_ id: String, role: String = "user", sender: (String, String)? = nil) throws
        -> OpenClawChatMessage
    {
        let meta = sender.map {
            #","__openclaw":{"id":"\#(id)","senderIdentity":{"type":"profile","id":"\#($0.0)"},"#
                + #""senderId":"\#($0.0)","senderName":"\#($0.1)"}"#
        } ?? #","__openclaw":{"id":"\#(id)"}"#
        let json = #"{"role":"\#(role)","content":"\#(id)"\#(meta)}"#
        return try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
    }

    private static func channel(_ id: String, name: String, owner: Bool) throws -> OpenClawChatMessage {
        let json = #"""
        {"role":"user","content":"Hi","__openclaw":{"senderName":"\#(name)","senderIsOwner":\#(owner),
        "senderId":"\#(id)","senderIdentity":{"type":"observation","id":"\#(id)","pluginId":"whatsapp",
        "accountId":"default","senderKind":"unknown"}}}
        """#
        return try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
    }

    @Test func `transcript distinguishes own peer and unattributed messages`() throws {
        let rows = try [
            Self.message("a", sender: ("obviyus", "obviyus")),
            Self.message("b", sender: ("obviyus", "obviyus")),
            Self.message("c", role: "assistant"),
            Self.message("d", sender: ("you", "Victor")),
            Self.message("e", sender: ("josh", "josh")),
            Self.message("f"),
            Self.message("g"),
            Self.channel("you", name: "Alex", owner: true),
            Self.channel("peer", name: "Blair", owner: false),
        ].map(ChatTranscriptRow.message)
        let placements = ChatPeerAuthorship.placements(in: rows, viewerProfileID: "you")
        func placement(_ index: Int) -> ChatPeerPlacement? {
            guard case let .message(message) = rows[index] else { return nil }
            return placements[message.presentationID]
        }
        #expect(placement(0)?.showsAuthor == true)
        #expect(placement(1)?.showsAuthor == false)
        #expect(placement(4)?.showsAuthor == true)
        #expect(placement(2) == nil)
        #expect(placement(3) == nil)
        #expect(placement(5)?.author.name == "Message")
        #expect(placement(5)?.showsAuthor == false)
        #expect(placement(4)?.author.name == "josh")
        #expect(placement(7)?.author.name == "Alex")
        #expect(placement(7)?.author.sender?.channel == "whatsapp")
        #expect(placement(8)?.author.name == "Blair")
        #expect(placement(8)?.showsAuthor == true)
        #expect(ChatReplyAttribution.lines(in: [rows[7], rows[8], rows[2]]).isEmpty)

        let groups = ChatAssistantRunGroup.build(rows, liveRunID: nil, hasLiveContent: false, searchActive: false)
        let cells = ChatAssistantListCell.cells(groups[...])
        let spacing = ChatRowSpacing(cells, peers: placements)
        func gap(after index: Int) -> CGFloat {
            spacing.bottom(cells[index]) + spacing.top(cells[index + 1])
        }
        #expect(gap(after: 0) == 3)
        #expect(gap(after: 3) == 24)
        #expect(gap(after: 4) == gap(after: 3))
        #expect(gap(after: 5) == gap(after: 3))

        let partial = #"{"role":"user","content":"Hi","__openclaw":{"senderIdentity":{"id":"you"}}}"#
        let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(partial.utf8))
        #expect(ChatPeerAuthorship
            .placements(in: [.message(message)], viewerProfileID: "you")[message.presentationID] != nil)
    }

    @MainActor @Test func `reply and transcript preserve only recorded or local authorship`() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.sessionPresence.routeID = UUID()
        model.sessionPresence.hasMultiplePeople = true
        let own = try Self.message("a", sender: ("alpha", "Alex"))
        let peer = try Self.message("b", sender: ("beta", "Blair"))
        let unattributed = try Self.message("c")
        let queued = try Self.message("d")
        let channel = try Self.channel("you", name: "Alex", owner: true)
        #expect(model.replySenderLabel(for: channel, assistantName: nil) == "Message")
        model.optimisticSendMessageID = queued.id
        let rows = [own, peer, unattributed, queued].map(ChatTranscriptRow.message)
        let beforePresence = ChatPeerAuthorship.placements(in: rows, model: model)
        #expect(beforePresence[own.presentationID]?.author.name == "Alex")
        #expect(beforePresence[own.presentationID]?.showsAuthor == false)
        #expect(beforePresence[peer.presentationID]?.author.name == "Blair")
        #expect(beforePresence[peer.presentationID]?.showsAuthor == false)
        #expect(beforePresence[queued.presentationID] == nil)
        #expect(beforePresence[unattributed.presentationID]?.author.name == "Message")
        model.sessionPresence.viewerProfileID = "alpha"
        let placements = ChatPeerAuthorship.placements(in: rows, model: model)
        #expect(placements[own.presentationID] == nil)
        #expect(placements[peer.presentationID]?.showsAuthor == true)
        #expect(placements[peer.presentationID]?.author.name == "Blair")
        #expect(placements[unattributed.presentationID]?.author == .unattributed)
        #expect(placements[queued.presentationID] == nil)
        for (message, label) in [(own, "Alex"), (peer, "Blair"), (unattributed, "Message"), (queued, "You")] {
            model.setReplyTarget(message, assistantName: nil)
            #expect(model.replyTarget?.senderLabel == label)
            #expect(model.replyTarget?.sourceMessageID == message.transcriptMessageID)
        }
    }

    @MainActor @Test func `solo history needs a recorded viewer or positive local send evidence`() throws {
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.sessionPresence.routeID = UUID()
        model.sessionPresence.viewerProfileID = "alpha"
        #expect(!model.gatewayHasMultiplePeople)
        let own = try Self.message("a", sender: ("alpha", "Alex"))
        let history = try Self.message("b")
        let saved = try Self.message("c")
        let echo = try Self.message("d")
        model.outboxStatesByMessageID[saved.id] = .queued
        model.pendingLocalUserEchoMessageIDsByRunID["local"] = echo.id
        let placements = ChatPeerAuthorship.placements(
            in: [own, history, saved, echo].map(ChatTranscriptRow.message), model: model)
        #expect(placements.count == 1)
        #expect(placements[history.presentationID]?.author == .unattributed)
        for (message, label) in [(own, "Alex"), (history, "Message"), (saved, "You"), (echo, "You")] {
            model.setReplyTarget(message, assistantName: nil)
            #expect(model.replyTarget?.senderLabel == label)
        }
    }

    @MainActor @Test func `history keeps message sides while presence is unavailable`() async throws {
        let registryIsolation = await GatewayRegistryTestIsolation()
        defer { registryIsolation.restore() }
        let app = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        app.apply(.connected(GatewaySessionInfo(profileID: "alpha")), to: .operator, route: nil)
        app.chatPresentation.sync(appModel: app)
        let model = try #require(app.chatPresentation.viewModel)
        defer { model.detachTransport() }
        let own = try Self.message("a", sender: ("alpha", "Alex"))
        let peer = try Self.message("b", sender: ("beta", "Blair"))
        let unknown = try Self.message("c")
        model.healthOK = true
        model.sessionPresence.routeID = UUID()
        model.sessionPresence.viewerProfileID = "alpha"
        model.resetSessionPresence()
        let history = OpenClawChatHistoryPayload(
            sessionKey: model.sessionKey, sessionId: "chat", messages: [], thinkingLevel: nil, hasMore: false)
        #expect(model.applyHistoryPayload(
            history,
            for: model.beginHistoryRequest(),
            preservingOptimisticLocalMessages: false,
            decodedMessages: [own, peer, unknown]))
        #expect(model.sessionPresence.routeID == nil)
        let rows = model.messages.map(ChatTranscriptRow.message)
        let placements = ChatPeerAuthorship.placements(in: rows, model: model)
        #expect(placements[own.presentationID] == nil)
        #expect(placements[peer.presentationID]?.showsAuthor == true)
        #expect(placements[unknown.presentationID]?.author == .unattributed)

        app.apply(.connected(GatewaySessionInfo(profileID: "beta")), to: .operator, route: nil)
        let switched = ChatPeerAuthorship.placements(in: rows, model: model)
        #expect(switched[own.presentationID]?.showsAuthor == true)
        #expect(switched[peer.presentationID] == nil)
    }

    @Test func `the hue matches the web's identity hue`() {
        // ui/src/lib/identity-avatar.ts on the same IDs (board 02-M1): 3, 288 and 59.
        #expect(OpenClawChatParticipantColors.hue(for: "mock-user-obviyus") == 3)
        #expect(OpenClawChatParticipantColors.hue(for: "mock-user-josh") == 288)
        #expect(OpenClawChatParticipantColors.hue(for: "mock-user-mariana") == 59)
    }

    @Test func `initials take the first two words`() {
        #expect(OpenClawChatParticipantColors.initials(for: "Mariana Albuquerque Fontes") == "MA")
        #expect(OpenClawChatParticipantColors.initials(for: "obviyus") == "O")
    }

    @Test func `bubble fill distinguishes peer viewer and unattributed messages`() {
        for scheme in [ColorScheme.light, .dark] {
            let josh = OpenClawChatParticipantColors.hue(for: "mock-user-josh")
            let peer = ChatPeerAuthor.person(ChatMessageSender(key: "profile:josh", name: "Josh"), hue: josh)
            #expect(OpenClawChatTheme.userBubbleSurface(in: scheme, accent: nil, author: peer)
                == OpenClawChatParticipantColors.bubble(hue: josh, scheme: scheme))
            var environment = EnvironmentValues()
            environment.colorScheme = scheme
            let neutral = OpenClawChatTheme.userBubbleSurface(in: scheme, accent: nil, author: .unattributed)
                .resolve(in: environment)
            #expect(neutral == OpenClawChatTheme.assistantBubble.resolve(in: environment))
            #expect(neutral != OpenClawChatTheme.userBubbleSurface(in: scheme, accent: nil).resolve(in: environment))
        }
    }
}
