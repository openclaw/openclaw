import Testing
@testable import OpenClawChatUI

struct ChatReplyMenuPreviewTests {
    @Test func `prose skips fenced blocks and heading marks`() {
        let reply = "## Plan\nA small release workflow:\n\n" +
            "```mermaid\nflowchart TD\n  Draft --> Review\n```\nThen ship."
        #expect(ChatReplyMenuPreview.excerpt(reply) == "Plan\nA small release workflow:\n\nThen ship.")
    }

    @Test(arguments: [1, 1000])
    func `a reply that is only code keeps its opening`(lineCount: Int) {
        let reply = "```swift\n" + String(repeating: "let copied = true\n", count: lineCount) + "```"
        #expect(ChatReplyMenuPreview.excerpt(reply) == ChatReplyQuote.targetText(reply))
    }

    @Test func `long prose stops before a surrogate pair at the limit`() {
        let opening = String(repeating: "x", count: 499)
        let reply = "## " + opening + "🌍" + String(repeating: " continued", count: 1000)
        #expect(ChatReplyMenuPreview.excerpt(reply) == opening)
    }

    @Test(arguments: [false, true])
    func `spaces at the limit depend on later prose`(hasLaterProse: Bool) {
        let opening = String(repeating: "x", count: 499)
        let reply = opening + String(repeating: " ", count: 5000) + (hasLaterProse ? "z" : "")
        #expect(ChatReplyMenuPreview.excerpt(reply) == opening + (hasLaterProse ? " " : ""))
    }

    @Test func `long fences do not hide following prose`() {
        let reply = "  ~~~swift\n" + String(repeating: "let x = 1\n", count: 1000) +
            "~~~\n  ## The plan\nKeep it small."
        #expect(ChatReplyMenuPreview.excerpt(reply) == "The plan\nKeep it small.")
    }

    @Test(arguments: ["\r\n# still text ", "\n#\u{301} still text ", "\n \u{301} still text "])
    func `long previews preserve line and grapheme boundaries`(separator: String) {
        let opening = "heading" + separator
        let reply = "# " + opening + String(repeating: "x", count: 3000)
        let expected = opening + String(repeating: "x", count: 500 - opening.utf16.count)
        #expect(ChatReplyMenuPreview.excerpt(reply) == expected)
    }
}
