import Foundation
import Observation
import OpenClawKit
import Synchronization
import Testing
@testable import OpenClawChatUI

@Suite(.timeLimit(.minutes(1)))
@MainActor
struct ChatMessageQueueTests {
    private func row(_ role: String, run: String, _ text: String) -> OpenClawChatMessage {
        OpenClawChatMessage(
            role: role,
            content: [OpenClawChatMessageContent(type: "text", text: text)],
            timestamp: 0,
            idempotencyKey: role == "user" ? "\(run):user" : run)
    }

    @Test func `every message waits while another reply runs or the connection is closed`() {
        let first = self.row("user", run: "q1", "Review the navigation changes.")
        let second = self.row("user", run: "q2", "Check the mobile layout.")
        for (offline, replyAhead) in [(true, false), (false, true), (true, true)] {
            let queue = ChatMessageQueue(waiting: [first, second], offline: offline, replyAhead: replyAhead)
            #expect(queue.held.map(\.id) == [first.id, second.id])
            #expect(queue.holds(first.id) && queue.holds(second.id))
        }
    }

    @Test func `the oldest message is the next turn once the reply ahead ends and it is on its way`() {
        let first = self.row("user", run: "q1", "Review the navigation changes.")
        let second = self.row("user", run: "q2", "Check the mobile layout.")
        let queue = ChatMessageQueue(waiting: [first, second], offline: false, replyAhead: false)
        #expect(queue.held.map(\.id) == [second.id])
        #expect(!queue.holds(first.id))
        #expect(ChatMessageQueue(waiting: [], offline: false, replyAhead: false) == .empty)
        let reconnected = ChatMessageQueue(
            waiting: [first, second], offline: false, replyAhead: false, unsent: [first.id, second.id])
        #expect(reconnected.held.map(\.id) == [first.id, second.id])
        let sending = ChatMessageQueue(waiting: [first, second], offline: false, replyAhead: false, unsent: [second.id])
        #expect(sending.held.map(\.id) == [second.id])
    }

    @Test func `waiting messages stay out of the transcript`() {
        let question = self.row("user", run: "a", "Summarize the release notes.")
        let queued = self.row("user", run: "q1", "Then draft the announcement.")
        let partial = self.row("assistant", run: "a", "The release adds three fixes")
        let queue = ChatMessageQueue(waiting: [queued], offline: false, replyAhead: true)
        #expect(queue.transcript([question, queued, partial]).map(\.id) == [question.id, partial.id])
    }

    @Test func `a released message follows the reply it waited for`() {
        let question = self.row("user", run: "a", "Summarize the release notes.")
        let queued = self.row("user", run: "q1", "Then draft the announcement.")
        let next = self.row("user", run: "q2", "And a short version for chat.")
        let answer = self.row("assistant", run: "a", "The release adds three fixes.")
        let queue = ChatMessageQueue(waiting: [queued, next], offline: false, replyAhead: false)
        #expect(queue.transcript([question, queued, next, answer]).map(\.id) == [question.id, answer.id, queued.id])
    }

    @Test func `a released message stays ahead of its own reply`() {
        let question = self.row("user", run: "a", "Summarize the release notes.")
        let queued = self.row("user", run: "q1", "Then draft the announcement.")
        let answer = self.row("assistant", run: "a", "The release adds three fixes.")
        let reply = self.row("assistant", run: "q1", "Here is a draft.")
        let queue = ChatMessageQueue(waiting: [queued], offline: false, replyAhead: false)
        #expect(queue.transcript([question, queued, answer, reply]).map(\.id) ==
            [question.id, answer.id, queued.id, reply.id])
        #expect(ChatMessageQueue.empty.transcript([question, answer]).map(\.id) == [question.id, answer.id])
    }

    #if os(iOS)
    @Test func `one message shows as itself and more show their count`() {
        #expect(ChatQueuedMessagesStrip.caption(count: 1) == String(localized: "Queued"))
        #expect(ChatQueuedMessagesStrip.caption(count: 1, steering: true) == String(localized: "Steering…"))
        #expect(ChatQueuedMessagesStrip.caption(count: 3) ==
            String(format: String(localized: "%lld queued"), Int64(3)))
    }
    #endif
}

