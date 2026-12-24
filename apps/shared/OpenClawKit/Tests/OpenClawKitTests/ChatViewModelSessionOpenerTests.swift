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

@Suite(.timeLimit(.minutes(1)))
@MainActor
struct ChatViewModelSessionOpenerTests {
    private static let key = "agent:main:dashboard:side-chat-draft"

    private static func unopenedChat(_ recorder: SessionOpenerRecorder) -> (TestChatTransport, OpenClawChatViewModel) {
        let transport = TestChatTransport(
            historyResponses: [],
            requestHistoryHook: { await recorder.recordHistory($0) },
            compactSessionHook: { await recorder.recordCompact($0) })
        let vm = OpenClawChatViewModel(sessionKey: Self.key, transport: transport, activeAgentId: "main")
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
    }
}
