import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatHumanMentionsTests {
    @Test func `a recorded mention becomes a person link and the rest stays text`() throws {
        let text = ChatHumanMentions.markdown(
            "@josh can you take the iOS part?",
            mentions: [OpenClawChatHumanMention(profileId: "mock-user-josh", start: 0, end: 5)])
        #expect(text == "[@josh](openclaw-mention:mock-user-josh) can you take the iOS part?")
        #expect(try ChatHumanMentions
            .profileID(#require(URL(string: "openclaw-mention:mock-user-josh"))) == "mock-user-josh")
    }

    @Test func `typed at-names without a recorded span stay text`() {
        #expect(ChatHumanMentions.markdown("@here standup moved to 10", mentions: nil) == "@here standup moved to 10")
    }

    @Test func `a span that doesn't cover a visible at-name is ignored`() {
        let mentions = [
            OpenClawChatHumanMention(profileId: "a", start: 1, end: 5),
            OpenClawChatHumanMention(profileId: "b", start: 0, end: 99),
        ]
        #expect(ChatHumanMentions.markdown("@josh hi", mentions: mentions) == "@josh hi")
    }

    @Test func `offsets count UTF-16 units, so an emoji before the mention keeps it in place`() {
        let text = ChatHumanMentions.markdown(
            "🎉 @josh",
            mentions: [OpenClawChatHumanMention(profileId: "j", start: 3, end: 8)])
        #expect(text == "🎉 [@josh](openclaw-mention:j)")
    }

    @Test func `the mention survives the transcript cache`() throws {
        let json = #"{"role":"user","content":"@josh hi","__openclaw":{"id":"m","humanMentions":"#
            + #"[{"profileId":"j","start":0,"end":5}]}}"#
        let message = try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
        let round = try JSONDecoder().decode(OpenClawChatMessage.self, from: JSONEncoder().encode(message))
        #expect(round.sourceMetadata?.humanMentions?.first?.profileId == "j")
    }

    @Test func `the initials disc centers on the capitals beside it`() {
        for cap: CGFloat in [11.5, 14, 22] {
            let side = (cap * 1.45).rounded()
            let offset = ChatInlineGlyph.initialsBaselineOffset(side: side, cap: cap)
            // The disc's bottom sits on the baseline plus the offset; its center lands at half the cap height.
            #expect(abs(offset + side / 2 - cap / 2) < 0.001)
            #expect(offset < 0)
        }
    }
}
