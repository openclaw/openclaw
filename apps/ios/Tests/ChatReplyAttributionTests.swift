import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

@Suite("Chat reply attribution")
struct ChatReplyAttributionTests {
    private func message(_ json: String) throws -> OpenClawChatMessage {
        try JSONDecoder().decode(OpenClawChatMessage.self, from: Data(json.utf8))
    }

    private func person(_ id: String, _ name: String, _ text: String, messageID: String? = nil, extra: String = "")
        throws -> OpenClawChatMessage
    {
        let idField = messageID.map { #","id":"\#($0)""# } ?? ""
        return try self.message("""
        {"role":"user","content":"\(text)","__openclaw":{"senderIdentity":{"type":"profile","id":"\(id)"},\
        "senderName":"\(name)"\(idField)\(extra)}}
        """)
    }

    private func agent(_ text: String, extra: String = "") throws -> OpenClawChatMessage {
        try self.message(#"{"role":"assistant","content":"\#(text)"\#(extra)}"#)
    }

    private func lines(_ messages: [OpenClawChatMessage]) -> [UUID: ChatReplyLine] {
        ChatReplyAttribution.lines(in: messages.map(ChatTranscriptRow.message))
    }

    @Test
    func `in a shared chat the agent's answer names whose message started its turn`() throws {
        let victor = try self.person(
            "victor", "Victor", "Ship it", extra: #","senderProfileAvatarUrl":"/api/users/victor/avatar?v=3""#)
        let reply = try self.agent("On it.")
        let obviyus = try self.person("obviyus", "obviyus", "Why does the build fail?")
        let answer = try self.agent("The cache key changed.")
        let more = try self.agent("Clearing it fixes the run.")
        let lines = self.lines([victor, reply, obviyus, answer, more])
        #expect(lines[reply.presentationID] == ChatReplyLine(
            name: "Victor", targetID: victor.presentationID, preview: "Ship it",
            avatar: .profile(id: "victor", revision: "3")))
        #expect(lines[answer.presentationID] == ChatReplyLine(
            name: "obviyus", targetID: obviyus.presentationID, preview: "Why does the build fail?"))
        // One line per turn, over its first answer.
        #expect(lines[more.presentationID] == nil)
    }

    @Test
    func `a chat with one person shows no lines`() throws {
        let first = try self.person("victor", "Victor", "Ship it")
        let reply = try self.agent("On it.")
        let second = try self.person("victor", "Victor", "Thanks")
        let answer = try self.agent("Anytime.")
        #expect(self.lines([first, reply, second, answer]).isEmpty)
    }

    @Test
    func `the same person on two devices is still one person`() throws {
        let phone = try self.person("victor", "Victor", "Ship it", extra: #","senderId":"device-phone""#)
        let mac = try self.person("victor", "Victor H.", "From the Mac", extra: #","senderId":"device-mac""#)
        let answer = try self.agent("On it.")
        #expect(self.lines([phone, mac, answer]).isEmpty)
    }

    @Test
    func `an agent identity is not a person`() throws {
        let victor = try self.person("victor", "Victor", "Ship it")
        let forwarded = try self.message("""
        {"role":"user","content":"Nightly digest","__openclaw":{"senderIdentity":{"type":"agent","id":"cron"},\
        "senderName":"Cron"}}
        """)
        let answer = try self.agent("Noted.")
        #expect(self.lines([victor, forwarded, answer]).isEmpty)
    }

    @Test
    func `an explicit reply names its original and links to it while it is loaded`() throws {
        let original = try self.person(
            "obviyus", "obviyus", "Check the cache key", messageID: "m-1",
            extra: #","senderProfileAvatarUrl":"/api/users/obviyus/avatar?v=abc123-png""#)
        let answer = try self.person(
            "victor", "Victor", "Done",
            extra: #","replyToId":"m-1","replyToPreview":{"text":"Check the cache key","senderLabel":"Victor"}"#)
        let lines = self.lines([original, answer])
        #expect(lines[answer.presentationID] == ChatReplyLine(
            name: "obviyus", targetID: original.presentationID, preview: "Check the cache key",
            avatar: .profile(id: "obviyus", revision: "abc123-png")))
    }

    @Test
    func `a participant replying to someone else starts the next agent turn`() throws {
        let original = try self.person("first", "Alex", "The trail is closed", messageID: "trail")
        let question = try self.person("second", "Blair", "Which route is open?", extra: #","replyToId":"trail""#)
        let answer = try self.agent("Take the river path.")
        let lines = self.lines([original, question, answer])
        #expect(lines[question.presentationID] == ChatReplyLine(
            name: "Alex", targetID: original.presentationID, preview: "The trail is closed"))
        #expect(lines[answer.presentationID] == ChatReplyLine(
            name: "Blair", targetID: question.presentationID, preview: "Which route is open?"))
    }

    @Test
    func `an explicit reply to an unloaded original keeps the recorded name without a link`() throws {
        let reply = try self.person(
            "victor", "Victor", "Done",
            extra: #","replyToId":"gone","replyToPreview":{"text":"Earlier","senderLabel":"josh"}"#)
        #expect(self.lines([reply])[reply.presentationID] == ChatReplyLine(name: "josh", targetID: nil))
        let agent = try self.agent("Earlier", extra: #","__openclaw":{"id":"gone"}"#)
        #expect(self.lines([agent, reply])[reply.presentationID]?.avatar == .assistant)
        let forwarded = try self.message(#"""
        {"role":"assistant","content":"Daily report","__openclaw":{"id":"gone"},
        "provenance":{"kind":"internal_system","sourceTool":"cron","sourceSessionKey":"agent:other:cron:1"}}
        """#)
        #expect(self.lines([forwarded, reply])[reply.presentationID]?.avatar == nil)
    }

    @Test
    func `an explicit reply in a one person chat gains a link when the original loads`() throws {
        let original = try self.person("victor", "Current name", "Earlier", messageID: "original")
        let reply = try self.person(
            "victor", "Current name", "Done",
            extra: #","replyToId":"original","replyToPreview":{"text":"Earlier","senderLabel":"Recorded name"}"#)

        #expect(self.lines([reply])[reply.presentationID] == ChatReplyLine(name: "Recorded name", targetID: nil))
        #expect(self.lines([original, reply])[reply.presentationID] == ChatReplyLine(
            name: "Current name", targetID: original.presentationID, preview: "Earlier"))
    }

    @Test
    func `an explicit reply uses the first original for duplicate ids`() throws {
        let original = try self.person("victor", "First name", "Earlier", messageID: "duplicate")
        let duplicate = try self.person("victor", "Second name", "Later", messageID: "duplicate")
        let reply = try self.person("victor", "Second name", "Done", extra: #","replyToId":"duplicate""#)

        #expect(self.lines([original, duplicate, reply])[reply.presentationID] == ChatReplyLine(
            name: "First name", targetID: original.presentationID, preview: "Earlier"))
    }

    @Test
    func `an unavailable or hidden original is never quoted`() throws {
        let reply = try self.person(
            "victor", "Victor", "Done", extra: #","replyToId":"m-1","replyToPreview":{"text":"Stored"}"#)
        let unavailable = ChatReplyLine(name: nil, targetID: nil)
        #expect(self.lines([reply])[reply.presentationID] == unavailable)
        let hidden = try self.agent("<think>Private</think>", extra: #","__openclaw":{"id":"m-1"}"#)
        #expect(self.lines([hidden, reply])[reply.presentationID] == unavailable)
        let shown = try self.agent(#"<think>Private</think>One\n two"#, extra: #","__openclaw":{"id":"m-1"}"#)
        #expect(self.lines([shown, reply])[reply.presentationID]?.preview == "One two")
    }

    @Test
    func `the reply target survives the transcript cache`() throws {
        let reply = try self.person(
            "victor",
            "Victor",
            "Done",
            extra: #"""
            ,"id":"m-2","replyToId":"m-1","replyToPreview":{"text":"Earlier","senderLabel":"iPhone"},
            "replyToMessage":{"ok":true,"message":{"role":"user","content":"Earlier","__openclaw":{
            "id":"m-1","senderIdentity":{"type":"profile","id":"ada"},"senderName":"Ada",
            "senderProfileAvatarUrl":"/api/users/ada/avatar?v=2"}}}
            """#)
        let restored = try JSONDecoder().decode(
            OpenClawChatMessage.self,
            from: JSONEncoder().encode(#require(OpenClawChatSQLiteTranscriptCache.cacheableMessages([reply]).first)))
        #expect(restored.sourceMetadata?.replyToId == "m-1")
        #expect(restored.sourceMetadata?.replyToPreview?.senderLabel == "iPhone")
        #expect(self.lines([restored])[restored.presentationID] == ChatReplyLine(
            name: "Ada", targetID: nil, avatar: .profile(id: "ada", revision: "2")))
    }
}
