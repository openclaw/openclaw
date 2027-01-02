import Foundation
import OpenClawKit
import Testing
import UIKit
@testable import OpenClaw
@testable import OpenClawChatUI

struct ChatMentionPickerTests {
    @Test func `a picked name becomes a mention in the text that is sent`() {
        let picks = [ChatMentionPick(profileID: "j", name: "josh", start: 0)]
        #expect(ChatMentionPick.mentions(in: "@josh can you take it?", picks: picks) == [
            OpenClawChatHumanMention(profileId: "j", start: 0, end: 5),
        ])
    }

    @Test func `a reply quote before the text moves the span with it`() {
        let picks = [ChatMentionPick(profileID: "j", name: "josh", start: 0)]
        let sent = "> earlier\n\n@josh ok"
        #expect(ChatMentionPick.mentions(in: sent, picks: picks, offset: 11).first?.start == 11)
    }

    @Test func `a pick whose name was edited away names nobody`() {
        let picks = [ChatMentionPick(profileID: "j", name: "josh", start: 0)]
        #expect(ChatMentionPick.mentions(in: "@jo can you take it?", picks: picks).isEmpty)
        #expect(ChatMentionPick.mentions(in: "email josh@josh.dev", picks: picks).isEmpty)
    }

    @Test func `only a matching profile suffix is omitted from initials`() {
        let label = "Sam (abcd1234)"
        #expect(ChatHumanMentions.avatarName(label, profileID: "abcd1234-1234") == "Sam")
        #expect(ChatHumanMentions.avatarName(label, profileID: "other") == label)
    }

    @Test func `two picks of the same name take two places`() {
        let picks = [
            ChatMentionPick(profileID: "a", name: "Sam", start: 0),
            ChatMentionPick(profileID: "b", name: "Sam", start: 9),
        ]
        #expect(ChatMentionPick.mentions(in: "@Sam and @Sam", picks: picks) == [
            OpenClawChatHumanMention(profileId: "a", start: 0, end: 4),
            OpenClawChatHumanMention(profileId: "b", start: 9, end: 13),
        ])
    }

    @Test func `picked position wins over typed and quoted names`() {
        let draft = "  🌱 @Sam and @Sam "
        let sent = "> @Sam\n\n🌱 @Sam and @Sam"
        let pick = ChatMentionPick(profileID: "b", name: "Sam", start: 14)
        #expect(ChatMentionPick.mentions(in: draft, picks: [pick]).first?.start == 14)
        #expect(ChatMentionPick.mentions(in: sent, picks: [pick], offset: 6) == [
            OpenClawChatHumanMention(profileId: "b", start: 20, end: 24),
        ])
    }

    @Test @MainActor func `native edits keep the second identity and plain text`() {
        let field = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let first = ChatMentionPick(profileID: "one", name: "Sam", start: 3)
        let second = ChatMentionPick(profileID: "two", name: "Sam", start: 8)
        let draft = "🌱 @Sam @Sam @here"
        field.applyDraftText(draft, picks: [first, second])
        field.selectedRange = NSRange(location: 0, length: field.textStorage.length)
        #expect(field.selectedMentionText == draft)
        field.selectedRange = NSRange(location: 4, length: 0)
        field.deleteBackward()
        let edited = field.textStorage.mentionDraft()
        #expect(edited.text == "🌱  @Sam @here")
        #expect(edited.picks == [second.shifted(by: -4)])
        #expect(field.selectedRange == NSRange(location: 3, length: 0))
        field.insertText("@Sam")
        let retyped = field.textStorage.mentionDraft()
        #expect(retyped.text == draft)
        #expect(retyped.picks == [second])
    }

    @Test(arguments: ["@Sam", "@Sam hi"], [true, false])
    @MainActor func `typing after a leading chip is cleared keeps the draft style`(draft: String, sent: Bool) {
        let field = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        field.applyDraftText(draft, picks: [ChatMentionPick(profileID: "one", name: "Sam", start: 0)])
        if sent {
            field.applyDraftText("")
        } else {
            field.selectedRange = NSRange(location: 0, length: field.textStorage.length)
            field.deleteBackward()
        }
        #expect(field.textStorage.length == 0)
        field.insertText("hello")
        let style = field.textStorage.attributes(at: 0, effectiveRange: nil)
        #expect(style[.font] as? UIFont == OpenClawChatTypography.bodyUIFont)
        #expect(style[.foregroundColor] as? UIColor == .label)
    }

    @Test @MainActor func `joining a person to a word removes only that chip`() {
        let field = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let first = ChatMentionPick(profileID: "one", name: "Sam", start: 4)
        let second = ChatMentionPick(profileID: "two", name: "Sam", start: 9)
        field.applyDraftText("ask @Sam @Sam", picks: [first, second])
        field.selectedRange = NSRange(location: 4, length: 0)
        field.deleteBackward()
        let draft = field.validatedMentionDraft()
        #expect(draft.text == "ask@Sam @Sam")
        #expect(draft.picks == [second.shifted(by: -1)])
        #expect(field.textStorage.string == "ask@Sam \u{FFFC}")
        #expect(field.selectedRange == NSRange(location: 3, length: 0))
    }

    @Test @MainActor func `typing onto the end of a name removes only that chip`() {
        let field = ChatComposerTextViewIOSFactory.makeConfiguredTextView()
        let first = ChatMentionPick(profileID: "one", name: "Sam", start: 4)
        let second = ChatMentionPick(profileID: "two", name: "Sam", start: 9)
        field.applyDraftText("ask @Sam @Sam", picks: [first, second])
        field.selectedRange = NSRange(location: 5, length: 0)
        field.insertText("son")
        let draft = field.validatedMentionDraft()
        #expect(draft.text == "ask @Samson @Sam")
        #expect(draft.picks == [second.shifted(by: 3)])
        #expect(field.textStorage.string == "ask @Samson \u{FFFC}")
        #expect(field.selectedRange == NSRange(location: 11, length: 0))
    }

    @Test @MainActor func `plain history has no recipients and cancelling restores the pick`() {
        let model = OpenClawChatViewModel(
            sessionKey: "agent:main:notes", transport: LocalFixtureChatTransport(fixture: .appScreenshots))
        defer { model.detachTransport() }
        model.recordSuccessfulInput("@Sam please review", sessionKey: model.visibleComposerKey)
        self.pickSam(in: model)
        #expect(model.recallPreviousInput(caretOnFirstLine: true))
        #expect(model.input == "@Sam please review")
        #expect(model.composerMentionPicks.isEmpty)
        #expect(model.cancelInputRecall())
        #expect(model.composerMentionPicks == [ChatMentionPick(profileID: "two", name: "Sam", start: 0)])
    }

    @Test @MainActor func `a saved draft arriving after a pick moves its recipient`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = try OpenClawClientDatabases(directoryURL: directory).store(gatewayID: "mention-fixture")
        let key = "agent:main:notes"
        try #require(await store.saveComposerDraftText(key: key, text: "🌱 @Sam", revision: 1))
        let model = OpenClawChatViewModel(
            sessionKey: key, transport: LocalFixtureChatTransport(fixture: .appScreenshots), outbox: store)
        defer { model.detachTransport() }
        model.syncComposerDraftKey()
        self.pickSam(in: model)
        await model.composerDraftSync.load?.value
        #expect(model.input == "🌱 @Sam\n\n@Sam ")
        #expect(model.composerMentionPicks == [ChatMentionPick(profileID: "two", name: "Sam", start: 9)])
    }

    @Test @MainActor func `a rejected send keeps both picks when the same name was picked again`() async throws {
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: RejectingTransport())
        defer { model.detachTransport() }
        self.pickSam(in: model)
        let send = try #require(model.send())
        #expect(model.input.isEmpty)
        model.input = "@Sa"
        model.pickMention(.init(profileId: "other", displayName: "Sam"))
        await send.value
        #expect(model.input == "@Sam \n\n@Sam ")
        #expect(model.composerMentionPicks == [
            ChatMentionPick(profileID: "two", name: "Sam", start: 0),
            ChatMentionPick(profileID: "other", name: "Sam", start: 7),
        ])
    }

    private struct RejectingTransport: OpenClawChatTransport {
        func requestHistory(sessionKey _: String) async throws -> OpenClawChatHistoryPayload {
            throw OpenClawChatTransportSendError.notDispatched
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey _: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            throw OpenClawChatTransportSendError.notDispatched
        }

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            true
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }

    @MainActor private func pickSam(in model: OpenClawChatViewModel) {
        model.sessionPresence.routeID = UUID()
        model.sessionPresence.hasMultiplePeople = true
        model.input = "@Sa"
        model.pickMention(.init(profileId: "two", displayName: "Sam"))
    }
}
