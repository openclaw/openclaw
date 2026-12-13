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
        let victor = try self.person("victor", "Victor", "Ship it")
        let reply = try self.agent("On it.")
        let obviyus = try self.person("obviyus", "obviyus", "Why does the build fail?")
        let answer = try self.agent("The cache key changed.")
        let more = try self.agent("Clearing it fixes the run.")
        let lines = self.lines([victor, reply, obviyus, answer, more])
        #expect(lines[reply.presentationID] == ChatReplyLine(
            name: "Victor", targetID: victor.presentationID, preview: "Ship it"))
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
        let original = try self.person("obviyus", "obviyus", "Check the cache key", messageID: "m-1")
        let answer = try self.person(
            "victor",
            "Victor",
            "Done",
            extra: #","replyToId":"m-1","replyToPreview":{"text":"Check the cache key","senderLabel":"obviyus"}"#)
        let agent = try self.agent("All set.")
        let lines = self.lines([original, answer, agent])
        #expect(lines[agent.presentationID] == ChatReplyLine(
            name: "Victor", targetID: answer.presentationID, preview: "Done"))
        #expect(lines[answer.presentationID] == ChatReplyLine(
            name: "obviyus", targetID: original.presentationID, preview: "Check the cache key"))
    }

    @Test
    func `an explicit reply to an unloaded original keeps the recorded name without a link`() throws {
        let reply = try self.person(
            "victor",
            "Victor",
            "Done",
            extra: #","replyToId":"gone","replyToPreview":{"text":"Earlier","senderLabel":"josh"}"#)
        #expect(self.lines([reply])[reply.presentationID] == ChatReplyLine(name: "josh", targetID: nil))
    }

    @Test
    func `an explicit reply in a one person chat gains a link when the original loads`() throws {
        let original = try self.person("victor", "Current name", "Earlier", messageID: "original")
        let reply = try self.person(
            "victor",
            "Current name",
            "Done",
            extra: #","replyToId":"original","replyToPreview":{"text":"Earlier","senderLabel":"Recorded name"}"#)

        #expect(self.lines([reply])[reply.presentationID] == ChatReplyLine(name: "Recorded name", targetID: nil))
        #expect(self.lines([original, reply])[reply.presentationID] == ChatReplyLine(
            name: "Recorded name", targetID: original.presentationID, preview: "Earlier"))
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
    func `unavailable and hidden originals never quote stored text`() throws {
        let reply = try self.person(
            "victor",
            "Victor",
            "Done",
            extra: #","replyToId":"target","replyToPreview":{"text":"Not visible"}"#)
        let hidden = try self.agent("<think>Private</think>", extra: #","__openclaw":{"id":"target"}"#)
        let unavailable = ChatReplyLine(name: nil, targetID: nil)
        #expect(self.lines([reply])[reply.presentationID] == unavailable)
        #expect(self.lines([hidden, reply])[reply.presentationID] == unavailable)

        let agent = try self.agent(
            #"<think>Private</think><final>One\n two</final>"#, extra: #","__openclaw":{"id":"target"}"#)
        let line = try #require(self.lines([agent, reply])[reply.presentationID])
        #expect(line.preview == "One two")
        #expect(line.targetID == agent.presentationID)
    }

    @Test
    func `the reply target survives the transcript cache`() throws {
        let reply = try self.person(
            "victor",
            "Victor",
            "Done",
            extra: #","id":"m-2","replyToId":"m-1","replyToPreview":{"text":"Earlier","senderLabel":"josh"}"#)
        let restored = try JSONDecoder().decode(
            OpenClawChatMessage.self,
            from: JSONEncoder().encode(#require(OpenClawChatSQLiteTranscriptCache.cacheableMessages([reply]).first)))
        #expect(restored.sourceMetadata?.replyToId == "m-1")
        #expect(restored.sourceMetadata?.replyToPreview?.senderLabel == "josh")
    }
}
