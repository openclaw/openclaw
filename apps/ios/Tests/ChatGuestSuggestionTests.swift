import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatGuestSuggestionTests {
    private nonisolated static let receiptJSON =
        #"{"suggestion":{"id":"s-1","sessionKey":"agent:main:weekend","agentId":"main","# +
        #""author":{"type":"human","id":"riley","label":"Riley"},"text":"Add a museum stop.","# +
        #""createdAt":1,"state":"pending"}}"#

    private func invitedRow() throws -> OpenClawChatSessionEntry {
        try JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data(
                #"{"key":"agent:main:weekend","visibility":"shared","sharingRole":"viewer","invitedAccess":"suggest"}"#
                    .utf8))
    }

    private func guestChat(
        _ row: OpenClawChatSessionEntry, store: OpenClawChatSQLiteTranscriptCache? = nil) async -> OpenClawChatViewModel
    {
        let model = OpenClawChatViewModel(
            sessionKey: row.key, transport: LocalFixtureChatTransport(fixture: .appScreenshots), outbox: store)
        model.syncComposerDraftKey()
        await model.composerDraftSync.load?.value
        model.sessions = [row]
        model.healthOK = true
        model.sessionParticipation.suggestions.target = model.currentSessionTarget
        return model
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

    private func grantSuggestions(in model: OpenClawChatViewModel) {
        model.sessionParticipation.suggestions.addLease = .init(
            routeID: UUID(),
            methods: ["session.suggestions.add", "session.suggestions.list"],
            userID: "riley",
            isCurrent: { true },
            send: { request in
                #expect(request.method == "session.suggestions.add")
                #expect(request.params["sessionKey"]?.stringValue == "agent:main:weekend")
                #expect(request.params["agentId"]?.stringValue == "main")
                #expect(request.params["text"]?.stringValue == "Add a museum stop.")
                return Data(Self.receiptJSON.utf8)
            })
    }

    @Test func `guest submission uses the suggestion receipt`() async throws {
        let row = try self.invitedRow()
        let model = await self.guestChat(row)
        defer { model.detachTransport() }
        model.input = "Add a museum stop."
        #expect(model.send() == nil)
        self.grantSuggestions(in: model)
        let submitted = try #require(model.send())
        #expect(model.send() == nil)
        await submitted.value
        #expect(model.input.isEmpty)
        #expect(model.sessionParticipation.suggestions.pending.map(\.id) == ["s-1"])
        #expect(model.messages.isEmpty)
    }

    @Test func `a guest can send a first dictated suggestion only with a current grant`() async throws {
        let row = try self.invitedRow()
        let model = await self.guestChat(row)
        defer { model.detachTransport() }
        var delivery = ChatDictationDelivery()
        var control = OpenClawChatDictationControl(
            phase: .listening,
            isAvailable: true,
            partialTranscript: "Add a museum",
            level: 0,
            start: { nil },
            finish: {},
            cancel: {})
        #expect(!delivery.canRequestSend(control, in: model))
        self.grantSuggestions(in: model)
        #expect(model.input.isEmpty && !model.canSend)
        #expect(delivery.canRequestSend(control, in: model))
        control.partialTranscript = ""
        #expect(!delivery.canRequestSend(control, in: model))
        let snapshot = model.currentSessionSnapshot()
        _ = delivery.request(send: true, in: model)
        delivery.complete("Add a museum stop.", for: snapshot, in: model)
        let ready = delivery.consume(for: model)
        try #require(ready)
        let submitted = try #require(model.send())
        await submitted.value
        #expect(model.sessionParticipation.suggestions.pending.map(\.id) == ["s-1"])
        #expect(model.messages.isEmpty && model.input.isEmpty)

        _ = delivery.request(send: true, in: model)
        model.sessionParticipation.suggestions.addLease = nil
        delivery.complete("Keep this draft.", for: snapshot, in: model)
        let revoked = delivery.consume(for: model)
        #expect(!revoked && model.input == "Keep this draft.")
    }

    enum SwitchedReceipt: CaseIterable {
        case acceptedInMemory, acceptedInStore, returnedBeforeReceipt, refused, retyped
        case recallThenSwitch, recallWithoutSwitch, editThenRecall
    }

    @Test(arguments: SwitchedReceipt.allCases)
    func `suggestion receipt settles only its originating draft`(_ receipt: SwitchedReceipt) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = receipt == .acceptedInMemory ? nil : try OpenClawClientDatabases(directoryURL: directory)
            .store(gatewayID: "suggestion-fixture")
        let row = try self.invitedRow()
        let model = await self.guestChat(row, store: store)
        defer { model.detachTransport() }
        #expect(model.composerDraftKey == (store == nil ? nil : row.key))
        let submittedText = "Add a museum stop."
        let otherKey = "agent:main:notes"
        model.sessionParticipation.suggestions.addLease = .init(
            routeID: UUID(),
            methods: ["session.suggestions.add"],
            userID: "riley",
            isCurrent: { true },
            send: { _ in
                let loading = await MainActor.run {
                    if receipt == .retyped || receipt == .editThenRecall {
                        model.input = "New edit"
                        model.input = submittedText
                    }
                    if [.recallThenSwitch, .recallWithoutSwitch, .editThenRecall].contains(receipt) {
                        model.recordSuccessfulInput("Previous input", sessionKey: model.visibleComposerKey)
                        #expect(model.recallPreviousInput(caretOnFirstLine: true))
                        if receipt != .recallThenSwitch { return nil as Task<Void, Never>? }
                    }
                    model.switchSession(to: otherKey)
                    return model.composerDraftSync.load
                }
                await loading?.value
                await MainActor.run {
                    if model.sessionKey == otherKey { model.input = submittedText }
                    if receipt == .returnedBeforeReceipt { model.switchSession(to: row.key) }
                }
                if receipt == .refused { throw CancellationError() }
                return Data(Self.receiptJSON.utf8)
            })
        model.input = submittedText
        let submission = try #require(model.send())
        await submission.value
        if receipt == .recallWithoutSwitch || receipt == .editThenRecall {
            #expect(model.input == "Previous input")
            #expect(model.recallNextInput())
        } else if receipt == .returnedBeforeReceipt {
            #expect(model.sessionKey == row.key)
            #expect(model.input.isEmpty)
        } else {
            #expect(model.sessionKey == otherKey)
            #expect(model.input == submittedText)
            #expect(model.sessionParticipation.suggestions.pending.isEmpty)
            model.switchSession(to: row.key)
        }
        await model.composerDraftSync.load?.value
        let expected = [.refused, .retyped, .editThenRecall].contains(receipt) ? submittedText : ""
        await model.persistComposerDraft()
        #expect(model.input == expected)
        if let store { #expect(await store.loadComposerDraft(key: row.key)?.text == expected) }
    }

    @Test(arguments: [false, true])
    func `sending recalled text leaves the underlying draft intact`(switchAway: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try OpenClawClientDatabases(directoryURL: directory).store(gatewayID: "suggestion-fixture")
        let row = try self.invitedRow()
        let model = await self.guestChat(row, store: store)
        defer { model.detachTransport() }
        let submitted = "Add a museum stop."
        let underlying = switchAway ? submitted : "Unfinished note."
        model.input = underlying
        model.recordSuccessfulInput(submitted, sessionKey: model.visibleComposerKey)
        #expect(model.recallPreviousInput(caretOnFirstLine: true))
        #expect(model.input == submitted)
        model.sessionParticipation.suggestions.addLease = .init(
            routeID: UUID(),
            methods: ["session.suggestions.add"],
            userID: "riley",
            isCurrent: { true },
            send: { request in
                #expect(request.params["text"]?.stringValue == submitted)
                if switchAway { await model.switchSession(to: "agent:main:notes") }
                return Data(Self.receiptJSON.utf8)
            })
        let submission = try #require(model.send())
        await submission.value
        if switchAway {
            model.switchSession(to: row.key)
            await model.composerDraftSync.load?.value
        }
        #expect(model.input == underlying)
        await model.composerDraftWrites?.value
        #expect(await store.loadComposerDraft(key: row.key)?.text == underlying)
    }

    @Test func `refused suggestion preserves the draft`() async throws {
        let row = try self.invitedRow()
        let model = await self.guestChat(row)
        defer { model.detachTransport() }
        model.sessionParticipation.suggestions.addLease = .init(
            routeID: UUID(),
            methods: ["session.suggestions.add", "session.suggestions.list"],
            userID: "riley",
            isCurrent: { true },
            send: { _ in throw CancellationError() })
        model.input = "Keep this draft."
        let submitted = try #require(model.send())
        await submitted.value
        #expect(model.errorText != nil)
        #expect(model.input == "Keep this draft.")
        #expect(model.sessionParticipation.suggestions.pending.isEmpty)
        #expect(model.messages.isEmpty)
    }
}
