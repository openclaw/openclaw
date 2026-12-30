import Foundation
import GRDB
import Testing
@testable import OpenClawChatUI

/// Plays one script per reply: words, then an ending. A gate holds the reply open mid-sentence.
private final class ScriptedOnDeviceModel: OpenClawOnDeviceModel, @unchecked Sendable {
    enum Step: Sendable {
        case say(String)
        case wait(OutboxTestGate)
        case fail(OpenClawOnDeviceModelError)
    }

    private let lock = NSLock()
    private var scripts: [[Step]]
    private var received: [OpenClawOnDevicePrompt] = []
    let contextTokens: Int

    let needsAgent: Bool

    init(_ scripts: [Step]..., contextTokens: Int = 4096, needsAgent: Bool = false) {
        self.scripts = scripts
        self.contextTokens = contextTokens
        self.needsAgent = needsAgent
    }

    func canAnswer(_: OpenClawOnDevicePrompt) async throws -> Bool {
        !self.needsAgent
    }

    var prompts: [OpenClawOnDevicePrompt] {
        self.lock.withLock { self.received }
    }

    @MainActor var isReady: Bool {
        true
    }

    func supports(_ language: Locale.Language) -> Bool {
        ["en", "pt"].contains(language.languageCode?.identifier)
    }

    func reply(to prompt: OpenClawOnDevicePrompt) -> AsyncThrowingStream<String, any Error> {
        let script = self.lock.withLock {
            self.received.append(prompt)
            return self.scripts.isEmpty ? [] : self.scripts.removeFirst()
        }
        return AsyncThrowingStream { continuation in
            let task = Task {
                for step in script {
                    switch step {
                    case let .say(text): continuation.yield(text)
                    case let .wait(gate): await gate.wait()
                    case let .fail(error): return continuation.finish(throwing: error)
                    }
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

@MainActor
private struct Chat {
    let store: OpenClawChatSQLiteTranscriptCache
    let databases: OpenClawClientDatabases
    let transport = OutboxTestTransport(healthy: false)
    let answers: OpenClawOnDeviceAnswers
    let model: OpenClawChatViewModel

    init(
        _ scripted: ScriptedOnDeviceModel,
        timeLimit: Duration = .seconds(90),
        sessionKey: String = "main",
        isRecorded: Bool = true) async throws
    {
        (self.store, self.databases, _) = try makeOutboxStore()
        self.answers = OpenClawOnDeviceAnswers(model: scripted, deviceName: "iPhone", timeLimit: timeLimit)
        self.answers.isEnabled = true
        self.model = await makeOutboxViewModel(
            transport: self.transport, outbox: self.store, sessionKey: sessionKey)
        self.model.attachOnDeviceAnswers(self.answers)
        self.model.load()
        await self.model.bootstrapTask?.value
        let model = self.model
        try await waitForOutboxState { model.hasRestoredOutboxMessages }
        if isRecorded { model.messages = [Self.recorded] }
    }

    /// Something the Gateway recorded, without text, so tests read only what they add.
    static let recorded = OpenClawChatMessage(role: "assistant", content: [], timestamp: 1, transcriptMessageID: "m0")

    func queue(_ text: String) async throws -> UUID {
        self.model.input = text
        self.model.send()
        let model = self.model
        try await waitForOutboxState { !model.isSubmittingDraft }
        return try #require(self.model.messages.last { $0.content.first?.text == text }?.id)
    }

    func settled() async throws {
        let answers = self.answers
        try await waitForOutboxState { answers.answering == nil }
    }

    var rowIDs: [UUID] {
        ChatTranscriptPresentation.Inputs(
            self.model.addingOnDeviceTurns(to: self.model.messages),
            model: self.model,
            displayOptions: [],
            searchActive: false,
            collapsesWork: true,
            streamingTextRunID: nil).project().rows.map(\.id)
    }

    var shown: [String] {
        self.model.addingOnDeviceTurns(to: self.model.messages).compactMap { $0.content.first?.text }
    }

    func reconnect() async throws {
        await self.transport.goOnline()
        let model = self.model
        try await waitForOutboxState { model.healthOK }
    }

    var sent: [String] {
        get async { await self.transport.state.sentMessages }
    }
}

@Suite(.timeLimit(.minutes(1)))
@MainActor
struct ChatOnDeviceAnswersTests {
    @Test func `a finished answer replaces the queued message and is never sent`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Canberra"), .say("Canberra is the capital.")]))
        let question = try await chat.queue("What is the capital of Australia?")
        #expect(chat.model.canAnswerOnDevice(question))

        chat.model.answerOnDevice(question)
        try await chat.settled()

        #expect(chat.shown == ["What is the capital of Australia?", "Canberra is the capital."])
        #expect(await chat.store.loadCommands().isEmpty)
        // The local turn is only a projection: the transcript that is cached and synced never holds it.
        try await waitForOutboxState { chat.model.messages.count == 1 }

        let next = try await chat.queue("Now ask the agent")
        #expect(chat.model.canAnswerOnDevice(next))
        try await chat.reconnect()
        await chat.transport.state.waitForState { $0.sentMessages.count == 1 }
        #expect(await chat.sent == ["Now ask the agent"])
        #expect(!chat.model.canAnswerOnDevice(next))

        let relaunched = try #require(await chat.databases.store(gatewayID: "gw-test")
            .loadOnDeviceTurns(sessionKey: "agent:main:main"))
        #expect(relaunched.map(\.answer) == ["Canberra is the capital."])
    }

    @Test func `a message only the agent can handle stays queued and is not offered again`() async throws {
        let scripted = ScriptedOnDeviceModel([.say("You have none")], needsAgent: true)
        let chat = try await Chat(scripted)
        let question = try await chat.queue("Do I have meetings tomorrow?")

        chat.model.answerOnDevice(question)
        try await chat.settled()

        #expect(scripted.prompts.isEmpty)
        #expect(chat.shown == ["Do I have meetings tomorrow?"])
        #expect(chat.model.onDeviceRefusalNote(question, agentName: "Molty")?.contains("Molty") == true)
        #expect(!chat.model.canAnswerOnDevice(question))
        #expect(chat.model.errorText == nil)
        try await chat.reconnect()
        await chat.transport.state.waitForState { $0.sentMessages.count == 1 }
        #expect(await chat.sent == ["Do I have meetings tomorrow?"])
        #expect(chat.model.onDeviceRefusalNote(question) == nil)
    }

    @Test(arguments: [OpenClawOnDeviceModelError.declined, .tooLong, .unavailable])
    func `a failed answer leaves the message queued and says why`(_ error: OpenClawOnDeviceModelError) async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Well"), .fail(error)]))
        let question = try await chat.queue("Something it cannot answer")

        chat.model.answerOnDevice(question)
        try await chat.settled()

        #expect((chat.model.errorText ?? chat.model.onDeviceRefusalNote(question))?.contains("iPhone") == true)
        // A passing failure can be tried again; a refusal cannot.
        #expect(chat.model.canAnswerOnDevice(question) == !error.isFinal)
        #expect(chat.shown == ["Something it cannot answer"])
        try await chat.reconnect()
        await chat.transport.state.waitForState { $0.sentMessages.count == 1 }
        #expect(await chat.sent == ["Something it cannot answer"])
    }

    @Test func `stop leaves the message queued without an error`() async throws {
        let gate = OutboxTestGate()
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Once upon"), .wait(gate), .say("Once upon a time")]))
        let question = try await chat.queue("Tell me a story")
        chat.model.answerOnDevice(question)
        await gate.waitUntilStarted()
        #expect(!chat.model.messageQueue.holds(question))

        chat.answers.stop()
        await gate.release()
        try await chat.settled()

        #expect(chat.model.errorText == nil)
        #expect(await chat.store.loadCommands().map(\.status) == [.queued])
        #expect(try #require(await chat.store.loadOnDeviceTurns(sessionKey: "agent:main:main")).isEmpty)
        #expect(chat.model.canAnswerOnDevice(question))
        #expect(chat.model.messageQueue.holds(question))
    }

    @Test func `a connection that returns mid-answer sends the later message only after it`() async throws {
        let gate = OutboxTestGate()
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Part"), .wait(gate), .say("Part one and two")]))
        let question = try await chat.queue("Answer here")
        chat.model.answerOnDevice(question)
        await gate.waitUntilStarted()
        let rows = chat.rowIDs
        #expect(rows.count == 2)
        let later = try await chat.queue("For the agent")

        try await chat.reconnect()
        await chat.model.outboxFlushTask?.value
        #expect(await chat.sent.isEmpty)
        #expect(chat.answers.liveText == "Part")
        #expect(chat.model.messageQueue.held.map(\.id) == [later])

        await gate.release()
        try await chat.settled()
        await chat.transport.state.waitForState { $0.sentMessages.count == 1 }
        #expect(await chat.sent == ["For the agent"])
        // The finished answer takes no new row, so nothing moves under the reader.
        #expect(chat.rowIDs.starts(with: rows))
    }

    @Test func `deleting the message while it is answered drops the answer`() async throws {
        let gate = OutboxTestGate()
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Half"), .wait(gate), .say("Half and half")]))
        let question = try await chat.queue("Never mind")
        chat.model.answerOnDevice(question)
        await gate.waitUntilStarted()

        chat.model.deleteOutboxMessage(question)
        await gate.release()
        try await chat.settled()
        try await waitForOutboxState { chat.model.messages.count == 1 }

        #expect(chat.shown.isEmpty)
        #expect(await chat.store.loadCommands().isEmpty)
    }

    @Test func `an answer that takes too long gives up`() async throws {
        let gate = OutboxTestGate()
        let chat = try await Chat(
            ScriptedOnDeviceModel([.say("Hm"), .wait(gate)]), timeLimit: .milliseconds(50))
        let question = try await chat.queue("Take your time")
        chat.model.answerOnDevice(question)
        await gate.waitUntilStarted()
        try await waitForOutboxState { chat.model.errorText != nil }
        await gate.release()
        try await chat.settled()
        #expect(await chat.store.loadCommands().map(\.status) == [.queued])
    }

    @Test func `asking the agent instead moves the question back to the queue once`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("It has to wait for the connection.")]))
        let question = try await chat.queue("What is on my calendar?")
        chat.model.answerOnDevice(question)
        try await chat.settled()
        let turn = try #require(chat.model.onDeviceTurns.first)

        chat.model.sendOnDeviceTurnToAgent(turn.id)
        chat.model.sendOnDeviceTurnToAgent(turn.id)
        try await waitForOutboxState { chat.model.messages.count == 2 }
        #expect(await !chat.store.enqueueCommand(
            outboxCommand(text: "Again"), consumingComposerDraft: nil, replacingOnDeviceTurn: turn.id))

        #expect(chat.shown == ["What is on my calendar?"])
        #expect(try #require(await chat.store.loadOnDeviceTurns(sessionKey: "agent:main:main")).isEmpty)
        try await chat.reconnect()
        await chat.transport.state.waitForState { $0.sentMessages.count == 1 }
        #expect(await chat.sent == ["What is on my calendar?"])
    }

    @Test func `nothing is offered while the feature is off, online, or for what the model cannot take`() async throws {
        let scripted = ScriptedOnDeviceModel()
        let chat = try await Chat(scripted)
        let question = try await chat.queue("Plain question")
        let command = try await chat.queue("/status")
        #expect(!chat.model.canAnswerOnDevice(command))
        chat.answers.isEnabled = false
        #expect(!chat.model.canAnswerOnDevice(question))
        chat.model.answerOnDevice(question)
        #expect(chat.answers.answering == nil)
        chat.answers.isEnabled = true
        #expect(chat.model.canAnswerOnDevice(question))
        #expect(scripted.prompts.isEmpty)
    }

    @Test(arguments: ["main", "agent:main:ios-new"])
    func `a chat with nothing recorded keeps its first message for the Gateway`(_ sessionKey: String) async throws {
        let chat = try await Chat(ScriptedOnDeviceModel(), sessionKey: sessionKey, isRecorded: false)
        let question = try await chat.queue("Start of a new chat")
        #expect(!chat.model.canAnswerOnDevice(question))
        chat.model.messages.insert(Chat.recorded, at: 0)
        #expect(chat.model.canAnswerOnDevice(question))
    }

    @Test func `a language the model does not support is refused before it answers`() async throws {
        let scripted = ScriptedOnDeviceModel([.say("Reykjavík")])
        let chat = try await Chat(scripted)
        let question = try await chat.queue("Hvað er höfuðborg Ástralíu og hvernig er veðrið þar á sumrin?")
        chat.model.answerOnDevice(question)
        try await chat.settled()
        #expect(scripted.prompts.isEmpty)
        #expect(chat.model.onDeviceRefusalNote(question) != nil)
        #expect(await chat.store.loadCommands().count == 1)
    }

    @Test func `history that does not fit is retried once with less`() async throws {
        let scripted = ScriptedOnDeviceModel(
            [.say("Paris")],
            [.say("Too"), .fail(.tooLong)],
            [.say("About two million")])
        let chat = try await Chat(scripted)
        let first = try await chat.queue("Capital of France?")
        chat.model.answerOnDevice(first)
        try await chat.settled()
        let second = try await chat.queue("How many people live there?")
        chat.model.answerOnDevice(second)
        try await chat.settled()

        #expect(scripted.prompts.count == 3)
        #expect(scripted.prompts.last?.history.map(\.text) == ["Capital of France?", "Paris"])
        #expect(chat.model.errorText == nil)
        #expect(chat.shown.last == "About two million")
    }

    @Test func `an answer declined because of the chat above it is tried once with the question alone`() async throws {
        let scripted = ScriptedOnDeviceModel([.fail(.declined)], [.say("Once upon a time")])
        let chat = try await Chat(scripted)
        _ = try await chat.queue("Something the model refuses")
        let story = try await chat.queue("Tell me a story")
        chat.model.answerOnDevice(story)
        try await chat.settled()

        #expect(scripted.prompts.map(\.history.count) == [1, 0])
        #expect(scripted.prompts.last?.question == "Tell me a story")
        #expect(chat.model.onDeviceTurns.map(\.readWholeChat) == [false])
    }

    @Test func `the hold keeps back its own chat and no other, and refuses attempted messages`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer { try? FileManager.default.removeItem(at: directory) }
        for scope in ["main", "other"] {
            #expect(await store.updateLastActiveLeafEntryID(
                "leaf", expectedEpoch: 0, for: OpenClawChatOutboxScope(sessionKey: scope, agentID: "main")))
        }
        let now = Date().timeIntervalSince1970
        for (index, row) in [("a", "main"), ("b", "main"), ("c", "other")].enumerated() {
            #expect(await store.enqueueCommand(outboxTestCommand(
                id: row.0, text: row.0, createdAt: now + Double(index), sessionKey: row.1)))
        }
        let photo = OpenClawChatOutboxAttachment(
            type: "file", mimeType: "image/png", fileName: "a.png", data: Data([1]))
        #expect(await store.enqueueCommand(outboxCommand(id: "photo", text: "What is this?", attachments: [photo])))
        #expect(await store.holdForOnDeviceAnswer(id: "photo") == nil)
        #expect(await store.cancelCommand(id: "photo") == .updated)
        #expect(await store.holdForOnDeviceAnswer(id: "a")?.text == "a")
        #expect(await store.holdForOnDeviceAnswer(id: "c") == nil)

        // Another facade over the same database respects the hold.
        let claimed = try #require(await databases.store(gatewayID: "gw-test").claimNextCommand())
        #expect(claimed.id == "c")
        #expect(await store.markCommandQueued(
            id: "c", attemptVersion: claimed.attemptVersion, retryCount: 1, lastError: "rejected") == .updated)
        await store.releaseOnDeviceHold(id: "a")
        #expect(await store.holdForOnDeviceAnswer(id: "c") == nil)
        #expect(await store.claimNextCommand()?.id == "a")
    }

    @Test func `the main chat shows its local answers under either of its names`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let question = try await chat.queue("Same chat?")
        chat.model.answerOnDevice(question)
        try await chat.settled()

        let other = await makeOutboxViewModel(
            transport: chat.transport, outbox: chat.store, sessionKey: "agent:main:main")
        let answers = OpenClawOnDeviceAnswers(model: ScriptedOnDeviceModel(), deviceName: "iPhone")
        other.attachOnDeviceAnswers(answers)
        try await waitForOutboxState { !other.onDeviceTurns.isEmpty }
        #expect(other.onDeviceTurns.map(\.answer) == ["Yes"])
    }

    @Test(arguments: ["delete", "reset", "new"], ["main", nil])
    func `a chat deleted or reset anywhere takes its local answers with it`(
        _ reason: String, _ agentID: String?) async throws
    {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        try await chat.settled()

        func send(_ key: String) throws {
            let agent = agentID.map { #""agentId":"\#($0)","# } ?? ""
            let event = Data(#"{"sessionKey":"\#(key)",\#(agent)"reason":"\#(reason)"}"#.utf8)
            try chat.model.handleTransportEvent(.sessionsChanged(
                JSONDecoder().decode(OpenClawChatSessionsChangedEvent.self, from: event)))
        }
        let other = OpenClawOnDeviceTurn(
            gatewayID: "gw-test", id: "other", sessionKey: "agent:main:other", agentID: "main", question: "?",
            replyToID: nil, answer: "!", askedAt: 1, afterMessageID: "m0", readWholeChat: true)
        #expect(await chat.store.enqueueCommand(outboxTestCommand(
            id: "other", text: "?", createdAt: Date().timeIntervalSince1970, sessionKey: "other")))
        #expect(try await chat.store.finishOnDeviceAnswer(other))
        try send("agent:main:other")
        while try #require(await chat.store.loadOnDeviceTurns(sessionKey: "agent:main:other")).isEmpty == false {
            await Task.yield()
        }
        #expect(try #require(await chat.store.loadOnDeviceTurns(sessionKey: "agent:main:main")).count == 1)
        #expect(chat.model.onDeviceTurns.count == 1)

        try send("agent:main:main")
        try await waitForOutboxState { chat.model.onDeviceTurns.isEmpty }
        #expect(try #require(await chat.store.loadOnDeviceTurns(sessionKey: "agent:main:main")).isEmpty)
    }

    @Test func `resetting another agent's global chat clears its answers and spares this one`() async throws {
        let gate = OutboxTestGate()
        let chat = try await Chat(
            ScriptedOnDeviceModel([.say("Half"), .wait(gate), .say("Done")]), sessionKey: "global")
        let theirs = OpenClawOnDeviceTurn(
            gatewayID: "gw-test", id: "theirs", sessionKey: "global", agentID: "ops", question: "?",
            replyToID: nil, answer: "!", askedAt: 1, afterMessageID: "m0", readWholeChat: true)
        #expect(await chat.store.enqueueCommand(outboxTestCommand(
            id: "theirs", text: "?", createdAt: Date().timeIntervalSince1970, sessionKey: "global")))
        #expect(try await chat.store.finishOnDeviceAnswer(theirs))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        await gate.waitUntilStarted()

        let event = Data(#"{"sessionKey":"global","agentId":"ops","reason":"reset"}"#.utf8)
        try chat.model.handleTransportEvent(.sessionsChanged(
            JSONDecoder().decode(OpenClawChatSessionsChangedEvent.self, from: event)))
        while try #require(await chat.store.loadOnDeviceTurns(sessionKey: "global")).isEmpty == false {
            await Task.yield()
        }
        await gate.release()
        try await chat.settled()
        #expect(chat.model.onDeviceTurns.map(\.answer) == ["Done"])
    }

    @Test func `a reset while the saved answers load keeps them out`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        try await chat.settled()

        let answers = OpenClawOnDeviceAnswers(model: ScriptedOnDeviceModel(), deviceName: "iPhone")
        answers.load(sessionKey: "agent:main:main", store: chat.store)
        answers.removeAll(sessionKey: "agent:main:main", agentID: "main", store: chat.store)
        while try #require(await chat.store.loadOnDeviceTurns(sessionKey: "agent:main:main")).isEmpty == false {
            await Task.yield()
        }
        #expect(!answers.hasTurns)
    }

    @Test func `the first frame after a launch already has the local answers`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        try await chat.settled()
        try await chat.store.storeSessionRoutingIdentity(#require(OpenClawChatSessionRoutingIdentity(
            scope: "per-sender", mainSessionKey: "main", defaultAgentID: "main")))

        let databases = chat.databases
        let snapshot = try #require(await Task.detached {
            await databases.chatLaunchSnapshot(gatewayID: "gw-test") { _ in
                .init(sessionKey: "main", agentID: "main")
            }
        }.value)
        let answers = OpenClawOnDeviceAnswers(model: ScriptedOnDeviceModel(), deviceName: "iPhone")
        try answers.restore(#require(snapshot.onDeviceTurns))
        let launched = await makeOutboxViewModel(transport: chat.transport, outbox: chat.store)
        launched.attachOnDeviceAnswers(answers)
        #expect(launched.onDeviceTurns.map(\.answer) == ["Yes"])
    }

    @Test func `a local answer never shows in another Gateway's chat of the same name`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        try await chat.settled()
        let turn = try #require(chat.model.onDeviceTurns.first)

        let elsewhere = chat.databases.store(gatewayID: "gw-other")
        let other = await makeOutboxViewModel(transport: chat.transport, outbox: elsewhere)
        other.attachOnDeviceAnswers(chat.answers)
        #expect(other.onDeviceTurns.isEmpty)
        chat.answers.putBack(turn)
        #expect(other.onDeviceTurns.isEmpty)
    }

    @Test func `Gateways whose IDs only look the same keep separate local answers`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let ids = ["gw-\u{E9}", "gw-e\u{301}"]
        let turn = OpenClawOnDeviceTurn(
            gatewayID: ids[0], id: "local", sessionKey: "agent:main:main", agentID: "main", question: "Is it local?",
            replyToID: nil, answer: "Yes", askedAt: 1, afterMessageID: "m0", readWholeChat: true)
        chat.answers.restore(.init(gatewayID: ids[0], sessionKey: turn.sessionKey, turns: [turn]))
        chat.answers.forget(gatewayID: ids[1])
        #expect(chat.answers.hasTurns)

        let other = await makeOutboxViewModel(
            transport: chat.transport, outbox: chat.databases.store(gatewayID: ids[1]))
        other.attachOnDeviceAnswers(chat.answers)
        #expect(!chat.answers.hasTurns)
        #expect(other.onDeviceTurns.isEmpty)
    }

    @Test(arguments: ["gw-other", "gw-test"])
    func `a failed answer is reported only in the chat it was asked in`(
        openGatewayID: String) async throws
    {
        let gate = OutboxTestGate()
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Hm"), .wait(gate), .fail(.unavailable)]))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        await gate.waitUntilStarted()

        let open = await makeOutboxViewModel(
            transport: chat.transport, outbox: chat.databases.store(gatewayID: openGatewayID))
        open.attachOnDeviceAnswers(chat.answers)
        await gate.release()
        try await chat.settled()
        #expect((open.errorText != nil) == (openGatewayID == "gw-test"))
    }

    @Test func `a local answer stays with the part of the chat it was asked in`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let above = ["m1", "m2"].enumerated().map { index, id in
            OpenClawChatMessage(
                role: "assistant",
                content: [OpenClawChatMessageContent(type: "text", text: id)],
                timestamp: Double(index),
                transcriptMessageID: id)
        }
        chat.model.messages = above
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        try await chat.settled()

        func shown(_ messages: [OpenClawChatMessage]) -> [String] {
            chat.model.addingOnDeviceTurns(to: messages).compactMap { $0.content.first?.text }
        }
        #expect(shown(above) == ["m1", "m2", "Is it local?", "Yes"])
        #expect(shown([above[0]]) == ["m1"])
        var late = above[1]
        late.timestamp = .greatestFiniteMagnitude
        #expect(shown([above[0], late]) == ["m1", "m2", "Is it local?", "Yes"])
    }

    @Test(arguments: [(1, false), (57, false), (1, true)])
    func `only a chat saved from its first message and in full counts as read whole`(
        firstSeq: Int, isTruncated: Bool) async throws
    {
        let isWhole = firstSeq == 1 && !isTruncated
        let scripted = ScriptedOnDeviceModel([.say("Yes")])
        let chat = try await Chat(scripted)
        chat.model.messages = try JSONDecoder().decode([OpenClawChatMessage].self, from: Data("""
        [{"role": "user", "content": "Hi", "timestamp": 1, "__openclaw": {"id": "a", "seq": \(firstSeq)}},
         {"role": "assistant", "content": "Hello", "timestamp": 2,
          "__openclaw": {"id": "b", "seq": \(firstSeq + 1), "truncated": \(isTruncated)}}]
        """.utf8))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        try await chat.settled()

        #expect(scripted.prompts.map(\.readWholeChat) == [isWhole])
        #expect(chat.model.onDeviceTurns.map(\.readWholeChat) == [isWhole])
    }

    @Test func `an answer that cannot be saved leaves the message queued and says so`() async throws {
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")]))
        let question = try await chat.queue("Is it local?")
        try await chat.databases.stateQueue.write { try $0.execute(sql: "DROP TABLE on_device_turns") }
        chat.model.answerOnDevice(question)
        try await chat.settled()

        #expect(chat.model.errorText?.contains("saved") == true)
        #expect(await chat.store.loadCommands().map(\.status) == [.queued])
        #expect(chat.model.canAnswerOnDevice(question))
    }

    @Test(arguments: [false, true])
    func `forgetting a Gateway erases its local answers from storage and from the open app`(
        whileAnswering: Bool) async throws
    {
        let gate = OutboxTestGate()
        let chat = try await Chat(ScriptedOnDeviceModel([.say("Yes")], [.say("Also"), .wait(gate)]))
        let question = try await chat.queue("Is it local?")
        chat.model.answerOnDevice(question)
        try await chat.settled()
        #expect(chat.shown == ["Is it local?", "Yes"])
        if whileAnswering {
            try await chat.model.answerOnDevice(chat.queue("And this?"))
            await gate.waitUntilStarted()
        }

        try chat.databases.removeGatewayData(gatewayID: "gw-test")
        chat.answers.forget(gatewayID: "gw-test")
        await gate.release()
        try await chat.settled()
        // Paired again, the same chat opens without a restart.
        chat.answers.load(sessionKey: "agent:main:main", store: chat.databases.store(gatewayID: "gw-test"))
        try await Task.sleep(for: .milliseconds(50))

        #expect(!chat.answers.hasTurns)
        let count = try await chat.databases.stateQueue.read { db in
            try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM on_device_turns")
        }
        #expect(count == 0)
    }
}

