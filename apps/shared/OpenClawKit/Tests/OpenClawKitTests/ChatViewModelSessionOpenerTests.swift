import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

private actor SessionOpenerRecorder {
    private(set) var historyKeys: [String] = []
    private(set) var compactedKeys: [String] = []

    func recordHistory(_ key: String) {
        self.historyKeys.append(key)
    }

    func recordCompact(_ key: String) {
        self.compactedKeys.append(key)
    }
}

/// Allows videos far beyond the inline budget through a separate upload.
private struct VideoUploadTransport: OpenClawChatTransport {
    func attachmentLimits() async -> GatewayAttachmentLimits? {
        GatewayAttachmentLimits(maxBytes: 16, maxImageBytes: 16, maxVideoUploadBytes: 4096)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        OpenClawChatHistoryPayload(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: "off")
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        OpenClawChatSendResponse(runId: idempotencyKey, status: "started")
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func listSessions(limit _: Int?, search _: String?, archived _: Bool) async throws
        -> OpenClawChatSessionsListResponse
    {
        OpenClawChatSessionsListResponse(ts: nil, path: nil, count: 0, defaults: nil, sessions: [])
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { _ in }
    }
}

private actor GatewayCallLog {
    private(set) var methods: [String] = []
    private(set) var viewedSessions: [String?] = []

    func record(_ method: String) {
        self.methods.append(method)
    }

    func recordViewed(_ key: String?) {
        self.viewedSessions.append(key)
    }
}

/// A Gateway several people sign in to, whose route-bound directory lists Ana. Like the Gateway, it doesn't know
/// the reserved key of a chat that doesn't exist yet: only the agent's draft directory answers for it.
private struct MentionDirectoryTransport: OpenClawChatTransport {
    let log: GatewayCallLog

    func acquireCollaborationRouteLease() async -> OpenClawChatCollaborationRouteLease? {
        let log = self.log
        return OpenClawChatCollaborationRouteLease(
            routeID: UUID(),
            methods: ["users.mentionable", "system-presence", "sessions.viewers.set"],
            userID: "me",
            connectionID: "conn",
            hasMultiplePeople: true,
            isCurrent: { true },
            send: { request in
                await log.record(request.method)
                guard request.params["sessionKey"] == nil, request.params["agentId"]?.value as? String == "main"
                else {
                    throw GatewayResponseError(
                        method: request.method, code: "INVALID_REQUEST", message: "Session was not found",
                        details: nil)
                }
                return Data(#"{"users":[{"profileId":"ana","displayName":"Ana"}]}"#.utf8)
            })
    }

    func setViewedSession(_ target: OpenClawChatSessionTarget?, owner _: UUID) async {
        await self.log.recordViewed(target?.sessionKey)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        await self.log.record("chat.history")
        return OpenClawChatHistoryPayload(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: "off")
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        OpenClawChatSendResponse(runId: idempotencyKey, status: "started")
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func listSessions(limit _: Int?, search _: String?, archived _: Bool) async throws
        -> OpenClawChatSessionsListResponse
    {
        OpenClawChatSessionsListResponse(ts: nil, path: nil, count: 0, defaults: nil, sessions: [])
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { _ in }
    }
}

@MainActor
private final class OpeningGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var entered: CheckedContinuation<Void, Never>?
    private var isEntered = false
    private var isReleased = false

    func wait() async {
        self.isEntered = true
        self.entered?.resume()
        self.entered = nil
        guard !self.isReleased else { return }
        await withCheckedContinuation { self.waiters.append($0) }
    }

    func waitUntilEntered() async {
        guard !self.isEntered else { return }
        await withCheckedContinuation { self.entered = $0 }
    }

    func release() {
        self.isReleased = true
        let waiters = self.waiters
        self.waiters = []
        for waiter in waiters {
            waiter.resume()
        }
    }
}

@Suite(.timeLimit(.minutes(1)))
@MainActor
struct ChatViewModelSessionOpenerTests {
    private static let key = "agent:main:dashboard:side-chat-draft"

