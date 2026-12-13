import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatMentionPickerTests {
    @Test func `a picked name becomes a mention in the text that is sent`() {
        let picks = [ChatMentionPick(profileID: "j", name: "josh")]
        #expect(ChatMentionPick.mentions(in: "@josh can you take it?", picks: picks) == [
            OpenClawChatHumanMention(profileId: "j", start: 0, end: 5),
        ])
    }

    @Test func `a reply quote before the text moves the span with it`() {
        let picks = [ChatMentionPick(profileID: "j", name: "josh")]
        let sent = "> earlier\n\n@josh ok"
        #expect(ChatMentionPick.mentions(in: sent, picks: picks).first?.start == 11)
    }

    @Test func `a pick whose name was edited away names nobody`() {
        let picks = [ChatMentionPick(profileID: "j", name: "josh")]
        #expect(ChatMentionPick.mentions(in: "@jo can you take it?", picks: picks).isEmpty)
        #expect(ChatMentionPick.mentions(in: "email josh@josh.dev", picks: picks).isEmpty)
    }

    @Test func `two picks of the same name take two places`() {
        let picks = [ChatMentionPick(profileID: "a", name: "Sam"), ChatMentionPick(profileID: "b", name: "Sam")]
        #expect(ChatMentionPick.mentions(in: "@Sam and @Sam", picks: picks).map(\.start) == [0, 9])
    }
}
