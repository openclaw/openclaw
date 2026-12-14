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
            struct Relation: Decodable, Sendable {
                let profileId: String
                let relationship: String
            }

            let agentId: String?
            let profileRelation: Relation?
            let sortBy: String?
            let excludeSubagents: Bool?
            let configuredAgentsOnly: Bool?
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

    @Test func `personal roster scopes every page and opens the selected bot`() async throws {
        try await self.withGateway(
            reply: { offset in
                offset == 0
                    ? #"{"sessions":[{"key":"agent:beta:design"}],"hasMore":true,"nextOffset":1}"#
                    : #"{"sessions":[{"key":"agent:alpha:design"}],"hasMore":false}"#
            },
            run: { appModel, requests in
                appModel.apply(.connected(.init()), to: .operator, route: nil)
                await #expect(throws: URLError.self) { try await appModel.loadMyChatSessionRoster() }
                #expect(await requests.values.isEmpty)

                appModel.apply(.connected(.init(profileID: "viewer")), to: .operator, route: nil)
                let roster = try await appModel.loadMyChatSessionRoster()
                #expect(roster.sessions.map(\.key) == ["agent:beta:design", "agent:alpha:design"])
                #expect(appModel.chatDeliveryAgentId == "alpha")
                let pages = await requests.values
                #expect(pages.map(\.params.offset) == [0, 1])
                #expect(pages.allSatisfy {
                    $0.params.agentId == nil && $0.params.archived != true && $0.params.sortBy == "activity" &&
                        $0.params.excludeSubagents == true && $0.params.configuredAgentsOnly == true &&
                        $0.params.profileRelation?.relationship == "owned" &&
                        $0.params.profileRelation?.profileId == "viewer"
                })

                let selected = try #require(roster.sessions.first)
                appModel.selectPersonalSession(selected) { appModel.openChat(sessionKey: $0.key, preview: $0) }
                #expect(appModel.selectedAgentId == "beta")
                #expect(appModel.chatSessionKey == selected.key)
                #expect(appModel.chatDeliveryAgentId == "beta")
            })
    }

    @Test func `personal rename does not reload three pages or admit an unowned row`() async throws {
        try await self.withGateway(
            reply: { Self.page(offset: $0, total: 401, archived: false) },
            searchReply: { key in
                if key == "agent:beta:design" {
                    return #"""
                    {"sessions":[{"key":"agent:beta:design-review"},{"key":"agent:beta:design"}],
                     "totalCount":2,"hasMore":false}
                    """#
                }
                return Self.page(offset: 0, total: 0)
            },
            run: { appModel, requests in
                let model = RootSidebarModel()
                try await model.applyRoster(appModel.loadMyChatSessionRoster())
                let key = "agent:alpha:session-400"
                let patch = #"""
                {"sessionKey":"agent:alpha:session-400","reason":"patch","session":{
                  "key":"agent:alpha:session-400","kind":"direct","sessionId":"id-400",
                  "label":"Renamed","lastActivityAt":99}}
                """#
                let change = try JSONDecoder().decode(OpenClawChatSessionsChangedEvent.self, from: Data(patch.utf8))
                #expect(await model.applyPersonalChange(change, appModel: appModel))
                #expect(model.sessions.first?.key == key)
                #expect(model.sessions.first?.label == "Renamed")
                #expect(model.sessions.count == 401)
                #expect(await requests.values.map(\.params.offset) == [0, 200, 400])

                let other = "agent:beta:other"
                let readable = OpenClawChatSessionEntry(key: other, kind: "direct", sessionId: "other")
                let event = OpenClawChatSessionsChangedEvent(sessionKey: other, reason: "create", session: readable)
                #expect(await model.applyPersonalChange(event, appModel: appModel))
                #expect(!model.sessions.contains { $0.key == other })
                let reads = await requests.values.dropFirst(3)
                #expect(reads.map(\.params.search) == [other])
                #expect(reads.first?.params.limit == 8)
                #expect(reads.first?.params.profileRelation?.profileId == "viewer")

                let deletion = OpenClawChatSessionsChangedEvent(sessionKey: key, reason: "delete")
                #expect(await model.applyPersonalChange(deletion, appModel: appModel))
                #expect(!model.sessions.contains { $0.key == key })
                let added = OpenClawChatSessionsChangedEvent(sessionKey: "agent:beta:design", reason: "create")
                #expect(await model.applyPersonalChange(added, appModel: appModel))
                #expect(model.sessions.last?.key == "agent:beta:design")
                #expect(!model.sessions.contains { $0.key == "agent:beta:design-review" })
                #expect(await requests.values.count == 5)

                // Losing ownership must remove a previously listed row even when it is readable.
                let transfer = #"""
                {"sessionKey":"agent:alpha:session-1","reason":"patch","session":{
                  "key":"agent:alpha:session-1","kind":"direct","sessionId":"id-1",
                  "owner":{"actor":{"type":"human","id":"other"}}}}
                """#
                let moved = try JSONDecoder().decode(OpenClawChatSessionsChangedEvent.self, from: Data(transfer.utf8))
                #expect(await model.applyPersonalChange(moved, appModel: appModel))
                #expect(!model.sessions.contains { $0.key == "agent:alpha:session-1" })
                #expect(await requests.values.last?.params.search == "agent:alpha:session-1")
            })
    }

    @Test func `personal roster wakes without another gateway event`() async throws {
        let model = RootSidebarModel()
        let sleeper = OpenClawChatSessionEntry(
            key: "agent:beta:sleeping",
            snoozedUntil: Date.now.addingTimeInterval(0.3).timeIntervalSince1970 * 1000)
        let archived = OpenClawChatSessionEntry(key: "agent:alpha:archived", archived: true)
        let hidden = OpenClawChatSessionEntry(key: "agent:alpha:onboarding")
        model.applyRoster(.init(sessions: [sleeper, archived, hidden], isCached: false))
        model.setSnoozeWakeUpdatesActive(true)
        defer { model.setSnoozeWakeUpdatesActive(false) }
        #expect(model.activePersonalSessions.isEmpty)
        try await TestWait
            .observed("personal session wakes") { model.activePersonalSessions.map(\.key) == [sleeper.key] }
    }

    @Test func `new session reads only its own roster row`() async throws {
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
                #expect(reads.allSatisfy {
                    $0.params.agentId == "alpha" && $0.params.includeDerivedTitles == true &&
                        $0.params.profileRelation == nil && $0.params.configuredAgentsOnly == nil
                })
            })
    }

    @Test func `missing row requires current roster membership`() async throws {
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
                #expect(await requests.values.allSatisfy { $0.params.profileRelation == nil })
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