@Suite(.timeLimit(.minutes(1)))
@MainActor
struct ChatMessageQueueViewModelTests {
    @Test func `a send waits behind another reply whatever its own run ID`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        model.pendingRuns = ["b-reply", "a-send"]
        #expect(model.sendWaitsForReply(runID: "a-send", queueMode: .followup))
        #expect(model.sendWaitsForReply(runID: "a-send", queueMode: .steer))
        model.pendingRuns = ["a-send"]
        #expect(!model.sendWaitsForReply(runID: "a-send", queueMode: .followup))
        #expect(!model.sendWaitsForReply(runID: "a-send", queueMode: .steer))
    }

    @Test(arguments: [
        (["background-command"], true),
        (["children"], true),
        (["message"], false),
        (nil, false),
    ] as [([String]?, Bool)], [true, false])
    func `a send waits while the agent waits for a promised result`(
        wait: (reasons: [String]?, holds: Bool),
        isListed: Bool)
    {
        let (reasons, waits) = wait
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        model.healthOK = true
        let message = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "What is next?")],
            timestamp: 1,
            idempotencyKey: "q:user")
        model.appendMessage(message)
        model.outboxCommandIDsByMessageID[message.id] = "q"
        model.outboxDispatchedCommandIDs.insert("q")
        model.outboxStatesByMessageID = [message.id: .confirming]
        model.outboxSendContextByMessageID[message.id] = (mode: .followup, waitsForReply: false)
        model.pendingRuns = ["q"]
        var row = OpenClawChatSessionEntry(key: "main")
        row.yieldWaitReasons = reasons
        if isListed { model.sessions = [row] } else { model.retainedActiveSession = row }

        #expect(model.messageQueue.held.map(\.id) == (waits ? [message.id] : []))
        #expect(model.hasBlockingRunActivity == !waits)
        #expect(model.hasAbortableRun == !waits)
        model.input = "And then?"
        #expect(model.sendModeChoices.isEmpty)

        let answer = testChatText(role: "assistant", text: "It passed.", at: 2, runID: "a")
        model.appendMessage(answer)
        let changed = Mutex(false)
        withObservationTracking { _ = model.hasAbortableRun } onChange: { changed.withLock { $0 = true } }
        #expect(model.acceptLiveRunSequence(runID: "q", sequence: 1))
        #expect(changed.withLock { $0 } == waits)
        #expect(model.messageQueue.held.isEmpty)
        #expect(model.hasAbortableRun)
        #expect(model.messageQueue.transcript(model.messages).map(\.id) ==
            (waits ? [answer.id, message.id] : [message.id, answer.id]))
        model.clearLiveRunStates()

        model.outboxSendContextByMessageID[message.id] = (mode: .steer, waitsForReply: false)
        #expect(model.messageQueue.held.isEmpty)

        model.pendingRuns = ["q", "steered"]
        #expect(model.hasBlockingRunActivity)
        #expect(model.hasAbortableRun)

        model.outboxSendContextByMessageID[message.id] = (mode: nil, waitsForReply: false)
        row.effectiveQueueMode = "interrupt"
        if isListed { model.sessions = [row] } else { model.retainedActiveSession = row }
        #expect(model.messageQueue.held.isEmpty)
    }

    @Test func `run events start and end the wait of an open chat that the list leaves out`() throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        model.retainedActiveSession = OpenClawChatSessionEntry(key: "main")
        for (index, (field, waits)) in [
            (#","yieldWaitReasons":["background-command"]"#, true),
            ("", true),
            (#","yieldWaitReasons":null"#, false),
        ].enumerated() {
            let event = try JSONDecoder().decode(OpenClawChatSessionsChangedEvent.self, from: Data("""
            {"sessionKey":"main","reason":"run-progress","phase":"end","runId":"run-\(index)",
             "session":{"key":"main","updatedAt":\(index + 1),"hasActiveRun":false\(field)}}
            """.utf8))
            model.handleTransportEvent(.sessionsChanged(event))
            #expect(model.activeSessionEntry()?.awaitsPromisedResult == waits)
        }
    }

    @Test func `a message delivered behind another one waits for that one's turn`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let first = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "What should I pack")],
            timestamp: 1,
            idempotencyKey: "a:user")
        let second = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Is October still warm")],
            timestamp: 2,
            idempotencyKey: "b:user")
        model.appendMessage(first)
        model.appendMessage(second)
        model.healthOK = true
        model.outboxCommandIDsByMessageID = [first.id: "a", second.id: "b"]
        model.outboxDispatchedCommandIDs = ["a", "b"]
        model.outboxStatesByMessageID = [first.id: .sending, second.id: .sending]
        #expect(model.messageQueue.held.map(\.id) == [second.id])
        model.outboxStatesByMessageID = [first.id: .confirming, second.id: .sending]
        model.pendingRuns = ["a"]
        #expect(model.messageQueue.held.map(\.id) == [second.id])
        model.outboxStatesByMessageID = [second.id: .confirming]
        #expect(model.messageQueue.held.map(\.id) == [second.id])
        model.pendingRuns = []
        #expect(model.messageQueue.held.isEmpty)

        model.outboxStatesByMessageID = [first.id: .confirming, second.id: .sending]
        model.outboxSendContextByMessageID[second.id] = (mode: .steer, waitsForReply: false)
        #expect(model.messageQueue.held.isEmpty)
        model.pendingRuns = ["a"]
        #expect(model.messageQueue.held.map(\.id) == [second.id])
    }

    @Test func `a send the Gateway holds for a later turn waits whatever mode it was sent with`() throws {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let message = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "/followup Check the logs")],
            timestamp: 1,
            idempotencyKey: "b:user")
        model.appendMessage(message)
        model.outboxStatesByMessageID = [message.id: .confirming]
        model.outboxSendContextByMessageID[message.id] = (mode: .steer, waitsForReply: false)
        #expect(model.messageQueue.held.isEmpty)
        let payload = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"agent:main:main","messages":[],
         "inputReceipts":[{"runId":"b","state":"pending","queued":true},{"runId":"s","state":"pending"},
           {"runId":"c","state":"pending","cancelled":true}]}
        """#.utf8))
        #expect(payload.heldInputRunIDs == ["b"])
        let staged = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(#"""
        {"sessionKey":"agent:main:main","messages":[],
         "pendingInputs":{"items":[{"runId":"s","state":"queued"},{"runId":"q","state":"queued"}]},
         "inputReceipts":[{"runId":"s","state":"pending"}]}
        """#.utf8))
        #expect(staged.heldInputRunIDs == ["q"])
        model.healthOK = true
        model.pendingRuns = ["a"]
        #expect(model.isSteering(message))
        model.gatewayHeldInputRunIDs = payload.heldInputRunIDs
        #expect(!model.isSteering(message))
        model.pendingRuns = []
        #expect(model.messageQueue.held.map(\.id) == [message.id])
    }

    @Test func `a send still uploading waits until its chat request starts`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let message = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Here is the clip")],
            timestamp: 1,
            idempotencyKey: "v:user")
        model.appendMessage(message)
        model.healthOK = true
        model.outboxCommandIDsByMessageID[message.id] = "v"
        model.outboxStatesByMessageID = [message.id: .sending]
        model.outboxSendContextByMessageID[message.id] = (mode: .followup, waitsForReply: true)
        #expect(model.messageQueue.held.map(\.id) == [message.id])
        model.outboxDispatchedCommandIDs.insert("v")
        #expect(model.messageQueue.held.isEmpty)

        model.outboxDispatchedCommandIDs = []
        model.outboxSendContextByMessageID[message.id] = (mode: nil, waitsForReply: false)
        #expect(model.messageQueue.held.isEmpty)
    }

    @Test func `an immediate send passing through the outbox never shows in the queue`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let message = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Here is the clip")],
            timestamp: 1,
            idempotencyKey: "v:user")
        model.appendMessage(message)
        model.healthOK = true
        model.outboxCommandIDsByMessageID[message.id] = "v"
        model.outboxSendContextByMessageID[message.id] = (mode: nil, waitsForReply: false)
        for state: OpenClawChatOutboxMessageState in [.queued, .sending, .confirming] {
            model.outboxStatesByMessageID = [message.id: state]
            #expect(model.messageQueue.held.isEmpty)
        }
    }

    @Test func `an unsent message restored on startup waits until its chat request starts`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let command = outboxTestCommand(
            id: UUID().uuidString, text: "Here is the clip", createdAt: Date().timeIntervalSince1970)
        #expect(await store.enqueueCommand(command))
        let transport = OutboxTestTransport(healthy: true)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages && model.healthOK }
        await gate.waitUntilStarted()
        let message = try #require(model.messages.first { $0.idempotencyKey == "\(command.id):user" })
        #expect(model.outboxSendContextByMessageID[message.id]?.waitsForReply == true)
        try await finishOutboxFlush(model, at: gate)
    }

    @Test func `a fresh send the outbox adopts in an idle chat does not wait`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true)
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages && model.healthOK }
        let fresh = outboxTestCommand(
            id: UUID().uuidString, text: "Voice note", createdAt: Date().timeIntervalSince1970)
        #expect(await store.enqueueCommand(fresh))
        model.flushOutboxIfNeeded()
        await gate.waitUntilStarted()
        let message = try #require(model.messages.first { $0.idempotencyKey == "\(fresh.id):user" })
        #expect(model.outboxSendContextByMessageID[message.id]?.waitsForReply != true)
        try await finishOutboxFlush(model, at: gate)
    }

    @Test func `a send saved offline keeps waiting through its upload after reconnect`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let message = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Here is the clip")],
            timestamp: 1,
            idempotencyKey: "v:user")
        model.appendMessage(message)
        model.outboxCommandIDsByMessageID[message.id] = "v"
        model.outboxStatesByMessageID = [message.id: .queued]
        model.outboxSendContextByMessageID[message.id] = (mode: nil, waitsForReply: true)
        model.healthOK = true
        model.outboxStatesByMessageID = [message.id: .sending]
        #expect(model.messageQueue.held.map(\.id) == [message.id])
        model.outboxDispatchedCommandIDs.insert("v")
        #expect(model.messageQueue.held.isEmpty)
    }

    @Test(arguments: [nil, OpenClawChatQueueMode.steer])
    func `a restored send waits before and after it is dispatched`(
        mode: OpenClawChatQueueMode?)
    {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: OutboxTestTransport(healthy: true))
        model.healthOK = true
        let message = OpenClawChatMessage(
            role: "user",
            content: [OpenClawChatMessageContent(type: "text", text: "Skip the museum")],
            timestamp: 1,
            idempotencyKey: "restored:user")
        model.replaceMessages([message])
        model.outboxCommandIDsByMessageID[message.id] = "restored"
        model.outboxMessageIDsByCommandID["restored"] = message.id
        model.outboxSendContextByMessageID[message.id] = (mode: mode, waitsForReply: true)
        model.updateActiveSessionRunWithoutChatSnapshot(true)

        model.outboxStatesByMessageID[message.id] = .queued
        #expect(model.messageQueue.held.map(\.id) == [message.id])

        model.outboxStatesByMessageID[message.id] = .sending
        model.outboxDispatchedCommandIDs.insert("restored")
        #expect(model.messageQueue.held.map(\.id) == [message.id])
    }

    @Test func `a pending receipt without the queue mark never lets a waiting message into the transcript`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let message = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Keep the budget under 600 euros")],
            timestamp: 1,
            idempotencyKey: "b:user")
        model.appendMessage(message)
        model.healthOK = true
        model.outboxStatesByMessageID = [message.id: .confirming]
        model.outboxSendContextByMessageID[message.id] = (mode: nil, waitsForReply: true)
        model.pendingRuns = ["a", "b"]
        model.gatewayHeldInputRunIDs = []
        #expect(model.messageQueue.held.map(\.id) == [message.id])
        model.gatewayHeldInputRunIDs = ["b"]
        #expect(model.messageQueue.held.map(\.id) == [message.id])
    }

    @Test func `losing the reply to a delete leaves its outcome unknown`() {
        let timeout = NSError(domain: "Gateway", code: 5)
        let unknown = String(localized: "Couldn’t confirm removal.")
        #expect(OpenClawChatViewModel.queuedDeleteFailure(timeout) == unknown)
        #expect(OpenClawChatViewModel.queuedDeleteFailure(CancellationError()) == unknown)
    }

    @Test func `a delete that could not connect can be retried`() {
        let disconnected = GatewayNodeSessionRequestError.routeChangedBeforeDispatch
        #expect(OpenClawChatViewModel.queuedDeleteFailure(disconnected)
            == String(localized: "Couldn’t delete the message. Try again."))
    }

    @Test func `a refused delete says the message will still be sent`() {
        let refused = GatewayResponseError(
            method: "chat.abort", code: "INVALID_REQUEST", message: "not allowed", details: nil)
        let dropped = GatewayResponseError(method: "chat.abort", code: "UNAVAILABLE", message: "busy", details: nil)
        #expect(OpenClawChatViewModel.queuedDeleteFailure(refused) == String(
            localized: "This message can’t be deleted from the queue. It will be sent when its turn comes."))
        #expect(OpenClawChatViewModel.queuedDeleteFailure(dropped) ==
            String(localized: "Couldn’t delete the message. Try again."))
    }

    @Test func `a send that waited at the tap keeps waiting when the outbox adopts it`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true)
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages && model.healthOK }
        let command = outboxTestCommand(
            id: UUID().uuidString, text: "Here is the clip", createdAt: Date().timeIntervalSince1970)
        let optimistic = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Here is the clip")],
            timestamp: 1,
            idempotencyKey: "\(command.id):user")
        model.appendMessage(optimistic)
        model.optimisticSendMessageID = optimistic.id
        model.optimisticSendWaitsForReply = true
        #expect(await store.enqueueCommand(command))
        model.flushOutboxIfNeeded()
        await gate.waitUntilStarted()
        #expect(model.outboxSendContextByMessageID[optimistic.id]?.waitsForReply == true)
        try await finishOutboxFlush(model, at: gate)
    }

    @Test(arguments: [nil, OpenClawChatQueueMode.steer])
    func `a send behind messages still leaving the outbox waits from the tap unless it steers`(
        mode: OpenClawChatQueueMode?) async throws
    {
        let waits = mode == nil
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true)
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages && model.healthOK }
        let earlier = outboxTestCommand(
            id: UUID().uuidString, text: "Sent while offline", createdAt: Date().timeIntervalSince1970)
        #expect(await store.enqueueCommand(earlier))
        model.flushOutboxIfNeeded()
        await gate.waitUntilStarted()

        model.input = "One more thing"
        let send = try #require(model.send(queueMode: mode))
        let next = try #require(model.messages.first { $0.content.first?.text == "One more thing" })
        #expect(model.messageQueue.held.map(\.id).contains(next.id) == waits)
        await send.value
        #expect(model.messageQueue.held.map(\.id).contains(next.id) == waits)
        try await finishOutboxFlush(model, at: gate)
    }

    @Test func `a send still preparing waits even after the reply ahead ends`() {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let message = OpenClawChatMessage(
            role: "user", content: [.init(type: "text", text: "Here is the photo")], timestamp: 1)
        model.appendMessage(message)
        model.healthOK = true
        model.optimisticSendMessageID = message.id
        model.optimisticSendWaitsForReply = true
        #expect(model.messageQueue.held.map(\.id) == [message.id])
    }

    @Test func `a released message keeps its place after the reply when the outbox lets it go`() async {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: ToolResultIngestionTransport())
        defer { model.detachTransport() }
        let question = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Plan three days in Lisbon")],
            timestamp: 1,
            idempotencyKey: "a:user")
        let followUp = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Add a day trip to Sintra")],
            timestamp: 2,
            idempotencyKey: "b:user")
        let answer = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Here is a relaxed three-day plan.")],
            timestamp: 3,
            idempotencyKey: "a")
        model.replaceMessages([question, followUp, answer])
        model.healthOK = true
        model.outboxCommandIDsByMessageID[followUp.id] = "b"
        model.outboxMessageIDsByCommandID["b"] = followUp.id
        model.outboxStatesByMessageID = [followUp.id: .confirming]
        model.outboxSendContextByMessageID[followUp.id] = (mode: .followup, waitsForReply: true)
        let order = [question.id, answer.id, followUp.id]
        #expect(model.messageQueue.transcript(model.messages).map(\.id) == order)
        model.handleOutboxChange(.confirmed(gatewayID: "gateway", id: "b"))
        #expect(model.messageQueue.transcript(model.messages).map(\.id) == order)

        model.replaceMessages([question, followUp, answer])
        model.outboxCommandIDsByMessageID[followUp.id] = "b"
        model.outboxMessageIDsByCommandID["b"] = followUp.id
        model.outboxStatesByMessageID = [followUp.id: .sending]
        model.outboxSendContextByMessageID[followUp.id] = (mode: .followup, waitsForReply: true)
        model.outboxDispatchedCommandIDs = ["b"]
        #expect(model.messageQueue.transcript(model.messages).map(\.id) == order)
        model.handleOutboxChange(.confirmed(gatewayID: "gateway", id: "b"))
        #expect(model.messageQueue.transcript(model.messages).map(\.id) == order)

        model.replaceMessages([question, followUp, answer])
        model.outboxCommandIDsByMessageID[followUp.id] = "b"
        model.outboxMessageIDsByCommandID["b"] = followUp.id
        model.outboxStatesByMessageID = [followUp.id: .confirming]
        model.outboxSendContextByMessageID[followUp.id] = (mode: .followup, waitsForReply: true)
        model.gatewayHeldInputRunIDs = ["b"]
        model.handleOutboxChange(.confirmed(gatewayID: "gateway", id: "b"))
        #expect(model.messageQueue.transcript(model.messages).map(\.id) == order)
        #expect(model.gatewayHeldInputRunIDs.isEmpty)

        let later = OpenClawChatMessage(
            role: "user",
            content: [.init(type: "text", text: "Keep the budget under 600 euros")],
            timestamp: 4,
            idempotencyKey: "c:user")
        let laterAnswer = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "Staying under 600 euros works.")],
            timestamp: 5,
            idempotencyKey: "c")
        let gatewayOrder = [question, answer, followUp, later, laterAnswer]
        model.replaceMessages(gatewayOrder)
        model.outboxCommandIDsByMessageID[followUp.id] = "b"
        model.outboxMessageIDsByCommandID["b"] = followUp.id
        model.outboxStatesByMessageID = [followUp.id: .confirming]
        model.outboxSendContextByMessageID[followUp.id] = (mode: .followup, waitsForReply: true)
        #expect(model.messageQueue.transcript(model.messages).map(\.id) == gatewayOrder.map(\.id))
        model.handleOutboxChange(.confirmed(gatewayID: "gateway", id: "b"))
        #expect(model.messages.map(\.id) == gatewayOrder.map(\.id))

        // Another message still waits: it stays behind the released one, not ahead of the reply.
        model.replaceMessages([question, followUp, later, answer])
        for (message, run) in [(followUp, "b"), (later, "c")] {
            model.outboxCommandIDsByMessageID[message.id] = run
            model.outboxMessageIDsByCommandID[run] = message.id
            model.outboxStatesByMessageID[message.id] = .confirming
            model.outboxSendContextByMessageID[message.id] = (mode: .followup, waitsForReply: true)
        }
        model.handleOutboxChange(.confirmed(gatewayID: "gateway", id: "b"))
        #expect(model.messages.map(\.id) == [question, answer, followUp, later].map(\.id))

        // Both were answered while the app was away: history brings them in order, and they stay there.
        let followUpAnswer = OpenClawChatMessage(
            role: "assistant",
            content: [.init(type: "text", text: "The tile museum is open on Saturday.")],
            timestamp: 3,
            idempotencyKey: "b")
        let answered = [question, answer, followUp, followUpAnswer, later, laterAnswer]
        model.replaceMessages(answered)
        for (message, run) in [(followUp, "b"), (later, "c")] {
            model.outboxCommandIDsByMessageID[message.id] = run
            model.outboxMessageIDsByCommandID[run] = message.id
            model.outboxStatesByMessageID[message.id] = .confirming
            model.outboxSendContextByMessageID[message.id] = (mode: .followup, waitsForReply: true)
        }
        await model.confirmOutboxCommandsNow(in: answered)
        for run in ["b", "c"] {
            model.handleOutboxChange(.confirmed(gatewayID: "gateway", id: run))
            #expect(model.messages.map(\.id) == answered.map(\.id))
        }
    }

    enum MergedRow: CaseIterable { case withReceipts, beforeReceipts, offPage }

    @Test(arguments: MergedRow.allCases)
    func `a collect turn that takes two waiting messages lets both go`(row: MergedRow) async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true)
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        await transport.state.update { $0.staleHistoryRows = [] }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages && model.healthOK }
        model.updateActiveSessionRunWithoutChatSnapshot(true)
        let now = Date().timeIntervalSince1970
        #expect(await store.enqueueCommand(outboxTestCommand(id: "first", text: "Add a day trip", createdAt: now)))
        #expect(await store.enqueueCommand(outboxTestCommand(
            id: "second",
            text: "Under 600 euros",
            createdAt: now + 1)))
        model.flushOutboxIfNeeded()
        await model.outboxFlushTask?.value
        await model.outboxConfirmationTask?.value
        #expect(await store.loadCommands().map(\.status) == [.awaitingConfirmation, .awaitingConfirmation])
        let otherTransport = OutboxTestTransport(healthy: true)
        await otherTransport.state.update { $0.staleHistoryRows = [] }
        let other = await makeOutboxViewModel(transport: otherTransport, outbox: store)
        defer { other.detachTransport() }
        other.load()
        try await waitForOutboxState { other.outboxStatesByMessageID.count == 2 }

        let history = Data(#"""
        {"sessionKey":"agent:main:main","messages":[
          {"role":"user","content":[{"type":"text","text":"Add a day trip\n\nUnder 600 euros"}],"timestamp":3,
           "__openclaw":{"id":"batch"}}],
         "inputReceipts":[{"runId":"first","state":"consumed","consumedByEventId":"batch"},
           {"runId":"second","state":"consumed","consumedByEventId":"batch"}],
         "inputConsumptions":[{"runId":"first","consumedByEventId":"batch"},
           {"runId":"second","consumedByEventId":"batch"}]}
        """#.utf8)
        if row == .beforeReceipts {
            let merged = Data(#"""
            {"sessionKey":"agent:main:main","deltaCursor":"tip","messages":[
              {"role":"user","content":[{"type":"text","text":"Add a day trip\n\nUnder 600 euros"}],"timestamp":3,
               "__openclaw":{"id":"batch"}}]}
            """#.utf8)
            await transport.state.update { $0.historyForRequestedInput = ("first", merged) }
            _ = await model.refreshHistoryAfterRun()
            #expect(model.messages.contains { $0.transcriptMessageID == "batch" })
            #expect(await store.loadCommands().count == 2)
        }
        let laterPage = Data(#"""
        {"sessionKey":"agent:main:main","hasMore":true,"olderCursor":"older","messages":[
          {"role":"assistant","content":[{"type":"text","text":"Staying under works."}],"timestamp":9,
           "__openclaw":{"id":"later"}}],
         "inputConsumptions":[{"runId":"first","consumedByEventId":"batch"},
           {"runId":"second","consumedByEventId":"batch"}]}
        """#.utf8)
        let receipts = row == .offPage ? laterPage : row == .beforeReceipts ? Data(#"""
        {"sessionKey":"agent:main:main","kind":"delta","deltaCursor":"tip","messages":[],
         "inputConsumptions":[{"runId":"first","consumedByEventId":"batch"},
           {"runId":"second","consumedByEventId":"batch"}]}
        """#.utf8) : history
        await transport.state.update { $0.historyForRequestedInput = ("first", receipts) }
        _ = await model.refreshHistoryAfterRun()
        #expect(await transport.state.historyForRequestedInput == nil)
        try await waitForOutboxState { model.outboxStatesByMessageID.isEmpty }
        #expect(model.messageQueue.held.isEmpty)
        #expect(await store.loadCommands().isEmpty)
        #expect(model.messages.filter { $0.role == "user" }.map(\.transcriptMessageID) ==
            (row == .offPage ? [] : ["batch"]))
        try await waitForOutboxState { other.outboxStatesByMessageID.isEmpty }
        #expect(other.messages.filter { $0.role == "user" }.isEmpty)
    }

    @Test func `a taken send settles from its own receipt when its row is on an older page`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true)
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        await transport.state.update { $0.staleHistoryRows = [] }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages && model.healthOK }
        #expect(await store.enqueueCommand(outboxTestCommand(
            id: "first", text: "Add a day trip", createdAt: Date().timeIntervalSince1970)))
        model.flushOutboxIfNeeded()
        await model.outboxFlushTask?.value
        await model.outboxConfirmationTask?.value
        #expect(await store.loadCommands().map(\.status) == [.awaitingConfirmation])

        await model.confirmOutboxCommandsNow(in: [], consumedEventIDs: ["first": "batch"])
        #expect(await store.loadCommands().isEmpty)
        #expect(model.outboxStatesByMessageID.isEmpty)
        #expect(model.messageQueue.held.isEmpty)
        #expect(model.messages.filter { $0.role == "user" }.map(\.idempotencyKey) == ["first:user"])
    }

    @Test(arguments: [false, true])
    func `a send behind a running reply or a promised result waits above the composer`(
        awaitsResult: Bool) async throws
    {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        var session = outboxSessionEntry(key: "agent:main:main", thinkingLevels: [])
        session.effectiveQueueMode = "followup"
        session.yieldWaitReasons = awaitsResult ? ["background-command"] : nil
        let transport = OutboxTestTransport(healthy: true, sessions: [session])
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages }
        if !awaitsResult { model.updateActiveSessionRunWithoutChatSnapshot(true) }
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        model.input = "Then draft the announcement."
        let send = try #require(model.send(queueMode: nil))
        let shown = try #require(model.messages.last { $0.role == "user" })
        #expect(model.messageQueue.holds(shown.id))
        await gate.waitUntilStarted()
        try #require(!model.outboxStatesByMessageID.isEmpty)
        await send.value
        let message = try #require(model.messages.last { $0.role == "user" })
        #expect(model.messageQueue.held.map(\.id) == [message.id])
        #expect(model.messageQueue.transcript(model.messages).allSatisfy { $0.id != message.id })
        #if os(iOS)
        #expect(ChatUserSendPresentation(message: message, viewModel: model)?.phase == .queued)
        #endif

        try await finishOutboxFlush(model, at: gate)
        #expect(model.messageQueue.holds(message.id))
        model.updateActiveSessionRunWithoutChatSnapshot(false)
        for index in model.sessions.indices {
            model.sessions[index].yieldWaitReasons = nil
        }
        #expect(model.messageQueue.held.isEmpty)
        #expect(model.messageQueue.transcript(model.messages).contains { $0.id == message.id })
        #if os(iOS)
        #expect(ChatUserSendPresentation(message: message, viewModel: model)?.phase == .sending)
        #endif
    }

    @Test func `a waiting message the Gateway holds is deleted only when the Gateway withdraws it`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        var session = outboxSessionEntry(key: "agent:main:main", thinkingLevels: [])
        session.effectiveQueueMode = "followup"
        let transport = OutboxTestTransport(healthy: true, sessions: [session])
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages }
        model.updateActiveSessionRunWithoutChatSnapshot(true)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
            $0.withdrawsPendingInput = false
        }
        model.input = "Then draft the announcement."
        try await #require(model.send(queueMode: nil)).value
        try await finishOutboxFlush(model, at: gate)
        let message = try #require(model.messages.last { $0.role == "user" })
        #expect(model.outboxState(for: message.id) == .confirming)
        #expect(model.canWithdrawQueuedMessage(message.id))

        model.withdrawQueuedMessage(message.id)
        await waitForObservedState { model.errorText != nil }
        #expect(model.errorText == String(localized: "Too late to delete: this message already left the queue."))
        #expect(model.messageQueue.holds(message.id))

        model.errorText = nil
        await transport.state.update { $0.withdrawsPendingInput = true }
        model.withdrawQueuedMessage(message.id)
        await waitForObservedState { !model.messages.contains { $0.id == message.id } }
        #expect(model.messageQueue == .empty)
        #expect(await transport.state.withdrawnRunIDs.count == 2)
        #expect(await store.loadCommands().isEmpty)
    }

    @Test func `a steer waits until the reply reads it and then stands below the work so far`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true, sessions: [outboxSessionEntry(
            key: "agent:main:main",
            thinkingLevels: [])])
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages }
        model.updateActiveSessionRunWithoutChatSnapshot(true)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        model.input = "Check the logs afterwards."
        try await #require(model.send(queueMode: .followup)).value
        let earlier = try #require(model.messages.last)
        model.input = "Use the shorter title instead."
        try await #require(model.send(queueMode: .steer)).value
        await gate.waitUntilStarted()
        let steer = try #require(model.messages.last)
        #expect(model.messageQueue.held.map(\.id) == [earlier.id, steer.id])
        try await finishOutboxFlush(model, at: gate)
        #expect(model.messageQueue.held.map(\.id) == [earlier.id, steer.id])
        model.input = "Then send it."
        try await #require(model.send(queueMode: .followup)).value
        let next = try #require(model.messages.last)
        await waitForObservedState { model.messageQueue.held.map(\.id) == [earlier.id, steer.id, next.id] }
        #expect(model.isSteering(steer))
        #expect(!model.isSteering(next))
        let work = testChatText(role: "assistant", text: "Reading the draft.", at: 2, runID: "reply")
        model.appendMessage(work)
        model.handleTransportEvent(.sessionMessage(.init(
            sessionKey: "main",
            message: OpenClawChatMessage(
                role: "user",
                content: steer.content,
                timestamp: steer.timestamp,
                idempotencyKey: steer.idempotencyKey,
                steerTargetRunID: "reply"),
            messageId: "read",
            messageSeq: 3)))
        #expect(model.messages.suffix(4).map(\.id) == [work.id, steer.id, earlier.id, next.id])
        #expect(model.messageQueue.held.map(\.id) == [earlier.id, next.id])
        #expect(model.messageQueue.transcript(model.messages).suffix(2).map(\.id) == [work.id, steer.id])
        await waitForObservedState { model.outboxStatesByMessageID[steer.id] == nil }
        #expect(model.messages.suffix(4).map(\.id) == [work.id, steer.id, earlier.id, next.id])

        let saved = OpenClawChatMessage(
            role: "user", content: steer.content, timestamp: 4, idempotencyKey: "elsewhere:user")
        let answer = testChatText(role: "assistant", text: "Shorter now.", at: 5, runID: "reply")
        model.appendMessage(saved)
        model.appendMessage(answer)
        model.handleTransportEvent(.sessionMessage(.init(
            sessionKey: "main",
            message: OpenClawChatMessage(
                role: "user", content: steer.content, timestamp: 4, idempotencyKey: "elsewhere:user",
                steerTargetRunID: "reply"),
            messageId: "marked-later",
            messageSeq: 4)))
        #expect(model.messages.contains { $0.idempotencyKey == "elsewhere:user" && $0.steerTargetRunID == "reply" })
        #expect(model.messages.suffix(2).map(\.id) == [saved.id, answer.id])
    }

    @Test(arguments: [false, true])
    func `a steer sent as the reply ends follows it unless the reply had read it`(read: Bool) async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true, sessions: [outboxSessionEntry(
            key: "agent:main:main",
            thinkingLevels: [])])
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.load()
        await model.bootstrapTask?.value
        await waitForObservedState { model.hasRestoredOutboxMessages }
        model.updateActiveSessionRunWithoutChatSnapshot(true)
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        model.input = "Use the shorter title instead."
        try await #require(model.send(queueMode: .steer)).value
        await gate.waitUntilStarted()
        let steer = try #require(model.messages.last)
        try await finishOutboxFlush(model, at: gate)
        let answer = testChatText(role: "assistant", text: "Done.", at: 2, runID: "reply")
        model.appendMessage(answer)
        model.updateActiveSessionRunWithoutChatSnapshot(false)
        #expect(model.messageQueue.transcript(model.messages).suffix(2).map(\.id) == [answer.id, steer.id])
        guard read else { return }
        model.handleTransportEvent(.sessionMessage(.init(
            sessionKey: "main",
            message: OpenClawChatMessage(
                role: "user",
                content: steer.content,
                timestamp: steer.timestamp,
                idempotencyKey: steer.idempotencyKey,
                steerTargetRunID: "reply"),
            messageId: "read",
            messageSeq: 2)))
        #expect(model.messageQueue.transcript(model.messages).suffix(2).map(\.id) == [steer.id, answer.id])
    }

    @Test func `an ordinary send with nothing running never waits in the queue`() async throws {
        let (store, databases, directory) = try makeOutboxStore()
        defer {
            try? databases.close()
            try? FileManager.default.removeItem(at: directory)
        }
        let transport = OutboxTestTransport(healthy: true)
        let model = await makeOutboxViewModel(transport: transport, outbox: store)
        defer { model.detachTransport() }
        let gate = OutboxTestGate()
        await transport.state.update {
            $0.sendGate = gate
            $0.staleHistoryRows = []
        }
        let command = outboxTestCommand(id: UUID().uuidString, text: "Hello", createdAt: Date().timeIntervalSince1970)
        #expect(await store.enqueueCommand(command))
        model.load()
        await gate.waitUntilStarted()
        #expect(model.messageQueue.held.isEmpty)
        try await finishOutboxFlush(model, at: gate)
        #expect(model.messageQueue.held.isEmpty)
    }
}