    private static func unopenedChat(
        _ recorder: SessionOpenerRecorder,
        outbox: (any OpenClawChatCommandOutbox)? = nil) -> (TestChatTransport, OpenClawChatViewModel)
    {
        let transport = TestChatTransport(
            historyResponses: [],
            requestHistoryHook: { await recorder.recordHistory($0) },
            compactSessionHook: { await recorder.recordCompact($0) })
        let vm = OpenClawChatViewModel(
            sessionKey: Self.key, transport: transport, activeAgentId: "main", outbox: outbox)
        return (transport, vm)
    }

    private static func photo() -> OpenClawPendingAttachment {
        OpenClawPendingAttachment(
            url: nil,
            data: Data([1, 2, 3]),
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            type: "image",
            preview: nil)
    }

    @Test func `a first fork turn with a photo is not a local new command`() async throws {
        let (_, vm) = Self.unopenedChat(SessionOpenerRecorder())
        defer { vm.detachTransport() }
        var turns: [OpenClawChatOpeningTurn] = []
        var local = false
        vm.openNewChatDraft = { _ in
            local = true
            return false
        }
        vm.opensSessionOnFirstSend { turn in
            turns.append(turn)
            return OpenClawChatSendResponse(runId: "server-run", status: "started")
        }
        vm.load()
        vm.input = "/new"
        vm.attachments = [Self.photo()]
        let send = try #require(vm.send())
        await send.value
        #expect(!local)
        #expect(turns.count == 1)
        #expect(turns.first?.message == "/new")
        #expect(turns.first?.attachments.count == 1)
    }

    @Test func `an unopened chat reads nothing until its first send creates the session`() async throws {
        let recorder = SessionOpenerRecorder()
        let (transport, vm) = Self.unopenedChat(recorder)
        defer { vm.detachTransport() }
        var turns: [OpenClawChatOpeningTurn] = []
        vm.opensSessionOnFirstSend { turn in
            turns.append(turn)
            return OpenClawChatSendResponse(runId: "server-run", status: "started")
        }
        vm.load()
        #expect(vm.isAwaitingSessionOpen)
        #expect(!vm.isLoading)
        #expect(!vm.composerCapabilityControlsAvailable)
        #expect(!vm.composerModelMutationAvailable)
        #expect(vm.composerDraftKey == nil)
        #expect(await recorder.historyKeys.isEmpty)

        vm.input = "What changed?"
        vm.attachments = [Self.photo()]
        let send = try #require(vm.send())
        await send.value

        let turn = try #require(turns.first)
        #expect(turns.count == 1)
        #expect(turn.message == "What changed?")
        #expect(turn.attachments.map(\.mimeType) == ["image/jpeg"])
        #expect(await transport.sentMessages().isEmpty)
        #expect(!vm.isAwaitingSessionOpen)
        #expect(vm.input.isEmpty)
        #expect(vm.attachments.isEmpty)
        await vm.bootstrapTask?.value
        #expect(await recorder.historyKeys.contains(Self.key))
    }

    @Test func `the first message is never shown as waiting in the queue`() async throws {
        let (store, _, _) = try makeOutboxStore()
        let (_, vm) = Self.unopenedChat(SessionOpenerRecorder(), outbox: store)
        defer { vm.detachTransport() }
        vm.opensSessionOnFirstSend { turn in
            OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "ok")
        }

        vm.input = "What changed?"
        let send = try #require(vm.send())
        #expect(vm.messages.count == 1)
        #expect(vm.messageQueue.held.isEmpty)
        await send.value
    }

    @Test func `the first send lets go of the keyboard when it is accepted locally`() async throws {
        let recorder = SessionOpenerRecorder()
        let (_, vm) = Self.unopenedChat(recorder)
        defer { vm.detachTransport() }
        var acceptedBeforeCreate: Bool?
        var accepted = false
        vm.opensSessionOnFirstSend { turn in
            acceptedBeforeCreate = accepted
            return OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "ok")
        }

