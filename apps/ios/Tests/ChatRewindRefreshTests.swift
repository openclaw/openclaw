import Foundation
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatRewindRefreshTests: XCTestCase {
    private let target = OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "target")

    func testRewindRefreshesOnceRegardlessOfEventOrder() async throws {
        for phase in [Phase.rewind, .history, .branches, .finished, nil] {
            let transport = Transport()
            let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
            defer { model.detachTransport() }
            let event = try change("local")
            var echo: Task<Void, Never>?
            transport.observe = { [weak model] step in
                if step == .history {
                    XCTAssertEqual(model?.input, "returned")
                }
                if step == phase {
                    echo = model?.handleTransportEvent(event)
                }
            }
            await model.rewindToMessage(self.target)
            if phase == .finished {
                echo = model.handleTransportEvent(event)
            }
            await echo?.value
            XCTAssertEqual(transport.requests, [.rewind, .history, .branches], String(describing: phase))
            XCTAssertEqual(model.input, "returned")
            XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "local")
        }
    }

    func testIndependentRewindDuringOrAfterHistoryStillRefreshes() async throws {
        for phase in [Phase.history, .finished] {
            let transport = Transport()
            let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
            defer { model.detachTransport() }
            let remote = try change("other")
            var refresh: Task<Void, Never>?
            transport.observe = { [weak model, weak transport] step in
                if step == .rewind {
                    model?.input = "new draft"
                }
                if step == phase {
                    transport?.revision = "other"
                    refresh = model?.handleTransportEvent(remote)
                }
            }
            await model.rewindToMessage(self.target)
            transport.observe?(.finished)
            await refresh?.value
            XCTAssertEqual(transport.requests.filter { $0 == .history }.count, 2)
            XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "other")
            XCTAssertEqual(model.messages.last?.rawText, "other")
            XCTAssertEqual(model.input, "new draft")
        }
    }

    func testFailedLocalOperationDoesNotConsumeRemoteChange() async throws {
        for failure in [Phase.rewind, .history, .branches] {
            let transport = Transport()
            transport.failure = failure
            let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
            defer { model.detachTransport() }
            let event = try change("local")
            var refresh: Task<Void, Never>?
            transport.observe = { [weak model] step in
                if step == .rewind {
                    refresh = model?.handleTransportEvent(event)
                }
            }
            await model.rewindToMessage(self.target)
            await refresh?.value
            XCTAssertEqual(transport.requests.suffix(2), [.history, .branches])
            XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "local")
            XCTAssertEqual(model.input, failure == .rewind ? "" : "returned")
        }
    }

    func testRewindDoesNotFollowSelectionOrSuppressUnversionedUpdates() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let event = try change("local")
        transport.observe = { [weak model] step in
            if step == .rewind {
                model?.handleTransportEvent(event)
                model?.switchSession(to: "other")
                model?.input = "other draft"
            }
        }
        await model.rewindToMessage(self.target)
        await model.bootstrapTask?.value
        XCTAssertEqual(model.sessionKey, "other")
        XCTAssertEqual(model.input, "other draft")
        XCTAssertNil(model.handleTransportEvent(event))
        let before = transport.requests.count
        await model.handleTransportEvent(.sessionsChanged(.init(sessionKey: "other", reason: "rewind")))?.value
        XCTAssertEqual(Array(transport.requests.dropFirst(before)), [.history, .branches])
    }

    private func change(_ revision: String) throws -> OpenClawChatTransportEvent {
        let row = #"{"key":"main","sessionId":"id","lifecycleRevision":"\#(revision)"}"#
        let json = #"{"sessionKey":"main","reason":"rewind","session":\#(row)}"#
        return try .sessionsChanged(JSONDecoder().decode(OpenClawChatSessionsChangedEvent.self, from: Data(json.utf8)))
    }

    private enum Phase { case rewind, history, branches, finished }

    @MainActor
    private final class Transport: OpenClawChatTransport {
        var requests: [Phase] = []
        var observe: ((Phase) -> Void)?
        var revision = "local"
        var failure: Phase?

        func record(_ step: Phase) throws {
            self.requests.append(step)
            if self.requests.filter({ $0 == step }).count == 1 {
                self.observe?(step)
                if self.failure == step {
                    throw URLError(.timedOut)
                }
            }
        }

        func rewindSession(sessionKey _: String, entryId _: String) async throws -> OpenClawChatRewindResponse {
            try self.record(.rewind)
            return .init(editorText: "returned", editorAttachments: nil)
        }

        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            let row = #"{"key":"\#(sessionKey)","sessionId":"id","lifecycleRevision":"\#(revision)"}"#
            let message = #"{"role":"assistant","content":[{"type":"text","text":"\#(self.revision)"}]}"#
            let json = #"""
            {"sessionKey":"\#(sessionKey)","sessionId":"id","messages":[\#(message)],"sessionInfo":\#(row)}
            """#
            try record(.history)
            return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(json.utf8))
        }

        func listSessionBranches(
            sessionKey _: String,
            agentID _: String?) async throws -> OpenClawChatSessionBranchesResponse
        {
            try self.record(.branches)
            return .init(branches: [.init(
                leafEntryId: self.revision, headline: "Current", messageCount: 1, updatedAt: nil, active: true)])
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey _: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            throw URLError(.unsupportedURL)
        }

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            true
        }

        nonisolated func events() -> AsyncStream<OpenClawChatTransportEvent> {
            .init { $0.finish() }
        }
    }
}
