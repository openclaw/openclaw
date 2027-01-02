import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import Synchronization
import Testing
@testable import OpenClaw

@Suite(.testWaitLimit)
@MainActor
struct RootSidebarRosterLoadingTests {
    private struct Request: Decodable, Sendable {
        struct Params: Decodable, Sendable {
            let offset: Int
            let limit: Int
            let agentId: String
            let archived: Bool?
            let search: String?
            let includeDerivedTitles: Bool?
            let ifRowsRevision: String?
            let rowMode: String?
        }

        let id: String
        let method: String
        let params: Params
    }

    private actor Requests {
        var values: [Request] = []
        var methods: [String] = []
        var cronReplies: [String]

        init(cronReplies: [String]) {
            self.cronReplies = cronReplies
        }

        func recordMethod(_ method: String) {
            self.methods.append(method)
        }

        func nextCronReply() -> String {
            self.cronReplies.isEmpty ? "[]" : self.cronReplies.removeFirst()
        }

        func record(_ message: URLSessionWebSocketTask.Message) throws -> Request {
            let data: Data = switch message {
            case let .data(value): value
            case let .string(value): Data(value.utf8)
            @unknown default: throw URLError(.cannotParseResponse)
            }
            let request = try JSONDecoder().decode(Request.self, from: data)
            self.values.append(request)
            return request
        }
    }