        vm.input = "What changed?"
        let send = try #require(vm.send(queueMode: nil) { accepted = true })
        await send.value

        #expect(acceptedBeforeCreate == true)
    }

    @Test func `a failed create keeps the message and the chat stays unopened`() async throws {
        let recorder = SessionOpenerRecorder()
        let (transport, vm) = Self.unopenedChat(recorder)
        defer { vm.detachTransport() }
        vm.opensSessionOnFirstSend { _ in throw URLError(.notConnectedToInternet) }

        vm.input = "Keep this question"
        let send = try #require(vm.send())
        await send.value

        #expect(vm.input == "Keep this question")
        #expect(vm.isAwaitingSessionOpen)
        // The opener explained the failure; the chat adds no error card whose Refresh has nothing to load.
        #expect(vm.errorText == nil)
        #expect(!vm.messages.contains { $0.role == "user" })
        #expect(await transport.sentMessages().isEmpty)
        #expect(await recorder.historyKeys.isEmpty)
    }

    @Test func `a refused first message comes back in the created chat`() async throws {
        let recorder = SessionOpenerRecorder()
        let (_, vm) = Self.unopenedChat(recorder)
        defer { vm.detachTransport() }
        vm.opensSessionOnFirstSend { _ in throw OpenClawChatOpeningTurnRejected(message: "Model unavailable") }

        vm.input = "Try this"
        let send = try #require(vm.send())
        await send.value

        #expect(vm.input == "Try this")
        #expect(!vm.isAwaitingSessionOpen)
        await vm.bootstrapTask?.value
        #expect(await recorder.historyKeys.contains(Self.key))
    }

    @Test func `an edited retry keeps Stop on the reply the earlier message started`() async throws {
        let gate = OpeningGate()
        let transport = TestChatTransport(historyResponses: [], requestHistoryHook: { _ in await gate.wait() })
        let vm = OpenClawChatViewModel(sessionKey: Self.key, transport: transport, activeAgentId: "main")
        defer {
            gate.release()
            vm.detachTransport()
        }
        vm.opensSessionOnFirstSend { _ in
            throw OpenClawChatOpeningTurnRejected(message: "Started with your earlier message", runID: "server-run")
        }

        vm.input = "Edited question"
        let send = try #require(vm.send())
        await send.value

        #expect(!vm.isAwaitingSessionOpen)
        #expect(vm.input == "Edited question")
        #expect(vm.abortableRunIDs == ["server-run"])
    }

    @Test func `a local command typed first goes out with the create instead of running here`() async throws {
        let recorder = SessionOpenerRecorder()
        let (_, vm) = Self.unopenedChat(recorder)
        defer { vm.detachTransport() }
        var messages: [String] = []
        vm.opensSessionOnFirstSend { turn in
            messages.append(turn.message)
            return OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "ok")
        }

        vm.input = "/compact"
        let send = try #require(vm.send())
        await send.value

