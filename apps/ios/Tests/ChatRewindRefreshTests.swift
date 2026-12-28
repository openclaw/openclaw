import Foundation
import GRDB
import SwiftUI
import Testing
import XCTest
@testable import OpenClawChatUI

@MainActor
final class ChatRewindRefreshTests: XCTestCase {
    private let target = OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "target")

    func testRewindRevisionStaysOutOfOfflineSessionRows() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let baseline = #"{"key":"agent:main:thread","agentId":"main","sessionId":"id","label":"Thread"}"#
        let original = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(baseline.utf8))
        var live = original
        live.lifecycleRevision = "cut"
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        await databases.store(gatewayID: "gateway").storeSessions([live], agentID: "main")
        let stored = try await databases.cacheQueue.read { db in
            try String.fetchOne(db, sql: "SELECT payload_json FROM cached_agent_sessions")
        }
        let payload = try XCTUnwrap(stored)
        XCTAssertEqual(
            try JSONSerialization.jsonObject(with: Data(payload.utf8)) as? NSDictionary,
            try JSONSerialization.jsonObject(with: Data(baseline.utf8)) as? NSDictionary)
        try databases.close()
        let reopened = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? reopened.close() }
        let rows = await reopened.store(gatewayID: "gateway").loadSessions(agentID: "main")
        XCTAssertEqual(rows, [original])
        XCTAssertEqual(live.lifecycleRevision, "cut")
    }

    func testOnlyAnAppliedRewindClosesTheOpenArtifact() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let stage = OpenClawChatArtifactStage()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(
            rootView: OpenClawChatView(viewModel: model, loadsOnAppear: false, showsComposer: false)
                .environment(\.openClawChatArtifactStage, stage))
        window.isHidden = false
        window.layoutIfNeeded()
        defer { window.isHidden = true }
        func open() {
            stage.present(ChatArtifact(title: nil, content: .reader(ChatBlockReader())))
        }

        open()
        transport.rejectTarget = "older"
        await model.rewindToMessage(
            OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "older"))
        model.invalidateHistoryCursor(replacingCanonicalHistory: true)
        _ = await model.refreshHistoryAfterRun(historyRequest: model.beginHistoryRequest())
        XCTAssertEqual(transport.targets, ["older"])
        XCTAssertEqual(transport.requests, [.history])
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(stage.isPresented)

        await model.rewindToMessage(self.target)
        try await TestWait.state("rewind closed the artifact") { !stage.isPresented }
        open()
        try await model.handleTransportEvent(self.change("other"))?.value
        try await TestWait.state("another client's rewind closed the artifact") { !stage.isPresented }
    }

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

    func testSecondConfirmedRewindWhileListingBranchesStillReachesGateway() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let older = OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "older")
        transport.beforeFirstBranchResponse = { [weak model, weak transport] in
            transport?.revision = "second"
            await model?.rewindToMessage(older)
        }
        await model.rewindToMessage(self.target)
        try await model.handleTransportEvent(self.change("second"))?.value
        XCTAssertEqual(transport.requests, [.rewind, .history, .branches, .rewind, .history, .branches])
        XCTAssertEqual(transport.targets, ["target", "older"])
        XCTAssertEqual(model.messages.last?.rawText, "second")
        XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "second")
    }

    func testLaterRewindEchoAfterEarlierBranchListSettlesDoesNotReadAgain() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let older = OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "older")
        let started = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        var second: Task<Void, Never>?
        let firstEcho = try self.change("local")
        transport.beforeFirstBranchResponse = { [weak transport] in
            model.handleTransportEvent(firstEcho)
            transport?.revision = "second"
            transport?.beforeRewind = {
                started.continuation.finish()
                for await _ in release.stream {}
            }
            second = Task { await model.rewindToMessage(older) }
            for await _ in started.stream {}
        }
        await model.rewindToMessage(self.target)
        release.continuation.finish()
        await second?.value
        let settled = transport.requests
        try await model.handleTransportEvent(self.change("second"))?.value
        XCTAssertEqual(transport.targets, ["target", "older"])
        XCTAssertEqual(transport.requests, settled)
        XCTAssertEqual(transport.requests.filter { $0 == .history }.count, 2)
        XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "second")
    }

    func testRejectedSecondRewindDoesNotRetireTheFirstRequest() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let older = OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "older")
        let echo = try self.change("local")
        transport.rejectTarget = "older"
        transport.beforeRewind = { [weak model, weak transport] in
            transport?.beforeRewind = nil
            await model?.rewindToMessage(older)
            model?.handleTransportEvent(echo)
        }
        await model.rewindToMessage(self.target)
        XCTAssertEqual(transport.targets, ["target", "older"])
        XCTAssertEqual(transport.requests.filter { $0 == .branches }.count, 1)
        XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "local")
    }

    func testRejectedLocalRewindDoesNotInterruptEarlierRemoteRewind() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let target = self.target
        transport.revision = "remote"
        transport.rejectTarget = "target"
        transport.beforeNextHistory = { [weak model] in await model?.rewindToMessage(target) }
        try await model.handleTransportEvent(self.change("remote"))?.value
        XCTAssertEqual(transport.targets, ["target"])
        XCTAssertEqual(model.messages.last?.rawText, "remote")
        XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "remote")
        XCTAssertEqual(transport.requests.filter { $0 == .branches }.count, 1)
    }

    func testRejectedRewindCannotDiscardAnInterruptedRemoteRead() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let older = OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "older")
        let remote = try self.change("remote")
        transport.rejectTarget = "older"
        transport.observe = { [weak transport, weak model] step in
            if step == .branches {
                transport?.revision = "remote"
                model?.handleTransportEvent(remote)
                transport?.beforeNextHistory = { [weak model] in await model?.rewindToMessage(older) }
            }
        }
        await model.rewindToMessage(self.target)
        XCTAssertEqual(transport.targets, ["target", "older"])
        XCTAssertEqual(model.messages.last?.rawText, "remote")
        XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "remote")
        XCTAssertEqual(transport.requests.filter { $0 == .branches }.count, 2)
    }

    func testForegroundReadCannotConfirmFailedRewind() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let remote = try self.change("other")
        transport.revision = "other"
        let older = OpenClawChatMessage(role: "user", content: [], timestamp: nil, transcriptMessageID: "older")
        transport.rejectTarget = "older"
        transport.beforeRewind = { [weak model] in
            model?.handleTransportEvent(remote)
            await model?.resumeFromForeground().value
            await model?.rewindToMessage(older)
        }
        transport.failure = .rewind
        await model.rewindToMessage(self.target)
        XCTAssertEqual(model.messages.last?.rawText, "other")
        XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "other")
        XCTAssertEqual(transport.requests.last, .branches)
    }

    func testRewindToEmptyHistoryDoesNotRepeatBranchRead() async throws {
        let transport = Transport()
        transport.emptyPath = true
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let event = try self.change("local")
        transport.observe = { [weak model] step in
            if step == .history { model?.handleTransportEvent(event) }
        }
        await model.rewindToMessage(self.target)
        XCTAssertEqual(transport.requests, [.rewind, .history, .branches])
        XCTAssertTrue(model.messages.isEmpty)
        XCTAssertEqual(model.sessionBranches.map(\.active), [false])
        XCTAssertEqual(model.input, "returned")
    }

    func testEmptyPathReplacesPreviousBranchesAfterReadRecoveryAndRemoteRewind() async throws {
        for remote in [false, true] {
            let transport = Transport()
            let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
            defer { model.detachTransport() }
            model.sessionBranches = [.init(
                leafEntryId: "old", headline: "Previous", messageCount: 2, updatedAt: nil, active: true)]
            transport.emptyPath = true
            let event = try self.change("local")
            if remote {
                let unsent = OpenClawChatMessage(
                    role: "user",
                    content: [.init(type: "text", text: "Unsent")],
                    timestamp: nil)
                model.messages = [unsent]
                model.outboxCommandIDsByMessageID[unsent.id] = "queued"
                await model.handleTransportEvent(event)?.value
                XCTAssertEqual(model.messages.map(\.id), [unsent.id])
                XCTAssertEqual(transport.requests, [.history, .branches])
            } else {
                transport.failure = .branches
                transport.observe = { [weak model] step in
                    if step == .history { model?.handleTransportEvent(event) }
                }
                await model.rewindToMessage(self.target)
                XCTAssertEqual(transport.requests, [.rewind, .history, .branches, .history, .branches])
            }
            XCTAssertEqual(model.sessionBranches.map(\.active), [false])
            XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "local")
        }
    }

    func testSupersededBranchListDoesNotConsumeTheRewindEcho() async throws {
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        defer { model.detachTransport() }
        let echo = try self.change("local")
        model.sessionBranches = [.init(
            leafEntryId: "old", headline: "Old", messageCount: 2, updatedAt: nil, active: true)]
        transport.beforeFirstBranchResponse = { [weak model, weak transport] in
            model?.handleTransportEvent(echo)
            transport?.failNextListing = true
            _ = await model?.refreshSessionBranches()
        }
        await model.rewindToMessage(self.target)
        XCTAssertEqual(model.sessionBranches.first?.leafEntryId, "local")
    }

    func testPagingResetDuringRewindSettlesTheOutboxWithoutAnEcho() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "gateway")
        let transport = Transport()
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport, outbox: store)
        defer { model.detachTransport() }
        model.hasRestoredOutboxMessages = true
        model.sessionBranches = [.init(
            leafEntryId: "old", headline: "Previous", messageCount: 2, updatedAt: nil, active: true)]
        transport.includePreviousBranch = true
        model.historyOlderCursor = "old-page"
        transport.beforeNextHistory = { [weak model] in _ = await model?.loadOlderHistory() }
        await model.rewindToMessage(self.target)
        XCTAssertEqual(transport.pageCursors, ["old-page"])
        let state = await store.branchState(for: .init(sessionKey: "main", agentID: nil))
        XCTAssertNil(try XCTUnwrap(state).switchPendingSince)
        XCTAssertEqual(state?.lastActiveLeafEntryID, "local")
        XCTAssertEqual(model.sessionBranches.map(\.leafEntryId), ["local", "old"])
        XCTAssertEqual(model.sessionBranches.map(\.active), [true, false])
        XCTAssertEqual(transport.requests.filter { $0 == .branches }.count, 1)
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
        var beforeRewind: (() async -> Void)?
        var beforeFirstBranchResponse: (() async -> Void)?
        var targets: [String] = []
        var rejectTarget: String?
        var beforeNextHistory: (() async -> Void)?
        var emptyPath = false
        var pageCursors: [String] = []
        var failNextListing = false
        var includePreviousBranch = false

        func record(_ step: Phase) throws {
            self.requests.append(step)
            if self.requests.filter({ $0 == step }).count == 1 {
                self.observe?(step)
                if self.failure == step {
                    throw URLError(.timedOut)
                }
            }
        }

        func rewindSession(sessionKey _: String, entryId: String) async throws -> OpenClawChatRewindResponse {
            self.targets.append(entryId)
            if entryId == self.rejectTarget { throw URLError(.badServerResponse) }
            await self.beforeRewind?()
            try self.record(.rewind)
            return .init(editorText: "returned", editorAttachments: nil)
        }

        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            let row = #"{"key":"\#(sessionKey)","sessionId":"id","lifecycleRevision":"\#(revision)"}"#
            let message = self.emptyPath ? "" : #"{"role":"assistant","content":[{"type":"text","text":"\#(self.revision)"}]}"#
            let json = #"""
            {"sessionKey":"\#(sessionKey)","sessionId":"id","messages":[\#(message)],"sessionInfo":\#(row)}
            """#
            try record(.history)
            if let beforeNextHistory = self.beforeNextHistory {
                self.beforeNextHistory = nil
                await beforeNextHistory()
            }
            return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(json.utf8))
        }

        func requestHistory(sessionKey: String, cursor: String) async throws -> OpenClawChatHistoryPayload {
            self.pageCursors.append(cursor)
            return .init(sessionKey: sessionKey, sessionId: "id", messages: [], thinkingLevel: nil, windowReset: true)
        }

        func listSessionBranches(
            sessionKey _: String,
            agentID _: String?) async throws -> OpenClawChatSessionBranchesResponse
        {
            let leaf = self.revision
            try self.record(.branches)
            if self.failNextListing {
                self.failNextListing = false
                throw URLError(.timedOut)
            }
            if let beforeFirstBranchResponse = self.beforeFirstBranchResponse {
                self.beforeFirstBranchResponse = nil
                await beforeFirstBranchResponse()
            }
            var branches = [OpenClawChatSessionBranch(
                leafEntryId: leaf, headline: "Current", messageCount: 1, updatedAt: nil,
                active: !self.emptyPath)]
            if self.includePreviousBranch {
                branches.append(.init(
                    leafEntryId: "old",
                    headline: "Previous",
                    messageCount: 2,
                    updatedAt: nil,
                    active: false))
            }
            return .init(branches: branches)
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