    @Test func `sidebar refresh keeps cron attention without requesting the retired overview`() async throws {
        let cron = #"""
        {"jobs":[{
          "id":"briefing","name":"Briefing","enabled":true,"deleteAfterRun":false,
          "createdAtMs":1,"updatedAtMs":1,"configRevision":"test-revision",
          "schedule":{"kind":"every","everyMs":60000},"sessionTarget":"isolated","wakeMode":"now",
          "payload":{"kind":"agentTurn","message":"Briefing"},"state":{},
          "lastRunStatus":"error","nextRunAtMs":1
        }],"hasMore":false}
        """#
        try await self.withGateway(
            reply: { Self.page(offset: $0, total: 1, archived: false) },
            cronReplies: [cron, "[]"])
        {
            appModel, requests in
            let model = RootSidebarModel()
            await model.refresh(appModel: appModel)

            #expect(model.sessionErrorText == nil)
            #expect(model.sessions.map(\.key) == ["agent:alpha:session-0"])
            #expect(model.cronJobs.map(\.id) == ["briefing"])
            #expect(model.failedCronJobCount == 1)
            #expect(model.overdueCronJobCount == 1)
            #expect(await requests.methods.filter { $0 == "cron.list" }.count == 1)
            #expect(await !requests.methods.contains("usage.cost"))

            // An unavailable cron response keeps the last known attention state.
            await model.refresh(appModel: appModel)
            #expect(model.cronJobs.map(\.id) == ["briefing"])
            #expect(model.failedCronJobCount == 1)
            #expect(await requests.methods.filter { $0 == "cron.list" }.count == 2)

            appModel.apply(.dropped, to: .operator, route: nil)
            await model.refresh(appModel: appModel)
            #expect(model.cronJobs.map(\.id) == ["briefing"])
            #expect(await requests.methods.filter { $0 == "cron.list" }.count == 2)
        }
    }

    @Test func newSessionReadsOnlyItsOwnRosterRow() async throws {
        let key = "agent:alpha:session-401"
        let event = Self.createdSessionEvent(401)
        let total = Mutex(401)
        try await self.withGateway(
            reply: { Self.page(offset: $0, total: total.withLock { $0 }, archived: false) },
            searchReply: { _ in Self.page(offset: 0, total: 1, archived: false, start: 401) },
            subscribeEvent: event,
            run: { appModel, requests in
                let model = RootSidebarModel()
                await model.refresh(appModel: appModel)
                try #require(model.sessions.count == 401 && model.isSessionRosterComplete)
                let initial = await requests.values.count
                total.withLock { $0 = 402 }
                let events = Task { await model.observeSessionEvents(appModel: appModel) }
                defer { events.cancel() }
                try await TestWait.observed("new session in sidebar") { model.sessions.contains { $0.key == key } }
                #expect(model.sessions.first { $0.key == key }?.label == "Session 401")
                let reads = await requests.values.dropFirst(initial)
                #expect(reads.map(\.params.limit) == [1])
                #expect(reads.map(\.params.search) == [key])
                #expect(reads.allSatisfy { $0.params.agentId == "alpha" && $0.params.includeDerivedTitles == true })
            })
    }

    @Test func missingRowRequiresCurrentRosterMembership() async throws {
        let requested = AsyncTestGate()
        let release = AsyncTestGate()
        try await self.withGateway(
            reply: { Self.page(offset: $0, total: 1, archived: false) },
            searchReply: { key in
                // The first session was archived before the lookup. The second response is held across a viewer switch.
                if key.hasSuffix(":session-1") { return Self.page(offset: 0, total: 0) }
                requested.open()
                await release.wait()
                return Self.page(offset: 0, total: 1, archived: false, start: 2)
            },
            run: { appModel, requests in
                let model = RootSidebarModel()
                await model.refresh(appModel: appModel)
                try #require(model.sessions.count == 1 && model.isSessionRosterComplete)
                func deliver(_ index: Int) async throws {
                    let frame = try JSONDecoder().decode(
                        EventFrame.self,
                        from: Data(Self.createdSessionEvent(index).utf8))
                    _ = await model.handleSessionEvent(frame, appModel: appModel)
                }
                try await deliver(1)
                #expect(model.sessions.map(\.key) == ["agent:alpha:session-0"])
                let pending = Task { try await deliver(2) }
                defer {
                    release.open()
                    pending.cancel()
                }
                try await requested.wait("second row lookup")
                appModel.apply(.connected(.init(profileID: "other-viewer")), to: .operator, route: nil)
                release.open()
                try await TestWait.value(of: pending, "retired row response")
                #expect(model.sessions.map(\.key) == ["agent:alpha:session-0"])
                #expect(await requests.values.map(\.params.limit) == [200, 1, 1])
            })
    }

    private nonisolated static func createdSessionEvent(_ index: Int) -> String {
        let key = "agent:alpha:session-\(index)"
        return #"""
        {"type":"event","event":"sessions.changed","payload":{"sessionKey":"\#(key)","reason":"create",
        "session":{"key":"\#(key)","sessionId":"id-\#(index)","kind":"direct"}}}
        """#
    }

    @Test(arguments: [false, true])
    func `roster owner decodes all wire pages without changing request scope`(packed: Bool) async throws {
        try await self.withGateway(reply: { offset in
            Self.page(offset: offset, total: 401, packed: packed, includePageCategory: true)
        }) { appModel, requests in
            let roster = try await appModel.loadChatSessionRoster(limit: 200, archived: true)

            #expect(roster.sessions.count == 401)
            #expect(roster.sessions.first?.key == "agent:alpha:session-0")
            #expect(roster.sessions.last?.key == "agent:alpha:session-400")
            #expect(roster.totalCount == 401)
            #expect(roster.isComplete)
            #expect(!roster.isCached)
            #expect(roster.sessions.allSatisfy { $0.agentId == "alpha" && $0.archived == true })
            #expect(roster.sessions[0].category == "Page 0")
            #expect(roster.sessions[200].category == "Page 200")
            #expect(roster.sessions[400].category == "Page 400")
            let captured = await requests.values
            #expect(captured.map(\.params.offset) == [0, 200, 400])
            #expect(captured.allSatisfy {
                $0.method == "sessions.list" && $0.params.limit == 200 &&
                    $0.params.agentId == "alpha" && $0.params.archived == true &&
                    $0.params.includeDerivedTitles == true && $0.params.ifRowsRevision == "" &&
                    $0.params.rowMode == nil
            })
        }
    }

    @Test(arguments: [
        "invalid sessions.list params: at root: unexpected property 'ifRowsRevision'",
        "missing scope: operator.read",
    ])
    func `roster retries only an unsupported shared facts parameter`(message: String) async throws {
        try await self.withGateway(
            reply: { Self.page(offset: $0, total: 2) }, listError: message)
        { appModel, requests in
            if message.contains("unexpected property") {
                let roster = try await appModel.loadChatSessionRoster(limit: 200, archived: true)
                #expect(roster.sessions.count == 2 && roster.isComplete)
                let values = await requests.values
                #expect(values.map(\.params.ifRowsRevision) == ["", nil])
                #expect(values.allSatisfy {
                    $0.params.offset == 0 && $0.params.limit == 200 && $0.params.archived == true &&
                        $0.params.agentId == "alpha" && $0.params.includeDerivedTitles == true &&
                        $0.params.rowMode == nil
                })
            } else {
                await #expect(throws: GatewayResponseError.self) {
                    try await appModel.loadChatSessionRoster(limit: 200, archived: true)
                }
                #expect(await requests.values.count == 1)
            }
        }
    }

    @Test func `roster reload transfers only what changed`() async throws {
        func row(_ index: Int, _ label: String) -> String {
            #"{"key":"agent:alpha:session-\#(index)","kind":"direct","agentId":"alpha","label":"\#(label)"}"#
        }
        func page(_ revision: String, _ rows: [String], total: Int, extra: String = "") -> String {
            #"{"rowsRevision":"\#(revision)","sessions":[\#(rows.joined(separator: ","))],"#
                + #""totalCount":\#(total),"hasMore":false\#(extra)}"#
        }
        let replies = Mutex([
            page("r1", [row(0, "a"), row(1, "b"), row(2, "c")], total: 3),
            page("r1", [], total: 3, extra: #","rowsUnchanged":true"#),
            page("r2", [row(2, "renamed")], total: 2, extra: #","rowsDelta":{"baseRevision":"r1","order":[3,0]}"#),
            page("r9", [], total: 2, extra: #","rowsUnchanged":true"#),
            page("r3", [row(4, "full")], total: 1),
            page("r4", [row(5, "other agent")], total: 1),
            page("r5", [row(6, "other person")], total: 1),
            page("r6", [row(7, "archived")], total: 1),
            page("r7", [row(7, "archived")], total: 1),
        ])
        try await self.withGateway(reply: { _ in replies.withLock { $0.removeFirst() } }) { appModel, requests in
            var labels: [[String?]] = []
            for _ in 0..<4 {
                let roster = try await appModel.loadChatSessionRoster(limit: 200)
                #expect(roster.isComplete && !roster.isCached)
                labels.append(roster.sessions.map(\.label))
                appModel.apply(.dropped, to: .operator, route: nil)
                appModel.apply(.connected(GatewaySessionInfo(profileID: "viewer")), to: .operator, route: nil)
            }
            appModel.selectedAgentId = "beta"
            try await labels.append(appModel.loadChatSessionRoster(limit: 200).sessions.map(\.label))
            appModel.apply(.connected(GatewaySessionInfo(profileID: "someone else")), to: .operator, route: nil)
            try await labels.append(appModel.loadChatSessionRoster(limit: 200).sessions.map(\.label))
            for _ in 0..<2 {
                let archive = try await appModel.loadChatSessionRoster(limit: 200, archived: true)
                #expect(archive.sessions.map(\.label) == ["archived"])
            }

            #expect(labels == [
                ["a", "b", "c"], ["a", "b", "c"], ["renamed", "a"], ["full"], ["other agent"], ["other person"],
            ])
            let revisions = await requests.values.map(\.params.ifRowsRevision)
            #expect(revisions == ["", "delta:r1", "delta:r1", "delta:r2", "", "", "", "", ""])
        }
    }

    @Test(arguments: [0, 200])
    func `malformed wire page throws first or retains earlier decoded rows`(failedOffset: Int) async throws {
        try await self.withGateway(reply: { offset in
            offset == failedOffset ? #"{"sessions":false}"# : Self.page(offset: offset, total: 401)
        }) { appModel, requests in
            if failedOffset == 0 {
                await #expect(throws: DecodingError.self) {
                    try await appModel.loadChatSessionRoster(limit: 200, archived: true)
                }
                #expect(await requests.values.count == 1)
            } else {
                let roster = try await appModel.loadChatSessionRoster(limit: 200, archived: true)
                #expect(roster.sessions.count == 200)
                #expect(roster.sessions.last?.key == "agent:alpha:session-199")
                #expect(roster.totalCount == 401)
                #expect(!roster.isComplete)
                #expect(!roster.isCached)
                #expect(roster.incompleteLoadMessage != nil)
                #expect(await requests.values.count == 2)
            }
        }
    }

    private enum Interruption: CaseIterable, Sendable {
        case agent, gateway, connection, cancellation
    }

    @Test(arguments: Interruption.allCases)
    private func `retired or cancelled roster cannot publish a partial success`(
        interruption: Interruption) async throws
    {
        let secondPageRequested = AsyncTestGate()
        let releaseSecondPage = AsyncTestGate()
        try await self.withGateway(reply: { offset in
            if offset == 200 {
                secondPageRequested.open()
                await releaseSecondPage.wait()
            }
            return Self.page(offset: offset, total: 201)
        }) { appModel, requests in
            let task = Task { try await appModel.loadChatSessionRoster(limit: 200, archived: true) }
            defer {
                task.cancel()
                releaseSecondPage.open()
            }
            try await secondPageRequested.wait("second roster page request")
            switch interruption {
            case .agent: appModel.selectedAgentId = "beta"
            case .gateway: appModel.connectedGatewayID = "manual|other-roster-test|1"
            case .connection: await appModel.operatorSession.disconnect()
            case .cancellation: task.cancel()
            }
            releaseSecondPage.open()

            await #expect(throws: CancellationError.self) {
                try await TestWait.value(of: task, "interrupted roster load")
            }
            #expect(await requests.values.count == 2)
        }
    }

    private nonisolated static func page(
        offset: Int, total: Int, archived: Bool = true, start: Int = 0, packed: Bool = false,
        includePageCategory: Bool = false) -> String
    {
        let end = min(offset + 200, total)
        let category = includePageCategory ? #","category":"Page \#(offset)""# : ""
        let facts = #""agentId":"alpha","archived":\#(archived)\#(category)"#
        let rows = ((start + offset)..<(start + end)).map {
            #"""
            {"key":"agent:alpha:session-\#($0)","kind":"direct",
            "sessionId":"id-\#($0)","label":"Session \#($0)",\#(packed ? "\"sharedFacts\":[0]" : facts)}
            """#
        }.joined(separator: ",")
        let shared = packed ? #","sharedFacts":[{\#(facts)}]"# : ""
        return #"{"sessions":[\#(rows)],"totalCount":\#(total),"nextOffset":\#(end),"hasMore":\#(end < total)\#(shared)}"#
    }

    private func withGateway(
        reply: @escaping @Sendable (Int) async -> String,
        cronReplies: [String] = [],
        searchReply: (@Sendable (String) async -> String)? = nil,
        subscribeEvent: String? = nil,
        listError: String? = nil,
        run: @MainActor (NodeAppModel, Requests) async throws -> Void) async throws
    {
        let requests = Requests(cronReplies: cronReplies)
        let socketSession = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let method = try #require(GatewayWebSocketTestSupport.requestMethod(from: message))
                await requests.recordMethod(method)
                guard method == "sessions.list" else {
                    let id = try #require(GatewayWebSocketTestSupport.requestID(from: message))
                    let payload = if method == "cron.list" {
                        await requests.nextCronReply()
                    } else if method == "usage.cost" {
                        #"{"daily":[],"totals":{"totalCost":1}}"#
                    } else {
                        "[]"
                    }
                    socket.emitReceiveSuccess(.data(Data(
                        #"{"type":"res","id":"\#(id)","ok":true,"payload":\#(payload)}"#.utf8)))
                    if method == "sessions.subscribe", let subscribeEvent {
                        socket.emitReceiveSuccess(.string(subscribeEvent))
                    }
                    return
                }
                let request = try await requests.record(message)
                if let listError, request.params.ifRowsRevision != nil {
                    socket.emitReceiveSuccess(.data(Data(
                        #"{"type":"res","id":"\#(request.id)","ok":false,"error":{"code":"INVALID_REQUEST","message":"\#(listError)"}}"#
                            .utf8)))
                    return
                }
                let payload = if let search = request.params.search, let searchReply {
                    await searchReply(search)
                } else {
                    await reply(request.params.offset)
                }
                socket.emitReceiveSuccess(.data(Data(
                    #"{"type":"res","id":"\#(request.id)","ok":true,"payload":\#(payload)}"#.utf8)))
            })
        })
        let appModel = NodeAppModel()
        appModel.connectedGatewayID = "manual|roster-test|1"
        appModel.gatewayDefaultAgentId = "alpha"
        appModel.selectedAgentId = "alpha"
        let gateway = appModel.operatorSession
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = appModel.connectedGatewayID
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://roster-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            appModel.apply(.connected(GatewaySessionInfo(profileID: "viewer")), to: .operator, route: nil)
            try #require(appModel.chatDeliveryAgentId == "alpha")
            try await run(appModel, requests)
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }
}