        #expect(messages == ["/compact"])
        #expect(await recorder.compactedKeys.isEmpty)
        #expect(vm.input.isEmpty)
    }

    @Test func `connection events read nothing for an unopened chat`() async {
        let recorder = SessionOpenerRecorder()
        let (_, vm) = Self.unopenedChat(recorder)
        defer { vm.detachTransport() }
        vm.opensSessionOnFirstSend { turn in OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "ok") }

        let events: [OpenClawChatTransportEvent] = [.tick, .health(ok: true), .reconnected, .routeChanged, .seqGap]
        for event in events {
            await vm.handleTransportEvent(event)?.value
        }
        await vm.resumeFromForeground().value

        #expect(!vm.healthOK)
        #expect(await recorder.historyKeys.isEmpty)
    }

    @Test func `Stop waits until the Gateway names the opening run`() async throws {
        let recorder = SessionOpenerRecorder()
        let (_, vm) = Self.unopenedChat(recorder)
        defer { vm.detachTransport() }
        let gate = OpeningGate()
        vm.opensSessionOnFirstSend { _ in
            await gate.wait()
            return OpenClawChatSendResponse(runId: "server-run", status: "started")
        }

        vm.input = "Copy takes a while"
        let send = try #require(vm.send())
        await gate.waitUntilEntered()
        #expect(vm.input.isEmpty)
        #expect(vm.pendingRunCount == 0)
        #expect(!vm.hasAbortableRun)
        #expect(!vm.canSend)

        gate.release()
        await send.value
        #expect(!vm.isAwaitingSessionOpen)
    }

    @Test func `Stop targets the opening run while the created chat loads`() async throws {
        let gate = OpeningGate()
        let transport = TestChatTransport(historyResponses: [], requestHistoryHook: { _ in await gate.wait() })
        let vm = OpenClawChatViewModel(sessionKey: Self.key, transport: transport, activeAgentId: "main")
        defer {
            gate.release()
            vm.detachTransport()
        }
        vm.opensSessionOnFirstSend { _ in OpenClawChatSendResponse(runId: "server-run", status: "started") }

        vm.input = "What changed?"
        let send = try #require(vm.send())
        await send.value

        #expect(!vm.isAwaitingSessionOpen)
        #expect(vm.abortableRunIDs == ["server-run"])
        #expect(vm.messages.filter { $0.role == "user" }.count == 1)
    }

    @Test func `the unopened composer picks people from the route-bound directory without presence`() async throws {
        let log = GatewayCallLog()
        let vm = OpenClawChatViewModel(
            sessionKey: Self.key, transport: MentionDirectoryTransport(log: log), activeAgentId: "main")
        defer { vm.detachTransport() }
        var turns: [OpenClawChatOpeningTurn] = []
        vm.opensSessionOnFirstSend { turn in
            turns.append(turn)
            return OpenClawChatSendResponse(runId: "server-run", status: "started")
        }
        let routeRead = vm.sessionPresence.task
        vm.setComposerPresentationActive(true)
        await routeRead?.value
        #expect(vm.gatewayHasMultiplePeople)

        vm.input = "ask @An"
        vm.loadMentionCandidates()
        await vm.sessionPresence.mentionTask?.value
        let ana = try #require(vm.sessionPresence.mentionCandidates.first)
        vm.pickMention(ana)
        vm.input += "about it"
        #expect(await log.methods == ["users.mentionable"])
        #expect(await log.viewedSessions.isEmpty)

        let send = try #require(vm.send())
        await send.value
        let turn = try #require(turns.first)
        #expect(turn.message == "ask @Ana about it")
        #expect(turn.mentions == [OpenClawChatHumanMention(profileId: "ana", start: 4, end: 8)])
    }

    @Test func `a first-send video must fit the request because it isn't uploaded separately`() async throws {
        let vm = OpenClawChatViewModel(sessionKey: Self.key, transport: VideoUploadTransport(), activeAgentId: "main")
        defer { vm.detachTransport() }
        var opened = 0
        vm.opensSessionOnFirstSend { turn in
            opened += 1
            return OpenClawChatSendResponse(runId: turn.idempotencyKey, status: "started")
        }
        vm.attachments = [OpenClawPendingAttachment(
            url: nil,
            data: Data(repeating: 7, count: 256),
            fileName: "clip.mp4",
            mimeType: "video/mp4",
            type: "file",
            preview: nil)]

        let send = try #require(vm.send())
        await send.value

        #expect(opened == 0)
        #expect(vm.attachments.count == 1)
        #expect(vm.isAwaitingSessionOpen)
        #expect(vm.errorText?.contains("Remove it, send, then add it again") == true)
    }
}
