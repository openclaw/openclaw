import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatOpenRowRefreshTests {
    private nonisolated static let open = "agent:main:open"
    private nonisolated static let other = "agent:main:other"

    private actor Gateway {
        private(set) var requests: [String] = []
        private var rows: [OpenClawChatSessionEntry]
        var isLongReadOffline = false
        private var holdsHistory = false
        private var heldHistory: [CheckedContinuation<Void, Never>] = []

        init(rows: [OpenClawChatSessionEntry]) {
            self.rows = rows
        }

        func replace(_ rows: [OpenClawChatSessionEntry]) {
            self.rows = rows
        }

        func holdHistory(_ holds: Bool) {
            self.holdsHistory = holds
            guard !holds else { return }
            self.heldHistory.forEach { $0.resume() }
            self.heldHistory = []
        }

        func waitForHistory() async {
            guard self.holdsHistory else { return }
            await withCheckedContinuation { self.heldHistory.append($0) }
        }

        func setLongReadOffline(_ offline: Bool) {
            self.isLongReadOffline = offline
        }

        func list(limit: Int?, search: String?) throws -> OpenClawChatSessionsListResponse {
            self.requests.append("\(limit ?? 0) \(search ?? "all")")
            if self.isLongReadOffline, limit == 200 { throw URLError(.notConnectedToInternet) }
            let matches = self.rows.filter { search == nil || $0.key.contains(search ?? "") }
            let defaults = try JSONDecoder().decode(
                OpenClawChatSessionsDefaults.self,
                from: Data(#"{"modelProvider":"fixture","model":"atlas"}"#.utf8))
            return .init(
                ts: 1,
                path: nil,
                count: nil,
                hasMore: matches.count > limit ?? matches.count,
                defaults: defaults,
                sessions: Array(matches.prefix(limit ?? matches.count)))
        }
    }

    private actor OfflineRoster: OpenClawChatTranscriptCache {
        private(set) var writes: [[String]] = []

        func loadSessions() async -> [OpenClawChatSessionEntry] {
            []
        }

        func loadTranscript(sessionKey _: String) async -> [OpenClawChatMessage] {
            []
        }

        func storeSessions(_ sessions: [OpenClawChatSessionEntry]) async {
            self.writes.append(sessions.map(\.key))
        }

        func storeSessions(_ sessions: [OpenClawChatSessionEntry], agentID _: String?) async {
            await self.storeSessions(sessions)
        }

        func storeCanonicalTranscript(
            sessionKey _: String,
            agentID _: String?,
            messages _: [OpenClawChatMessage],
            canonicalMessageIdempotencyKeys _: Set<String>) async
        {}
    }

    private struct Transport: OpenClawChatTransport {
        let gateway: Gateway
        var showsReactions = false

        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            await self.gateway.waitForHistory()
            return try JSONDecoder().decode(
                OpenClawChatHistoryPayload.self,
                from: Data(#"{"sessionKey":"\#(sessionKey)","sessionId":"session","messages":[]}"#.utf8))
        }

        func acquireReactionsRouteLease() async -> OpenClawChatReactionsRouteLease? {
            guard self.showsReactions else { return nil }
            return .init(
                routeID: UUID(),
                access: .init(role: nil, scopes: [], sessionCap: nil, methods: []),
                isCurrent: { true },
                list: { _, _ in throw CancellationError() },
                set: { _, _, _, _, _ in throw CancellationError() })
        }

        func listSessions(
            limit: Int?,
            search: String?,
            archived _: Bool,
            agentID _: String?) async throws -> OpenClawChatSessionsListResponse
        {
            try await self.gateway.list(limit: limit, search: search)
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            .init(runId: idempotencyKey, status: "started")
        }

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            true
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }

    private static func row(
        _ key: String,
        model: String,
        updatedAt: Double = 1,
        pinned: Bool = false) throws -> OpenClawChatSessionEntry
    {
        try JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data(#"{"key":"\#(key)","model":"\#(model)","updatedAt":\#(updatedAt),"pinned":\#(pinned)}"#.utf8))
    }

    private func model(
        _ rows: [OpenClawChatSessionEntry],
        cache: OfflineRoster? = nil,
        showsReactions: Bool = false) -> (OpenClawChatViewModel, Gateway)
    {
        let gateway = Gateway(rows: rows)
        return (
            OpenClawChatViewModel(
                sessionKey: Self.open,
                transport: Transport(gateway: gateway, showsReactions: showsReactions),
                transcriptCache: cache),
            gateway)
    }

    @Test func `after one whole list a refresh reads only the open chat`() async throws {
        let (model, gateway) = try self.model([
            Self.row(Self.open, model: "old"),
            Self.row(Self.other, model: "kept"),
        ])
        await model.fetchSessions(limit: 50, openChatOnly: true)
        try await gateway.replace([Self.row(Self.other, model: "unread"), Self.row(Self.open, model: "new")])
        await model.fetchSessions(limit: 50, openChatOnly: true)

        #expect(await gateway.requests == ["50 all", "5 \(Self.open)"])
        #expect(model.sessions.first { $0.key == Self.open }?.model == "new")
        #expect(model.sessions.first { $0.key == Self.other }?.model == "kept")

        model.invalidateSessionMetadataReadiness()
        await model.fetchSessions(limit: 50, openChatOnly: true)
        #expect(await gateway.requests.last == "5 \(Self.open)")
        #expect(model.hasCurrentSessionMetadata)
        #expect(model.sessionDefaults?.model == "atlas")
    }

    @Test func `reading one chat leaves the offline list alone`() async throws {
        let cache = OfflineRoster()
        let (model, gateway) = try self.model(
            [Self.row(Self.open, model: "atlas"), Self.row(Self.other, model: "atlas")],
            cache: cache)
        await model.fetchSessions(limit: 50, openChatOnly: true)
        try await gateway.replace([Self.row(Self.open, model: "new")])
        await model.fetchSessions(limit: 50, openChatOnly: true)
        await model.pendingCacheWriteTask?.value

        #expect(await gateway.requests == ["50 all", "5 \(Self.open)"])
        #expect(await cache.writes.map(\.count) == [2])
    }

    @Test func `a reply that ends in another chat reads only the open chat`() async throws {
        let (model, gateway) = try self.model([
            Self.row(Self.open, model: "atlas"),
            Self.row(Self.other, model: "atlas"),
        ])
        await model.fetchSessions(limit: 50)
        await model.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: Self.other, reason: "lifecycle", phase: "end", runId: "run")))?.value

        #expect(await gateway.requests == ["50 all", "5 \(Self.open)"])
    }

    @Test(arguments: [
        ("", false),
        (#","parentSessionKey":"\#(open)""#, true),
        (#","spawnedBy":"\#(open)""#, true),
        (#","parentSessionKey":"\#(open)","createdSurface":"side-chat""#, false),
    ])
    func `a reply in another chat reads the open chat only for a helper`(
        fields: String, isHelper: Bool) async throws
    {
        let (model, gateway) = try self.model([
            Self.row(Self.open, model: "atlas"),
            Self.row(Self.other, model: "atlas"),
        ])
        await model.fetchSessions(limit: 50)
        let helpers = model.activityChildrenRequest
        for (phase, updatedAt) in [("start", 2.0), ("end", 3.0)] {
            let changed = try JSONDecoder().decode(
                OpenClawChatSessionEntry.self,
                from: Data(#"{"key":"\#(Self.other)","model":"atlas","updatedAt":\#(updatedAt)\#(fields)}"#.utf8))
            await model.handleTransportEvent(.sessionsChanged(.init(
                sessionKey: Self.other, reason: "lifecycle", phase: phase, runId: "run", session: changed)))?.value
            #expect(model.sessions.first { $0.key == Self.other }?.updatedAt == updatedAt)
        }

        let read = "5 \(Self.open)"
        #expect(await gateway.requests == ["50 all"] + (isHelper ? [read, read] : []))
        #expect((model.activityChildrenRequest != helpers) == isHelper)
    }

    @Test(arguments: [
        (other, #""kind":"direct","sessionId":"s","label":"Renamed""#, "null", false),
        (other, #""kind":"direct","sessionId":"s","archived":true"#, "null", true),
        (other, #""label":"Renamed""#, "null", true),
        (other, #""kind":"direct","sessionId":"s""#, #""\#(other)""#, true),
        ("agent:main:unlisted", #""kind":"direct","sessionId":"s""#, "null", true),
    ])
    func `a change to another chat reads the list only when its row is not the whole change`(
        key: String, fields: String, parentOfOpen: String, readsList: Bool) async throws
    {
        let (model, gateway) = try self.model([
            JSONDecoder().decode(
                OpenClawChatSessionEntry.self,
                from: Data(#"{"key":"\#(Self.open)","model":"atlas","parentSessionKey":\#(parentOfOpen)}"#.utf8)),
            Self.row(Self.other, model: "atlas"),
        ])
        await model.fetchSessions(limit: 50)
        let changed = try JSONDecoder().decode(
            OpenClawChatSessionEntry.self,
            from: Data(#"{"key":"\#(key)","updatedAt":2,"model":"atlas",\#(fields)}"#.utf8))
        await model.handleTransportEvent(.sessionsChanged(.init(
            sessionKey: key, reason: "patch", session: changed)))?.value
        for _ in 0..<10000 where await gateway.requests.count < 2 {
            await Task.yield()
        }

        #expect(await gateway.requests == ["50 all"] + (readsList ? ["50 all"] : []))
        if !readsList { #expect(model.sessions.first { $0.key == key }?.label == "Renamed") }
    }

    @Test func `a change to the open chat reads only that chat`() async throws {
        let (model, gateway) = try self.model([
            Self.row(Self.open, model: "atlas"),
            Self.row(Self.other, model: "atlas"),
        ])
        await model.fetchSessions(limit: 50)
        await model.handleTransportEvent(.sessionsChanged(.init(sessionKey: Self.open, reason: "patch")))?.value
        for _ in 0..<10000 where await gateway.requests.count < 2 {
            await Task.yield()
        }

        #expect(await gateway.requests == ["50 all", "5 \(Self.open)"])
    }

    @Test func `a new connection reads the whole list and drops chats that are gone`() async throws {
        let (model, gateway) = try self.model([
            Self.row(Self.open, model: "atlas"),
            Self.row(Self.other, model: "atlas"),
        ])
        await model.fetchSessions(limit: 50, openChatOnly: true)
        try await gateway.replace([Self.row(Self.open, model: "atlas")])
        model.applyTransportHealth(false)
        await model.fetchSessions(limit: 50, openChatOnly: true)

        #expect(await gateway.requests == ["50 all", "50 all"])
        #expect(model.sessions.map(\.key) == [Self.open])

        try await gateway.replace([Self.row(Self.open, model: "atlas"), Self.row(Self.other, model: "atlas")])
        await model.handleTransportEvent(.seqGap)?.value
        for _ in 0..<10000 where model.sessions.count < 2 {
            await Task.yield()
        }
        #expect(await gateway.requests.dropFirst(2).first == "50 all")
        #expect(Set(model.sessions.map(\.key)) == [Self.open, Self.other])
    }

    private func reconnectAfterReactions(_ model: OpenClawChatViewModel, _ gateway: Gateway) async throws {
        await gateway.holdHistory(true)
        let recovery = try #require(model.handleTransportEvent(.reconnected))
        await model.reactionState.refreshTask?.value
        await gateway.holdHistory(false)
        await recovery.value
    }

    @Test func `reactions after a new connection keep an older open chat without a longer list`() async throws {
        let newer = try (0..<60).map { try Self.row("agent:main:newer-\($0)", model: "atlas", updatedAt: 9) }
        let (model, gateway) = try self.model(
            newer + [Self.row(Self.open, model: "atlas")], showsReactions: true)
        #expect(await model.refreshHistoryAfterRun().applied)
        model.applyTransportHealth(true)
        await model.reactionState.refreshTask?.value
        await model.fetchSessions(limit: nil)
        let before = await gateway.requests.count

        try await self.reconnectAfterReactions(model, gateway)

        #expect(await Array(gateway.requests.dropFirst(before)) == ["50 all", "5 \(Self.open)"])
        #expect(model.currentSessionEntry()?.key == Self.open)
        #expect(model.sessions.count == 51)

        try await gateway.replace(newer + (0..<5).map { try Self.row("\(Self.open)-\($0)", model: "similar") }
            + [Self.row(Self.open, model: "atlas")])
        let second = await gateway.requests.count
        try await self.reconnectAfterReactions(model, gateway)
        #expect(await Array(gateway.requests.dropFirst(second)) == ["50 all", "5 \(Self.open)", "200 all"])
        #expect(model.currentSessionEntry()?.key == Self.open)
    }

    @Test(arguments: [false, true])
    func `a cut-off list after a new connection leaves the newest chats offline`(showsReactions: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "offline-list")
        let pins = try (0..<60).map {
            try Self.row("agent:main:pin-\($0)", model: "atlas", updatedAt: 9, pinned: true)
        }
        let oldPins = Array(pins.prefix(10))
        let recent = try (0..<100).map {
            try Self.row("agent:main:recent-\($0)", model: "atlas", updatedAt: 1000 - Double($0))
        }
        let open = try Self.row(Self.open, model: "atlas", updatedAt: 2000)
        let gateway = Gateway(rows: oldPins + [open] + recent)
        let model = OpenClawChatViewModel(
            sessionKey: Self.open,
            transport: Transport(gateway: gateway, showsReactions: showsReactions),
            transcriptCache: store)
        defer { model.detachTransport() }
        func offline() async -> Set<String> {
            await model.pendingCacheWriteTask?.value
            return await Set(store.loadSessions(agentID: model.currentSessionSnapshot().deliveryAgentID).map(\.key))
        }
        func reconnect() async {
            await model.handleTransportEvent(.reconnected)?.value
            await model.reactionState.refreshTask?.value
        }
        #expect(await model.refreshHistoryAfterRun().applied)
        model.applyTransportHealth(true)
        await model.reactionState.refreshTask?.value
        await model.fetchSessions(limit: 50)
        #expect(await offline() == Set([Self.open] + recent.prefix(49).map(\.key)))

        let added = try Self.row("agent:main:added", model: "atlas", updatedAt: 1500)
        let archived = Set([recent[0].key, recent[45].key])
        let active = recent.filter { !archived.contains($0.key) }
        await gateway.replace(oldPins + [open, added] + active)
        await reconnect()
        let newest = Set([Self.open, added.key] + active.prefix(48).map(\.key))
        #expect(await offline() == newest)

        try await model.handleTransportEvent(.sessionsChanged(OpenClawChatSessionsChangedEvent(
            sessionKey: Self.open,
            reason: "lifecycle",
            phase: "start",
            runId: "reply",
            session: Self.row(Self.open, model: "atlas", updatedAt: 3000))))?.value
        #expect(await offline() == newest)

        await gateway.replace(pins + [open, added] + active)
        await reconnect()
        #expect(await offline() == newest)

        await gateway.setLongReadOffline(true)
        await gateway.replace(oldPins + [open, added] + active)
        await reconnect()
        #expect(await offline() == newest)

        await gateway.setLongReadOffline(false)
        let similar = try (0..<6).map { try Self.row("\(Self.open)-\($0)", model: "similar") }
        await gateway.replace(oldPins + [open, added] + active + similar)
        await reconnect()
        let searches = await gateway.requests.count
        await model.fetchSessions(limit: 50, openChatOnly: true)
        #expect(await Array(gateway.requests.dropFirst(searches)) == ["5 \(Self.open)"])

        await gateway.replace([open, added])
        await reconnect()
        #expect(await offline() == [Self.open, added.key])

        let agentID = try #require(model.currentSessionSnapshot().deliveryAgentID)
        await store.storeSidebarSessions(
            [open], agentID: agentID, roster: .init(profileID: "profile", credentialBinding: "binding", pinKeys: []))
        await gateway.replace(oldPins + [open, added] + active)
        let before = await gateway.requests.count
        await reconnect()
        #expect(await !gateway.requests.dropFirst(before).contains("200 all"))
    }

    @Test func `similar keys that crowd out the open chat fall back to the whole list`() async throws {
        let (model, gateway) = try self.model([Self.row(Self.open, model: "old")])
        await model.fetchSessions(limit: 50, openChatOnly: true)
        try await gateway.replace((0..<5).map { try Self.row("\(Self.open)-\($0)", model: "similar") }
            + [Self.row(Self.open, model: "new")])
        await model.fetchSessions(limit: 50, openChatOnly: true)

        #expect(await gateway.requests == ["50 all", "5 \(Self.open)", "50 all"])
        #expect(model.sessions.first { $0.key == Self.open }?.model == "new")
    }
}
