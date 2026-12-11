import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatGuestSuggestionTests {
    private nonisolated static let receiptJSON =
        #"{"suggestion":{"id":"s-1","sessionKey":"agent:main:weekend","agentId":"main","author":{"type":"human","id":"riley","label":"Riley"},"text":"Add a museum stop.","createdAt":1,"state":"pending"}}"#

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
                return Data(Self.receiptJSON.utf8)
            })
        let submitted = try #require(model.send())
        #expect(model.send() == nil)
        await submitted.value
        #expect(model.input.isEmpty)
        #expect(model.sessionParticipation.suggestions.pending.map(\.id) == ["s-1"])
        #expect(model.messages.isEmpty)
    }

    enum SwitchedReceipt: CaseIterable {
        case acceptedInMemory, acceptedInStore, returnedBeforeReceipt, refused, retyped
    }

    @Test(arguments: SwitchedReceipt.allCases)
    func `suggestion receipt settles only its originating draft`(_ receipt: SwitchedReceipt) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = receipt == .acceptedInMemory ? nil : try OpenClawClientDatabases(directoryURL: directory)
            .store(gatewayID: "suggestion-fixture")
        let row = try self.invitedRow()
        let model = OpenClawChatViewModel(
            sessionKey: row.key, transport: LocalFixtureChatTransport(fixture: .appScreenshots), outbox: store)
        defer { model.detachTransport() }
        model.syncComposerDraftKey()
        await model.composerDraftSync.load?.value
        #expect(model.composerDraftKey == (store == nil ? nil : row.key))
        model.sessions = [row]
        model.healthOK = true
        model.sessionParticipation.suggestions.target = model.currentSessionTarget
        let submittedText = "Add a museum stop."
        let otherKey = "agent:main:notes"
        model.sessionParticipation.suggestions.addLease = .init(
            routeID: UUID(), methods: ["session.suggestions.add"], userID: "riley", isCurrent: { true },
            send: { _ in
                let loading = await MainActor.run {
                    if receipt == .retyped {
                        model.input = "New edit"
                        model.input = submittedText
                    }
                    model.switchSession(to: otherKey)
                    return model.composerDraftSync.load
                }
                await loading?.value
                await MainActor.run {
                    model.input = submittedText
                    if receipt == .returnedBeforeReceipt { model.switchSession(to: row.key) }
                }
                if receipt == .refused { throw CancellationError() }
                return Data(Self.receiptJSON.utf8)
            })
        model.input = submittedText
        let submission = try #require(model.send())
        await submission.value
        if receipt == .returnedBeforeReceipt {
            #expect(model.sessionKey == row.key)
            #expect(model.input.isEmpty)
        } else {
            #expect(model.sessionKey == otherKey)
            #expect(model.input == submittedText)
            #expect(model.sessionParticipation.suggestions.pending.isEmpty)
            model.switchSession(to: row.key)
        }
        await model.composerDraftSync.load?.value
        let expected = receipt == .refused || receipt == .retyped ? submittedText : ""
        #expect(model.input == expected)
        if let store { #expect(await store.loadComposerDraft(key: row.key)?.text == expected) }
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
