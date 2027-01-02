import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

extension ChatViewModelOutboxTests {
    private func command(_ text: String, chat: String, at offset: Double) -> OpenClawChatOutboxCommand {
        outboxTestCommand(
            id: text, text: text, createdAt: Date().timeIntervalSince1970 - 60 + offset, sessionKey: chat)
    }

    @Test @MainActor func `a slow chat and a refused chat never hold the others`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        for (index, item) in [
            ("slow 1", "slow"), ("refused 1", "refused"), ("slow 2", "slow"),
            ("calm 1", "calm"), ("refused 2", "refused"), ("calm 2", "calm"),
        ].enumerated() {
            try #require(await store.enqueueCommand(self.command(item.0, chat: item.1, at: Double(index))))
        }
        let slow = OutboxTestGate()
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.sendGatesByMessage["slow 1"] = slow
            $0.rejectedMessages = ["refused 1"]
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [60000])
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        await transport.state.waitForState { $0.sentMessages.count == 2 }
        #expect(await transport.state.sentMessages == ["calm 1", "calm 2"])

        model.input = "written meanwhile"
        let send = try #require(model.send(queueMode: .followup))
        await send.value
        await transport.state.waitForState { $0.sentMessages.count == 3 }
        #expect(await transport.state.sentMessages.last == "written meanwhile")
        #expect(await !transport.state.startedMessages.contains("slow 2"))

        await slow.release()
        await transport.state.waitForState { $0.sentMessages.count == 5 }
        #expect(await transport.state.sentMessages.suffix(2) == ["slow 1", "slow 2"])
        #expect(await !transport.state.startedMessages.contains("refused 2"))
        let refused = await store.loadCommands().filter { $0.sessionKey == "refused" }
        #expect(refused.map(\.status) == [.queued, .queued])
        #expect(refused.map(\.retryCount) == [1, 0])
    }

    @Test @MainActor func `reconnecting with a full queue sends a few chats at a time`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let limit = OpenClawChatSQLiteTranscriptCache.maxQueuedCommands
        for index in 0..<limit {
            try #require(await store.enqueueCommand(self.command(
                "message \(index)", chat: "chat-\(index % 10)", at: Double(index))))
        }
        let gate = OutboxTestGate()
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update { $0.sendGate = gate }
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        await transport.state.waitForState {
            $0.startedMessages.count == OpenClawChatSQLiteTranscriptCache.maxConcurrentSends
        }
        for _ in 0..<200 {
            await Task.yield()
        }
        #expect(await transport.state.startedMessages.count == OpenClawChatSQLiteTranscriptCache.maxConcurrentSends)
        await gate.release()
        await transport.state.waitForState { $0.sentMessages.count == limit }
        let sent = await zip(transport.state.sentSessionKeys, transport.state.sentMessages).map { ($0, $1) }
        #expect(Set(sent.map(\.1)).count == limit)
        for chat in 0..<10 {
            let own = sent.filter { $0.0.hasSuffix("chat-\(chat)") }.map(\.1)
            #expect(own == stride(from: chat, to: limit, by: 10).map { "message \($0)" })
        }
    }

    @Test @MainActor func `messages written long ago are sent again after the connection drops mid send`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let texts = ["one", "two", "three"]
        for text in texts {
            try #require(await store.enqueueCommand(self.command(text, chat: text, at: -3600)))
        }
        let transport = OutboxTestTransport(healthy: true)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.supportsInputCustody = true
            $0.socketLossesRemaining = texts.count
            $0.sendGate = gate
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        await transport.state.waitForState { $0.startedMessages.count == texts.count }
        let flush = try #require(model.outboxFlushTask)
        await gate.release()
        await flush.value
        #expect(await Set(transport.state.socketLossKeys) == Set(texts))
        try #require(await store.loadCommands().map(\.status) == [.queued, .queued, .queued])

        await transport.state.update { $0.sendGate = nil }
        model.applyTransportHealth(true)
        await transport.state.waitForState { $0.sentMessages.count == texts.count }
        #expect(await transport.state.sentIdempotencyKeys.sorted() == texts.sorted())
    }

    @Test(arguments: [
        ("/btw What does this mean?", nil, "/btw\n> **Molty:** Set $home to $5.\n\nWhat does this mean?"),
        ("/side : Why?", nil, "/btw\n> **Molty:** Set $home to $5.\n\nWhy?"),
        ("/btw Why?", "original", "/btw Why?"),
        ("/btw :", "original", "/btw :"),
        ("/btw /status", "original", "/btw /status"),
        ("/status", "original", "/status"),
    ]) @MainActor
    func `a side question takes the selected message along`(
        typed: String,
        original: String?,
        sent: String) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let model = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: false), outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        model.setReplyTarget(
            messageID: UUID(), text: "Set $home to $5.", senderLabel: "Molty", sourceMessageID: original)
        model.input = typed
        await model.send()?.value
        let isQuestion = sent.contains("?")
        let commands = await store.loadCommands()
        #expect(commands.map(\.text) == [sent])
        #expect(commands.map(\.replyToId) == [isQuestion ? original : nil])
        #expect((model.replyTarget == nil) == isQuestion)
    }

    @Test(arguments: ["/ new ideas", "/new@other hello", "/newer hello"]) @MainActor
    func `text that only looks like slash new stays in the open chat`(typed: String) async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let model = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: false), outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        var openedNewChats = 0
        model.openNewChat = { openedNewChats += 1 }
        model.input = typed
        await model.send()?.value
        #expect(openedNewChats == 0)
        #expect(await store.loadCommands().map(\.text) == [typed])
    }

    @Test @MainActor func `slash new keeps its message and reply until a new chat can open`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        var isVoiceNotePending = true
        let model = OpenClawChatViewModel(
            sessionKey: "main",
            transport: OutboxTestTransport(healthy: false),
            activeAgentId: "main",
            sessionRoutingContract: "per-sender|main|main",
            attachmentOwnerIsActive: { isVoiceNotePending },
            transcriptCache: store,
            outbox: store)
        defer { model.detachTransport() }
        var openedNewChats = 0
        var closedKeyboards = 0
        model.openNewChat = { openedNewChats += 1 }
        model.setReplyTarget(messageID: UUID(), text: "Lake level: 18 meters.", senderLabel: "Molty")
        let reply = model.replyTarget
        let typed = "/new What does this mean?"
        model.input = typed
        try await #require(model.send(queueMode: nil, onLocalAcceptance: { closedKeyboards += 1 })).value
        #expect(model.input == typed)
        #expect(reply != nil && model.replyTarget == reply)
        #expect(openedNewChats == 0)
        #expect(closedKeyboards == 0)
        #expect(await store.loadCommands().isEmpty)

        isVoiceNotePending = false
        try await #require(model.send(queueMode: nil, onLocalAcceptance: { closedKeyboards += 1 })).value
        #expect(model.input.isEmpty)
        #expect(model.replyTarget == nil)
        #expect(openedNewChats == 1)
        #expect(closedKeyboards == 1)
    }

    @Test(arguments: [("/new", false), ("/new", true), ("/new:", true)], [false, true]) @MainActor
    func `slash new with a message sends it in a new chat`(
        typed: (command: String, isReply: Bool),
        isReplaced: Bool) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        var model = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: false), outbox: store, transcriptCache: store)
        defer { model.detachTransport() }
        let openChat = model.sessionKey
        var openedNewChats = 0
        model.openNewChat = { openedNewChats += 1 }
        if typed.isReply {
            model.setReplyTarget(messageID: UUID(), text: "Lake level: 18 meters.", senderLabel: "Molty")
        }

        model.input = "\(typed.command) What does this mean?"
        await model.send()?.value
        #expect(openedNewChats == 1)
        #expect(model.input.isEmpty)
        #expect(model.replyTarget == nil)
        #expect(await store.loadCommands().isEmpty)

        if isReplaced {
            let replacement = await makeOutboxViewModel(
                transport: OutboxTestTransport(healthy: false), outbox: store, transcriptCache: store)
            _ = model.handOffComposerDraft(to: replacement)
            model.detachTransport()
            model = replacement
        }
        try #require(model.startNewChatDraft(focusComposer: true))
        await model.composerDraftSync.send?.value
        let queued = await store.loadCommands()
        #expect(model.sessionKey != openChat)
        #expect(queued.map(\.sessionKey) == [model.sessionKey])
        #expect(queued.map(\.text) == [
            (typed.isReply ? "> **Molty:** Lake level: 18 meters.\n\n" : "") + "What does this mean?",
        ])
        #expect(model.input.isEmpty)
    }

    @Test @MainActor func `a chat started offline keeps its settings through a relaunch`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let offline = await makeOutboxViewModel(
            transport: OutboxTestTransport(healthy: false), outbox: store, transcriptCache: store)
        try #require(offline.startNewChatDraft())
        let key = offline.sessionKey
        _ = offline.stageNewChatDraftSettings(.init(model: "openai/other", permissionMode: .readOnly))
        for text in ["Plan the trip\nwith two stops", "And a map"] {
            offline.input = text
            await offline.send()?.value
        }
        #expect(offline.currentSessionEntry()?.derivedTitle == "Plan the trip")
        let queued = await store.loadCommands()
        #expect(queued.map(\.sessionKey) == [key, key])
        #expect(queued.first?.newChatSettings?.model == .some("openai/other"))
        #expect(queued.last?.newChatSettings == nil)
        #expect(queued.map(\.expectedSessionSettings?.permissionMode) == [.readOnly, .readOnly])
        offline.detachTransport()

        let chats = await store.pendingChats(agentID: "main")
        #expect(chats.map(\.session.key) == [key])
        #expect(chats.first?.session.derivedTitle == "Plan the trip")
        #expect(chats.first?.session.model == "openai/other")
        #expect(await store.pendingChats(agentID: "someone-else").isEmpty)

        let patches = OutboxTestCounter()
        let transport = OutboxTestTransport(healthy: true, sessionSettingsPatchHook: { await patches.increment() })
        transport.releaseModelPatch()
        let reopened = await makeOutboxViewModel(
            transport: transport, outbox: store, transcriptCache: store, sessionKey: key)
        defer { reopened.detachTransport() }
        reopened.load()
        await transport.state.waitForState { $0.sentMessages.count == 2 }
        #expect(await transport.state.sentSessionKeys == [key, key])
        #expect(await transport.state.sentMessages == ["Plan the trip\nwith two stops", "And a map"])
        #expect(await patches.value == 1)
    }

    @Test(.timeLimit(.minutes(1)), arguments: [
        ("first", nil), ("first", "openai/other"), ("/reset Plan", nil), ("/reset:Plan soft", nil),
    ])
    @MainActor
    func `a new or reset chat sends its second message only after the first is recorded`(
        first: String,
        nextModel: String?) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let key: String
        if first == "first" {
            key = try await self.queueNewChat([first, "second"], in: store, nextModel: nextModel)
        } else {
            key = "agent:main:main"
            for (index, text) in [first, "second"].enumerated() {
                try #require(await store.enqueueCommand(OpenClawChatOutboxCommand(
                    id: text,
                    sessionKey: text == first ? "main" : key,
                    deliverySessionKey: key,
                    routingContract: "per-sender|main|main",
                    agentID: "main",
                    text: text,
                    thinking: "off",
                    expectedSessionSettings: .init(permissionMode: nil, toolOverrides: nil),
                    createdAt: Date().timeIntervalSince1970 + Double(index),
                    status: .queued,
                    retryCount: 0,
                    lastError: nil)))
            }
        }

        let transport = OutboxTestTransport(healthy: true)
        transport.releaseModelPatch()
        await transport.state.update { $0.staleHistoryRows = [] }
        let outbox = ScriptedOutbox(base: store)
        await outbox.setClaimDelay(.milliseconds(20))
        let model = await makeOutboxViewModel(transport: transport, outbox: outbox)
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        await transport.state.waitForState {
            $0.startedMessages.count > 1 || $0.historyRequestSessionKeys.filter { $0 == key }.count >= 3
        }
        #expect(await transport.state.startedMessages == [first])

        await transport.state.update { $0.staleHistoryRows = nil }
        await transport.state.waitForState { $0.sentMessages.count == 2 }
        #expect(await transport.state.sentMessages == [first, "second"])
    }

    @Test(.timeLimit(.minutes(1)))
    @MainActor
    func `a reset that shows up live releases the next message without waiting for a check`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let now = Date().timeIntervalSince1970
        for (index, text) in ["/reset Plan", "second"].enumerated() {
            try #require(await store.enqueueCommand(outboxTestCommand(
                id: text, text: text, createdAt: now + Double(index))))
        }
        let transport = OutboxTestTransport(healthy: true)
        transport.releaseModelPatch()
        await transport.state.update { $0.staleHistoryRows = [] }
        let model = await makeOutboxViewModel(
            transport: transport, outbox: store, retryDelaysMs: [60000, 120_000])
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        while model.heldOutboxScopes.isEmpty || model.outboxDeliveryTask != nil {
            try await Task.sleep(for: .milliseconds(1))
        }
        #expect(await transport.state.startedMessages == ["/reset Plan"])

        await model.confirmOutboxCommandsNow(in: [OpenClawChatMessage(
            role: "user", content: [], timestamp: 1, idempotencyKey: "/reset Plan:user")])
        for _ in 0..<2000 where await transport.state.sentMessages.count < 2 {
            try await Task.sleep(for: .milliseconds(1))
        }
        #expect(await transport.state.sentMessages == ["/reset Plan", "second"])
    }

    @Test(.timeLimit(.minutes(1)))
    @MainActor
    func `a message in another chat does not postpone the next check of a reset chat`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let now = Date().timeIntervalSince1970
        try #require(await store.enqueueCommand(outboxTestCommand(id: "reset", text: "/reset Plan", createdAt: now)))
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "other", text: "other", createdAt: now + 1, sessionKey: "other")))
        let transport = OutboxTestTransport(healthy: true)
        transport.releaseModelPatch()
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.staleHistoryRows = []
            $0.sendGatesByMessage = ["other": gate]
        }
        let model = await makeOutboxViewModel(
            transport: transport, outbox: store, retryDelaysMs: [60000, 120_000])
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        await gate.waitUntilStarted()
        while model.heldOutboxScopes.isEmpty {
            try await Task.sleep(for: .milliseconds(1))
        }
        let held = model.heldOutboxScopes

        await gate.release()
        await transport.state.waitForState { $0.historyRequestSessionKeys.contains("agent:main:other") }
        while model.outboxConfirmationTask != nil || model.outboxDeliveryTask != nil {
            try await Task.sleep(for: .milliseconds(1))
        }
        #expect(model.heldOutboxScopes == held)
    }

    @Test(arguments: [
        ("/reset Plan", true), (" /NEW: plan", true), ("/new soft", true), ("/reset@bot Plan", true),
        ("/reset software", true), ("/reset:Plan soft", true), ("/reset soft", false), ("/reset: soft\nPlan", false),
        ("/reset@bot soft Plan", false), ("/resets", false), ("Use /reset Plan", false),
    ])
    func `only a command that starts the chat over holds later messages`(text: String, resets: Bool) {
        for status in [OpenClawChatOutboxCommand.Status.sending, .awaitingConfirmation, .failed] {
            let command = OpenClawChatOutboxCommand(
                id: "reset", sessionKey: "main", text: text, thinking: "off",
                createdAt: 0, status: status, retryCount: 0, lastError: nil)
            #expect(command.startsConversation == (resets && status != .failed))
        }
    }

    @Test @MainActor func `a delivered message in another chat stops showing as failed`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        try #require(await store.enqueueCommand(self.command("delivered", chat: "other", at: 0)))
        let sent = try #require(await store.claimNextCommand())
        try #require(await store.markCommandFailedIfPresent(
            id: sent.id, attemptVersion: sent.attemptVersion, retryCount: 0,
            lastError: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError) == .updated)
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.sentMessages = ["delivered"]
            $0.sentIdempotencyKeys = [sent.id]
            $0.sentSessionKeys = [sent.deliverySessionKey]
            $0.sentAgentIDs = [sent.agentID]
        }
        let changes = store.changes()
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.load()
        for await change in changes {
            if case .confirmed = change { break }
        }
        #expect(await store.loadCommands().isEmpty)
        #expect(await transport.state.startedMessages.isEmpty)
    }

    @Test(arguments: [("other", false), ("other", true), ("main", false)])
    @MainActor
    func `a stuck message is asked about once per connection`(chat: String, startsChat: Bool) async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        try #require(await store.enqueueCommand(outboxTestCommand(
            id: "stuck", text: "stuck", createdAt: Date().timeIntervalSince1970 - 60, sessionKey: chat,
            newChatSettings: startsChat ? .init(model: "openai/other") : nil)))
        let stuck = try #require(await store.claimNextCommand())
        try #require(await store.markCommandFailedIfPresent(
            id: stuck.id, attemptVersion: stuck.attemptVersion, retryCount: 0,
            lastError: OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError) == .updated)
        let transport = OutboxTestTransport(healthy: true)
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        func waitForOutbox() async {
            while let task = model.outboxReconciliationTask ?? model.outboxFlushTask {
                await task.value
            }
        }
        func timesAsked(after change: () async -> Void) async -> Int {
            let before = await transport.state.requestedInputIDs.count { $0 == stuck.id }
            await change()
            await waitForOutbox()
            return await transport.state.requestedInputIDs.count { $0 == stuck.id } - before
        }
        func flush() async -> Int {
            await timesAsked { model.flushOutboxIfNeeded() }
        }
        model.load()
        try await waitForOutboxState { model.healthOK && model.hasRestoredOutboxMessages }
        await transport.state.waitForState { $0.requestedInputIDs.contains(stuck.id) }
        await waitForOutbox()
        // An older Gateway sends the page without saying whether it has the message.
        #expect(await flush() == 1)
        await transport.state.update { $0.failsRequestedInput = true }
        #expect(await flush() == 1)
        #expect(await flush() == 1)

        await transport.state.update {
            $0.failsRequestedInput = false
            $0.answersRequestedInput = true
            $0.pendingInputID = stuck.id
        }
        #expect(await flush() == 1)
        #expect(await flush() == 1)
        await transport.state.update { $0.pendingInputID = nil }
        #expect(await flush() == 1)
        #expect(await flush() == 0)
        func open(_ key: String) async -> Int {
            await timesAsked {
                model.switchSession(to: key)
                await model.bootstrapTask?.value
                model.flushOutboxIfNeeded()
            }
        }
        #expect(await open("third") == 0)
        #expect(await open(chat) >= 1)
        #expect(await flush() == 0)
        #expect(await open("third") == 0)

        let asked = await transport.state.requestedInputIDs.count { $0 == stuck.id }
        model.handleTransportEvent(.seqGap)
        await transport.state.waitForState { $0.requestedInputIDs.count { $0 == stuck.id } > asked }
    }

    @Test @MainActor func `refused settings of a new chat hold only that chat`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let key = try await self.queueNewChat(["first"], in: store, model: "openai/other")
        try #require(await store.enqueueCommand(self.command("calm", chat: "calm", at: 120)))
        let patches = OutboxTestCounter()
        let transport = OutboxTestTransport(healthy: true, sessionSettingsPatchHook: {
            await patches.increment()
            guard await patches.value == 1 else { return }
            throw GatewayResponseError(
                method: "sessions.patch",
                code: "UNAVAILABLE",
                message: "Gateway is restarting",
                details: ["reason": AnyCodable("gateway-restarting"), "retryable": AnyCodable(true)])
        })
        transport.releaseModelPatch()
        let model = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [200])
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        await transport.state.waitForState { $0.sentMessages.count == 2 }
        #expect(await transport.state.sentMessages == ["calm", "first"])
        #expect(await transport.state.sentSessionKeys.last == key)
        #expect(await patches.value == 2)
    }

    @Test @MainActor func `a new chat continues while another chat is still sending`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let key = try await self.queueNewChat(["first", "second"], in: store)
        try #require(await store.enqueueCommand(self.command("slow", chat: "slow", at: 0)))
        let slow = OutboxTestGate()
        let transport = OutboxTestTransport(healthy: true)
        await transport.state.update {
            $0.sendGatesByMessage["slow"] = slow
            $0.staleHistoryRows = []
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store, retryDelaysMs: [200])
        defer { model.detachTransport() }
        model.applyTransportHealth(true)
        await transport.state.waitForState { $0.historyRequestSessionKeys.contains(key) }
        try await Task.sleep(for: .milliseconds(100))
        #expect(await transport.state.historyRequestSessionKeys.filter { $0 == key }.count == 1)

        await transport.state.update { $0.staleHistoryRows = nil }
        await transport.state.waitForState { $0.sentMessages.count == 2 }
        #expect(await transport.state.sentMessages == ["first", "second"])
        await slow.release()
    }

    @Test(arguments: [true, false]) @MainActor
    func `a new chat waits for its first message and keeps its model`(discardsFirst: Bool) async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let key = try await self.queueNewChat(
            ["first", "second"], in: store, model: "openai/other", nextModel: discardsFirst ? "openai/next" : nil)
        let first = try #require(await store.claimNextCommand())
        #expect(first.text == "first")
        #expect(await store.markCommandFailedIfPresent(
            id: first.id, attemptVersion: first.attemptVersion, retryCount: 0, lastError: "refused") == .updated)
        #expect(await store.claimNextCommand() == nil)
        #expect(await store.pendingChats(agentID: "main").map(\.session.derivedTitle) == ["first"])

        if discardsFirst {
            let transport = OutboxTestTransport(healthy: true)
            transport.releaseModelPatch()
            let model = await makeOutboxViewModel(transport: transport, outbox: store, sessionKey: key)
            defer { model.detachTransport() }
            model.load()
            await model.bootstrapTask?.value
            try await waitForOutboxState { model.messages.count == 2 }
            await model.outboxReconciliationTask?.value
            await model.outboxFlushTask?.value
            try model.deleteOutboxMessage(#require(model.outboxMessageIDsByCommandID[first.id]))
            await transport.state.waitForState { $0.sentMessages == ["second"] }
            #expect(await transport.state.patchedModels == ["openai/next"])
            return
        } else {
            let failed = try #require(await store.loadCommands().first { $0.id == first.id })
            #expect(try await store.markCommandRetriedIfPresent(
                id: first.id,
                expectation: OpenClawChatOutboxRetryExpectation(
                    attemptVersion: failed.attemptVersion,
                    retryCount: failed.retryCount,
                    lastError: failed.lastError),
                agentID: failed.agentID, deliverySessionKey: failed.deliverySessionKey,
                routingContract: #require(failed.routingContract),
                expectedSessionSettings: .init(permissionMode: nil, toolOverrides: nil),
                replacementID: "again") == .updated)
        }
        let next = try #require(await store.claimNextCommand())
        #expect(next.text == "first")
        #expect(next.sessionKey == key)
        #expect(next.newChatSettings?.model == .some("openai/other"))
    }

    @MainActor
    private func queueNewChat(
        _ texts: [String],
        in store: OpenClawChatSQLiteTranscriptCache,
        model: String? = nil,
        nextModel: String? = nil) async throws -> String
    {
        let offline = await makeOutboxViewModel(transport: OutboxTestTransport(healthy: false), outbox: store)
        defer { offline.detachTransport() }
        try #require(offline.startNewChatDraft())
        if let model { _ = offline.stageNewChatDraftSettings(.init(model: model)) }
        for text in texts {
            offline.input = text
            await offline.send()?.value
            if let nextModel { _ = offline.stageNewChatDraftSettings(.init(model: nextModel)) }
        }
        return offline.sessionKey
    }
}

private actor OutboxTestCounter {
    private(set) var value = 0

    func increment() {
        self.value += 1
    }
}
