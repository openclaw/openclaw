import Foundation
import Testing
import UIKit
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

    @Test func `two picks of the same name take two places`() {
        let picks = [
            ChatMentionPick(profileID: "a", name: "Sam", start: 0),
            ChatMentionPick(profileID: "b", name: "Sam", start: 9),
        ]
        #expect(ChatMentionPick.mentions(in: "@Sam and @Sam", picks: picks).map(\.start) == [0, 9])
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
}