struct OpenClawOnDevicePromptTests {
    private typealias Message = OpenClawOnDevicePrompt.Message

    private func make(
        _ history: [OpenClawOnDevicePrompt.Message], complete: Bool = true, scale: Double = 1)
        -> OpenClawOnDevicePrompt
    {
        .make(
            question: "And now?",
            history: history,
            historyIsComplete: complete,
            contextTokens: 4096,
            historyScale: scale)
    }

    @Test func `a short chat is read whole and in order`() {
        let history = [Message(role: .person, text: "Hi"), Message(role: .reply, text: "Hello")]
        let prompt = self.make(history)
        #expect(prompt.history == history)
        #expect(prompt.readWholeChat)
        #expect(prompt.lastExchange?.question == "Hi")
        #expect(prompt.lastExchange?.reply == "Hello")
        #expect(prompt.instructions.hasSuffix("User: Hi\nReply: Hello"))
        #expect(!prompt.instructions.contains("end of the chat"))
    }

    @Test func `a long chat keeps the newest messages and tells the model and the reader`() {
        let history = (0..<200).map { index in
            Message(
                role: index.isMultiple(of: 2) ? .person : .reply,
                text: "\(index) " + String(repeating: "word ", count: 40))
        }
        let prompt = self.make(history)
        #expect(prompt.history.last?.text.hasPrefix("199 ") == true)
        #expect(prompt.history.count < 60)
        #expect(!prompt.readWholeChat)
        #expect(prompt.instructions.contains("end of the chat"))
        let used = prompt.history.reduce(0) { $0 + OpenClawOnDevicePrompt.estimatedTokens($1.line) }
        #expect(used <= OpenClawOnDevicePrompt.maximumHistoryTokens)
        #expect(self.make(history, scale: 0.5).history.count < prompt.history.count)
    }

    @Test func `one huge last reply is cut instead of dropped`() {
        let prompt = self.make([Message(role: .reply, text: String(repeating: "word ", count: 20000))])
        #expect(prompt.history.count == 1)
        #expect(prompt.history[0].text.hasSuffix("[…]"))
        #expect(!prompt.readWholeChat)
    }

    @Test func `older messages this device has not loaded count as unread`() {
        #expect(!self.make([Message(role: .reply, text: "Hello")], complete: false).readWholeChat)
    }
}
