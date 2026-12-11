import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatGuestSuggestionTests {
    private func invitedRow() throws -> OpenClawChatSessionEntry {
        try JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data(
                #"{"key":"agent:main:weekend","visibility":"shared","sharingRole":"viewer","invitedAccess":"suggest"}"#
                    .utf8))
    }

    @Test func `invitation selects text suggestions`() throws {
        var row = try self.invitedRow()
        #expect(row.usesSuggestionComposer)
        row.visibility = .suggest
        row.invitedAccess = .read
        #expect(!row.usesSuggestionComposer)
        row.invitedAccess = .send
        #expect(!row.usesSuggestionComposer)
        row.invitedAccess = nil
        #expect(row.usesSuggestionComposer)
        row.sharingRole = .owner
        #expect(!row.usesSuggestionComposer)
    }

    @Test func `guest submission uses the suggestion receipt`() async throws {
        let row = try self.invitedRow()
        let model = OpenClawChatViewModel(
            sessionKey: row.key,
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.sessions = [row]
        model.healthOK = true
        model.sessionParticipation.suggestions.target = model.currentSessionTarget
        model.input = "Add a museum stop."
        #expect(model.send() == nil)
        model.sessionParticipation.suggestions.addLease = .init(
            routeID: UUID(), methods: ["session.suggestions.add", "session.suggestions.list"], userID: "riley",
            isCurrent: { true }, send: { request in
                #expect(request.method == "session.suggestions.add")
                #expect(request.params["sessionKey"]?.stringValue == "agent:main:weekend")
                #expect(request.params["agentId"]?.stringValue == "main")
                #expect(request.params["text"]?.stringValue == "Add a museum stop.")
                return Data(
                    #"{"suggestion":{"id":"s-1","sessionKey":"agent:main:weekend","agentId":"main","author":{"type":"human","id":"riley","label":"Riley"},"text":"Add a museum stop.","createdAt":1,"state":"pending"}}"#
                        .utf8)
            })
        let submitted = try #require(model.send())
        #expect(model.send() == nil)
        await submitted.value
        #expect(model.input.isEmpty)
        #expect(model.sessionParticipation.suggestions.pending.map(\.id) == ["s-1"])
        #expect(model.messages.isEmpty)
    }

    @Test func `refused suggestion preserves the draft`() async throws {
        let row = try self.invitedRow()
        let model = OpenClawChatViewModel(
            sessionKey: row.key,
            transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.sessions = [row]
        model.healthOK = true
        model.sessionParticipation.suggestions.target = model.currentSessionTarget
        model.sessionParticipation.suggestions.addLease = .init(
            routeID: UUID(), methods: ["session.suggestions.add", "session.suggestions.list"], userID: "riley",
            isCurrent: { true }, send: { _ in throw CancellationError() })
        model.input = "Keep this draft."
        let submitted = try #require(model.send())
        await submitted.value
        #expect(model.errorText != nil)
        #expect(model.input == "Keep this draft.")
        #expect(model.sessionParticipation.suggestions.pending.isEmpty)
        #expect(model.messages.isEmpty)
    }
}
