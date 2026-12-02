import Foundation
import OpenClawChatUI
import OpenClawKit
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
            let archived: Bool?
            let profileRelation: Relation?
            let sortBy: String?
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

    @Test func `roster owner decodes all wire pages without changing request scope`() async throws {
        try await self.withGateway(reply: { Self.page(offset: $0, total: 401) }) { appModel, requests in
            let roster = try await appModel.loadChatSessionRoster(limit: 200, archived: true)

            #expect(roster.sessions.count == 401)
            #expect(roster.sessions.first?.key == "agent:alpha:session-0")
            #expect(roster.sessions.last?.key == "agent:alpha:session-400")
            #expect(roster.totalCount == 401)
            #expect(roster.isComplete)
            #expect(!roster.isCached)
            let captured = await requests.values
            #expect(captured.map(\.params.offset) == [0, 200, 400])
            #expect(captured.allSatisfy {
                $0.method == "sessions.list" && $0.params.limit == 200 &&
                    $0.params.agentId == "alpha" && $0.params.archived == true
            })
        }
    }

    @Test func `my sessions pages across bots without switching the delivery agent`() async throws {
        try await self.withGateway(reply: { offset in
            offset == 0
                ? #"{"sessions":[{"key":"agent:beta:design"}],"hasMore":true,"nextOffset":1}"#
                : #"{"sessions":[{"key":"agent:alpha:design"}],"hasMore":false}"#
        }) { appModel, requests in
            // An unbound viewer must not silently get an unfiltered or cached roster.
            await #expect(throws: URLError.self) { try await appModel.loadMyChatSessionRoster() }
            #expect(await requests.values.isEmpty)

            appModel.apply(.connected(GatewaySessionInfo(profileID: "viewer")), to: .operator, route: nil)
            let roster = try await appModel.loadMyChatSessionRoster()
            #expect(roster.sessions.map(\.key) == ["agent:beta:design", "agent:alpha:design"])
            #expect(appModel.chatDeliveryAgentId == "alpha")
            try appModel.openChat(fromPersonalRoster: #require(roster.sessions.first))
            #expect(appModel.selectedAgentId == "beta")
            #expect(appModel.chatSessionKey == "agent:beta:design")
            #expect(appModel.chatDeliveryAgentId == "beta")
            let pages = await requests.values
            #expect(pages.map(\.params.offset) == [0, 1])
            #expect(pages.allSatisfy {
                $0.params.agentId == nil && $0.params.archived != true && $0.params.sortBy == "activity" &&
                    $0.params.profileRelation?.relationship == "owned" && $0.params.profileRelation?.profileId == "viewer"
            })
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

    private nonisolated static func page(offset: Int, total: Int, archived: Bool = true) -> String {
        let end = min(offset + 200, total)
        let rows = (offset..<end).map {
            #"{"key":"agent:alpha:session-\#($0)","agentId":"alpha","label":"Session \#($0)","archived":\#(archived)}"#
        }.joined(separator: ",")
        return #"{"sessions":[\#(rows)],"totalCount":\#(total),"nextOffset":\#(end),"hasMore":\#(end < total)}"#
    }

    private func withGateway(
        reply: @escaping @Sendable (Int) async -> String,
        cronReplies: [String] = [],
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
                    return
                }
                let request = try await requests.record(message)
                let payload = await reply(request.params.offset)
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
            appModel.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
            try #require(appModel.chatDeliveryAgentId == "alpha")
            try await run(appModel, requests)
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }
}
