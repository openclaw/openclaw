import Foundation
import OpenClawKit
import OpenClawProtocol
import Synchronization
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

struct IOSGatewayChatTransportTests {
    private actor ComposerResponseGate {
        private var response: (GatewayTestWebSocketTask, Data)?
        private var entered: CheckedContinuation<Void, Never>?

        func hold(socket: GatewayTestWebSocketTask, data: Data) {
            self.response = (socket, data)
            self.entered?.resume()
            self.entered = nil
        }

        func waitUntilHeld() async {
            if self.response != nil { return }
            await withCheckedContinuation { self.entered = $0 }
        }

        func release() {
            guard let (socket, data) = self.response else { return }
            self.response = nil
            socket.emitReceiveSuccess(.data(data))
        }
    }

    @Test(arguments: [false, true])
    @MainActor func `reconnect reuses Add catalog loaded after invalidation`(inFlight: Bool) async throws {
        let recorder = RequestRecorder()
        let historyGate = ComposerResponseGate()
        let catalogGate = ComposerResponseGate()
        let catalogMethods = ["config.get", "skills.status", "tools.effective", "mcp.authStatus"]
        let payloads = [
            "chat.history": #"""
            {"sessionKey":"agent:main:main","sessionId":"catalog-session","messages":[],
             "sessionInfo":{"key":"agent:main:main","agentId":"main","hasActiveRun":false}}
            """#,
            "config.get": #"{"runtimeConfig":{"mcp":{"servers":{"fixture":{"auth":"oauth","enabled":true}}}}}"#,
            "skills.status": #"{"workspaceDir":"/fixture","managedSkillsDir":"/fixture/skills","skills":[]}"#,
            "tools.effective": #"{"agentId":"main","profile":"full","groups":[]}"#,
            "mcp.authStatus": #"{"servers":[]}"#,
            "health": #"{"ok":true}"#,
            "models.list": #"{"models":[]}"#,
            "chat.metadata": #"{"swarmEnabled":false,"commands":[]}"#,
            "question.list": #"{"questions":[]}"#,
            "sessions.list": #"{"sessions":[]}"#,
        ]
        let socketSession = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let request = try await recorder.record(data)
                let count = await recorder.all().filter { $0.method == request.method }.count
                let payload = payloads[request.method] ?? "{}"
                let response = Data(
                    #"{"type":"res","id":"\#(request.id)","ok":true,"payload":\#(payload)}"#.utf8)
                if request.method == "chat.history", count == 2 {
                    await historyGate.hold(socket: socket, data: response)
                } else if inFlight, request.method == "config.get", count == 2 {
                    await catalogGate.hold(socket: socket, data: response)
                } else {
                    socket.emitReceiveSuccess(.data(response))
                }
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect",
                    methods: catalogMethods + ["chat.history", "sessions.patch"],
                    scopes: ["operator.admin"]))
            })
        })
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://composer-recovery-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            let model = OpenClawChatViewModel(
                sessionKey: "agent:main:main",
                transport: IOSGatewayChatTransport(gateway: gateway, globalAgentId: "main"))
            defer { model.detachTransport() }
            #expect(await model.refreshHistoryAfterRun().applied)
            await model.loadComposerCapabilities()
            #expect(model.composerCapabilityCatalog.skillsAvailable)

            let recovery = try #require(model.handleTransportEvent(.reconnected))
            #expect(!model.composerCapabilityCatalog.skillsAvailable)
            await historyGate.waitUntilHeld()
            let warmup = Task { await model.loadComposerCapabilities() }
            if inFlight {
                await catalogGate.waitUntilHeld()
                #expect(model.composerCapabilitiesLoading)
            } else {
                await warmup.value
                #expect(model.composerCapabilityCatalog.skillsAvailable)
            }
            await historyGate.release()
            await recovery.value
            await catalogGate.release()
            await warmup.value
            #expect(model.composerCapabilityCatalog.skillsAvailable)
            #expect(model.composerCapabilityCatalog.connectors.map(\.name) == ["fixture"])
            #expect(model.composerCapabilityCatalog.toolAccessAvailable)
            #expect(model.composerCapabilityErrorMessage == nil)
            let requests = await recorder.all()
            for method in catalogMethods {
                let calls = requests.filter { $0.method == method }.count
                print("composer-recovery inFlight=\(inFlight) method=\(method) postInvalidation=\(calls - 1)")
                #expect(calls == 2)
            }

            await model.loadComposerCapabilities(force: true)
            await model.handleTransportEvent(.reconnected)?.value
            let refreshed = await recorder.all()
            for method in catalogMethods {
                #expect(refreshed.filter { $0.method == method }.count == 4)
            }
            await gateway.disconnect()
        } catch {
            await historyGate.release()
            await catalogGate.release()
            await gateway.disconnect()
            throw error
        }
    }

    @Test(arguments: [false, true])
    @MainActor func `seqGap recovery and Add sheet share one capability refresh`(sheetStartsFirst: Bool) async throws {
        let recorder = RequestRecorder()
        let historyGate = ComposerResponseGate()
        let catalogGate = ComposerResponseGate()
        let catalogMethods = ["config.get", "skills.status", "tools.effective", "mcp.authStatus"]
        let payloads = [
            "chat.history": #"""
            {"sessionKey":"agent:main:main","sessionId":"catalog-session","messages":[],
             "sessionInfo":{"key":"agent:main:main","agentId":"main","hasActiveRun":false}}
            """#,
            "config.get": #"{"runtimeConfig":{"mcp":{"servers":{"fixture":{"auth":"oauth","enabled":true}}}}}"#,
            "skills.status": #"{"workspaceDir":"/fixture","managedSkillsDir":"/fixture/skills","skills":[]}"#,
            "tools.effective": #"{"agentId":"main","profile":"full","groups":[]}"#,
            "mcp.authStatus": #"{"servers":[]}"#,
            "health": #"{"ok":true}"#,
            "models.list": #"{"models":[]}"#,
            "chat.metadata": #"{"swarmEnabled":false,"commands":[]}"#,
            "question.list": #"{"questions":[]}"#,
            "sessions.list": #"{"sessions":[]}"#,
        ]
        let socketSession = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let request = try await recorder.record(data)
                let count = await recorder.all().filter { $0.method == request.method }.count
                let payload = payloads[request.method] ?? "{}"
                let response = Data(
                    #"{"type":"res","id":"\#(request.id)","ok":true,"payload":\#(payload)}"#.utf8)
                if sheetStartsFirst, request.method == "chat.history", count == 2 {
                    await historyGate.hold(socket: socket, data: response)
                } else if request.method == "config.get", count == 2 {
                    await catalogGate.hold(socket: socket, data: response)
                } else {
                    socket.emitReceiveSuccess(.data(response))
                }
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect",
                    methods: catalogMethods + ["chat.history", "sessions.patch"],
                    scopes: ["operator.admin"]))
            })
        })
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://composer-seqgap-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            let model = OpenClawChatViewModel(
                sessionKey: "agent:main:main",
                transport: IOSGatewayChatTransport(gateway: gateway, globalAgentId: "main"))
            defer { model.detachTransport() }
            #expect(await model.refreshHistoryAfterRun().applied)
            await model.loadComposerCapabilities()
            #expect(model.composerCapabilityCatalog.skillsAvailable)

            let recovery = try #require(model.handleTransportEvent(.seqGap))
            #expect(model.composerCapabilityCatalog.skillsAvailable)
            #expect(model.composerCapabilityState.missedChanges)
            if sheetStartsFirst {
                await historyGate.waitUntilHeld()
                let sheetLoad = Task { await model.loadComposerCapabilitiesForAdd() }
                await catalogGate.waitUntilHeld()
                await historyGate.release()
                await recovery.value
                sheetLoad.cancel()
                await catalogGate.release()
                await sheetLoad.value
            } else {
                await catalogGate.waitUntilHeld()
                await model.loadComposerCapabilitiesForAdd()
                await catalogGate.release()
                await recovery.value
            }

            #expect(!model.composerCapabilityState.missedChanges)
            #expect(model.composerCapabilityCatalog.skillsAvailable)
            #expect(model.composerCapabilityCatalog.connectors.map(\.name) == ["fixture"])
            let requests = await recorder.all()
            for method in catalogMethods {
                #expect(requests.filter { $0.method == method }.count == 2)
            }

            await model.handleTransportEvent(.seqGap)?.value
            let refreshed = await recorder.all()
            for method in catalogMethods {
                #expect(refreshed.filter { $0.method == method }.count == 3)
            }
            await gateway.disconnect()
        } catch {
            await historyGate.release()
            await catalogGate.release()
            await gateway.disconnect()
            throw error
        }
    }

    private actor ProgressRequestRecorder {
        var params: [Data] = []

        func append(_ data: Data) {
            self.params.append(data)
        }

        func snapshot() -> [Data] {
            self.params
        }
    }

    @Test(arguments: [false, true, nil] as [Bool?])
    func `progress requests negotiate owner scope on the connected server`(supportsOwner: Bool?) async throws {
        let recorder = ProgressRequestRecorder()
        let socketSession = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                let id = try #require(frame["id"] as? String)
                var payload = "{}"
                if frame["method"] as? String == "progressCard.get" {
                    let params = try #require(frame["params"] as? [String: Any])
                    try await recorder.append(JSONSerialization.data(withJSONObject: params))
                    // A released server's closed schema rejects the extra owner field.
                    #expect(supportsOwner == true || params["agentId"] == nil)
                    let owner = params["agentId"] as? String ??
                        OpenClawChatSessionKey.agentID(from: params["sessionKey"] as? String) ?? "main"
                    payload = #"{"card":{"sessionKey":"agent:\#(owner):global","revision":1,"updatedAt":10,"markdown":"\#(owner)","steps":[]}}"#
                }
                socket
                    .emitReceiveSuccess(.data(Data(#"{"type":"res","id":"\#(id)","ok":true,"payload":\#(payload)}"#
                            .utf8)))
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                let hello = GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect",
                    methods: ["progressCard.get"],
                    capabilities: supportsOwner == true ? ["progress-card-agent-scope-v1"] : [])
                guard supportsOwner == nil else { return .data(hello) }
                var frame = try #require(JSONSerialization.jsonObject(with: hello) as? [String: Any])
                var payload = try #require(frame["payload"] as? [String: Any])
                var features = try #require(payload["features"] as? [String: Any])
                features.removeValue(forKey: "capabilities")
                payload["features"] = features
                frame["payload"] = payload
                return try .data(JSONSerialization.data(withJSONObject: frame))
            })
        })
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://progress-transport-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            let transport = IOSGatewayChatTransport(gateway: gateway, globalAgentId: "main")
            let ordinary = try await transport.fetchProgressCard(
                sessionKey: "agent:research:global",
                agentID: "research")
            #expect(ordinary?.markdown == "research")
            if supportsOwner == true {
                let global = try await transport.fetchProgressCard(sessionKey: "global", agentID: "research")
                #expect(global?.markdown == "research")
            } else {
                do {
                    _ = try await transport.fetchProgressCard(sessionKey: "global", agentID: "research")
                    Issue.record("Unadvertised owner-scoped progress must not dispatch")
                } catch let error as NSError {
                    #expect(error.localizedDescription == OpenClawChatTransportUpgradeMessage.progressCardAgentScope)
                }
            }
            let params = try await recorder.snapshot().map {
                try #require(JSONSerialization.jsonObject(with: $0) as? [String: String])
            }
            #expect(params == (supportsOwner == true ? [
                ["sessionKey": "agent:research:global"],
                ["sessionKey": "global", "agentId": "research"],
            ] : [["sessionKey": "agent:research:global"]]))
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }

    @Test func `child session list requests task titles`() async throws {
        try await self.withSessionTransport { transport, recorder in
            _ = try await transport.listChildSessions(parentKey: "agent:main:main")
            let request = try #require(await recorder.all().last { $0.method == "sessions.list" })
            #expect(request.params["spawnedBy"]?.value as? String == "agent:main:main")
            #expect(request.params["includeDerivedTitles"]?.value as? Bool == true)
            #expect(request.params["includeLastMessage"] == nil)
        }
    }

    @Test func `chat list requests rows with shared facts`() async throws {
        try await self.withSessionTransport { transport, recorder in
            _ = try await transport.listSessions(limit: 50, search: nil, archived: false, agentID: "main")
            _ = try await transport.listSessions(limit: 5, search: "agent:main:main", archived: false, agentID: "main")
            let revisions = await recorder.all().filter { $0.method == "sessions.list" }
                .map { $0.params["ifRowsRevision"]?.value as? String }
            #expect(revisions == ["", nil])
        }
    }

    @Test func `child roster keeps titles separate from routes`() throws {
        let parent = "agent:main:main"
        let id = "fdda0e66-2b8a-41a1-999f-c3ef22888baf"
        let key = "agent:main:subagent:\(id)"
        var named = OpenClawChatSessionEntry(key: key, sessionId: "first", label: key, parentSessionKey: parent)
        named.derivedTitle = "Check hotel reviews"
        var unnamed = OpenClawChatSessionEntry(key: "subagent:\(id)", displayName: id, parentSessionKey: parent)
        unnamed.label = unnamed.key
        var activity = ChatActivityChildren()
        activity.receive(.init(rows: [named, unnamed], isComplete: true))
        func title(_ key: String) throws -> String {
            try #require(activity.roster.first { $0.id == key }).name
        }
        #expect(try title(named.key) == "Check hotel reviews")
        #expect(try title(unnamed.key) == "Subagent · FDDA0E66")
        named.derivedTitle = nil
        activity.observe(page: [named], parentKey: parent, advertised: [])
        #expect(try title(named.key) == "Check hotel reviews")
        named.sessionId = "replacement"
        activity.observe(page: [named], parentKey: parent, advertised: [])
        #expect(try title(named.key) == "Subagent · FDDA0E66")
        named.displayName = "Check hotel ratings"
        named.label = "  Hotel shortlist  "
        activity.observe(page: [named], parentKey: parent, advertised: [])
        #expect(try title(named.key) == "Hotel shortlist")
    }

    @Test func `swarm capability omits model catalog`() async throws {
        try await self.withSessionTransport { transport, recorder in
            let lease = try #require(await transport.acquireSwarmRouteLease())
            let enabled = try await lease.isEnabled("agent:research:global")
            let disabled = try await lease.isEnabled("agent:quiet:main")
            #expect(enabled && !disabled)
            let requests = await recorder.all().filter { $0.method == "chat.metadata" }
            let catalogs = requests.filter { $0.params["includeModels"]?.value as? Bool != false }.count
            #expect(catalogs == 0)
            #expect(requests.map { $0.params["agentId"]?.value as? String } == ["research", "quiet"])
            #expect(requests.allSatisfy { $0.params["sessionKey"] == nil })
        }
    }

    @Test func `swarm capability falls back for legacy metadata schema`() async throws {
        let error = GatewayResponseError(
            method: "chat.metadata",
            code: "INVALID_REQUEST",
            message: "invalid chat.metadata params: at root: unexpected property 'includeModels'",
            details: nil)
        try await self.withSessionTransport(swarmError: error) { transport, recorder in
            let lease = try #require(await transport.acquireSwarmRouteLease())
            #expect(try await lease.isEnabled("agent:research:global"))
            let requests = await recorder.all().filter { $0.method == "chat.metadata" }
            #expect(requests.count == 2)
            #expect(requests.map { $0.params["includeModels"]?.value as? Bool } == [false, nil])
            #expect(requests.allSatisfy { $0.params["agentId"]?.value as? String == "research" })
            #expect(requests.allSatisfy { $0.params["sessionKey"] == nil })
        }
    }

    @Test func `swarm capability does not retry other errors`() async throws {
        for (code, message) in [
            ("FORBIDDEN", "Access denied"),
            ("INVALID_REQUEST", "invalid chat.metadata params: at root: unexpected property 'agentId'"),
        ] {
            let expected = GatewayResponseError(method: "chat.metadata", code: code, message: message, details: nil)
            try await self.withSessionTransport(swarmError: expected) { transport, recorder in
                let lease = try #require(await transport.acquireSwarmRouteLease())
                do {
                    _ = try await lease.isEnabled("agent:research:global")
                    Issue.record("Metadata errors must propagate without retrying")
                } catch let error as GatewayResponseError {
                    #expect(error.code == code)
                    #expect(error.message == message)
                }
                let requests = await recorder.all().filter { $0.method == "chat.metadata" }
                #expect(requests.count == 1)
            }
        }
    }

    private struct RecordedRequest: Decodable, Sendable {
        let id: String
        let method: String
        let params: [String: AnyCodable]
    }

    private actor RequestRecorder {
        private var requests: [RecordedRequest] = []

        func record(_ data: Data) throws -> RecordedRequest {
            let request = try JSONDecoder().decode(RecordedRequest.self, from: data)
            self.requests.append(request)
            return request
        }

        func all() -> [RecordedRequest] {
            self.requests
        }
    }

    private func withSessionTransport(
        gateway: GatewayNodeSession = GatewayNodeSession(),
        unreadAckAdvertisement: Bool? = true,
        streamDeltas: Bool = false,
        swarmError: GatewayResponseError? = nil,
        modelCatalog: (@Sendable () async -> String)? = nil,
        scopes: [String] = ["operator.write"],
        extraMethods: [String] = [],
        config: String? = nil,
        mainSessionKey: String? = nil,
        beforeReply: @escaping @Sendable (RecordedRequest) async -> Void = { _ in },
        refuses: @escaping @Sendable (RecordedRequest) -> Bool = { _ in false },
        _ run: @MainActor (IOSGatewayChatTransport, RequestRecorder) async throws -> Void) async throws
    {
        let recorder = RequestRecorder()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let request = try await recorder.record(data)
                await beforeReply(request)
                if refuses(request) {
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                        "type": "res", "id": request.id, "ok": false,
                        "error": ["code": "UNAVAILABLE", "message": "try later"],
                    ])))
                    return
                }
                if request.method == "chat.send" {
                    // A run can end before its chat.send acknowledgement reaches the client.
                    let runId = try #require(request.params["idempotencyKey"]?.value as? String)
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                        "type": "event", "event": "chat", "payload": ["runId": runId, "state": "aborted"],
                    ])))
                }
                if request.method == "chat.metadata", let swarmError,
                   request.params["includeModels"] != nil
                {
                    try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                        "type": "res", "id": request.id, "ok": false,
                        "error": ["code": swarmError.code, "message": swarmError.message],
                    ])))
                    return
                }
                let payload = switch request.method {
                case "chat.metadata":
                    request.params["agentId"]?.value as? String == "research"
                        ? #"{"swarmEnabled":true}"# : #"{"swarmEnabled":false}"#
                case "github.detail", "github.preview":
                    try String(decoding: JSONEncoder().encode([
                        "url": #require(request.params["url"]?.value as? String),
                        "author": "paperbird",
                        "createdAt": request.params["refresh"]?.value as? Bool == true
                            ? "2026-03-19T12:00:00Z" : "2026-03-18T12:00:00Z",
                    ]), as: UTF8.self)
                case "models.list": await modelCatalog?() ?? #"{"models":[]}"#
                case "config.get": config ?? "{}"
                case "agents.list": GatewayWebSocketTestSupport.agentCatalogPayload
                case "agent.identity.get":
                    try String(decoding: JSONEncoder().encode(AgentIdentityResult(
                        agentid: #require(request.params["agentId"]?.value as? String),
                        name: "Assistant", namesource: "default", avatar: "A")), as: UTF8.self)
                case "sessions.create" where request.params["projectId"] != nil:
                    try String(decoding: JSONSerialization.data(withJSONObject: [
                        "key": #require(request.params["key"]?.value as? String),
                        "entry": ["projectId": "atlas"],
                        "worktree": ["branch": "openclaw/plan"],
                    ] as [String: Any]), as: UTF8.self)
                case "sessions.create": #"{"key":"forked"}"#
                case "talk.config": #"{"config":{"talk":{"resolved":{"provider":"elevenlabs","config":{}}}}}"#
                case "chat.send":
                    try String(decoding: JSONEncoder().encode([
                        "runId": #require(request.params["idempotencyKey"]?.value as? String),
                        "status": "started",
                    ]), as: UTF8.self)
                case "users.self": #"{"profile":{"id":"profile-viewer"}}"#
                case "session.reactions.list":
                    #"{"sessionId":"transcript-1","reactions":{"saved-1":[{"emoji":"👍","count":1,"identities":[{"id":"profile-viewer","label":"Alex"}]}]}}"#
                case "session.reactions.set": #"{"messageId":"saved-1","reactions":[]}"#
                default:
                    [
                        "health": #"{"ok":false}"#,
                        "sessions.list": #"{"sessions":[]}"#,
                        "skills.status":
                            #"{"workspaceDir":"/fixture","managedSkillsDir":"/fixture/skills","skills":[]}"#,
                        "tools.effective": #"{"agentId":"reviewer","profile":"full","groups":[]}"#,
                        "chat.history": #"""
                        {"sessionKey":"agent:reviewer:sample","sessionId":"catalog-session",
                         "messages":[{"role":"assistant","content":[{"type":"text","text":"Stored reply"}]}]}
                        """#,
                    ][request.method] ?? #"{"entry":{}}"#
                }
                socket.emitReceiveSuccess(.data(Data(
                    #"{"type":"res","id":"\#(request.id)","ok":true,"payload":\#(payload)}"#.utf8)))
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                let hello = GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect",
                    mainSessionKey: mainSessionKey,
                    methods: [
                        "agents.list",
                        "agent.identity.get",
                        "sessions.patch",
                        "sessions.delete",
                        "sessions.create",
                        "skills.status",
                        "tools.effective",
                        "github.detail",
                        "github.preview",
                        "users.self",
                        "session.reactions.list",
                        "session.reactions.set",
                    ] + extraMethods + (config == nil ? [] : ["config.get"]),
                    capabilities: (unreadAckAdvertisement == true ? ["session-unread-ack-contract"] : []) +
                        (streamDeltas ? ["session-scoped-stream-deltas"] : []) +
                        (modelCatalog != nil ? ["published-model-catalog"] : []),
                    scopes: scopes)
                var frame = try #require(JSONSerialization.jsonObject(with: hello) as? [String: Any])
                var payload = try #require(frame["payload"] as? [String: Any])
                var auth = try #require(payload["auth"] as? [String: Any])
                auth["sessionCap"] = "view"
                payload["auth"] = auth
                if unreadAckAdvertisement == nil {
                    var features = try #require(payload["features"] as? [String: Any])
                    features.removeValue(forKey: "capabilities")
                    payload["features"] = features
                }
                frame["payload"] = payload
                return try .data(JSONSerialization.data(withJSONObject: frame))
            })
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://session-transport-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: session),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            try await run(IOSGatewayChatTransport(gateway: gateway, globalAgentId: " Reviewer "), recorder)
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }

    @Test @MainActor func `overlapping presentation catalog reads share only the pending request`() async throws {
        let entered = AsyncTestGate()
        let release = AsyncTestGate()
        try await self.withSessionTransport(modelCatalog: {
            entered.open()
            await release.wait()
            return #"""
            {"models":[{"id":"allowed","name":"Allowed","provider":"fixture"}],
             "modelSelectionPolicy":{"restricted":true,"defaultModel":"fixture/allowed"}}
            """#
        }, { transport, recorder in
            let model = OpenClawChatViewModel(sessionKey: "agent:reviewer:sample", transport: transport)
            defer { model.detachTransport() }
            model.load()
            await entered.wait()
            let first = try #require(model.bootstrapTask)
            #expect(model.messages.flatMap { $0.content.compactMap(\.text) } == ["Stored reply"])
            let joined = model.presentationModelCatalogRead(session: model.currentSessionSnapshot())
            release.open()
            await first.value
            await joined.value
            let overlapping = await recorder.all().filter { $0.method == "models.list" }
            #expect(overlapping.count == 1)
            #expect(model.modelChoices.map(\.selectionID) == ["fixture/allowed"])
            #expect(model.modelSelectionPolicy?.restricted == true)
            await model.presentationModelCatalogRead(session: model.currentSessionSnapshot()).value
            let total = await recorder.all().filter { $0.method == "models.list" }
            #expect(total.count == 2)
            #expect(total.allSatisfy { $0.params["sessionKey"]?.value as? String == "agent:reviewer:sample" })
        })
    }

    @Test(arguments: [false, true])
    @MainActor func `new chat reads session tools only once the gateway knows it`(idFirst: Bool) async throws {
        try await self.withSessionTransport { transport, recorder in
            let saved = "agent:reviewer:saved"
            let model = OpenClawChatViewModel(sessionKey: saved, transport: transport)
            defer { model.detachTransport() }
            await model.loadComposerCapabilities()
            try #require(model.startNewChatDraft(agentID: "reviewer"))
            await model.bootstrapTask?.value
            model.sessionId = nil
            await model.loadComposerCapabilities()

            #expect(model.composerCapabilityCatalog.skillsAvailable)
            let reads = await recorder.all().filter { $0.method == "tools.effective" }
            #expect(reads.compactMap { $0.params["sessionKey"]?.value as? String } == [saved])

            let skillReads = await recorder.all().count { $0.method == "skills.status" }
            if idFirst { model.sessionId = "created" } else { model.newChatDraft = nil }
            await model.loadComposerCapabilities()
            #expect(model.composerCapabilityCatalog.skillsAvailable)
            #expect(await recorder.all().count { $0.method == "skills.status" } == skillReads)
            #expect(await recorder.all().count { $0.method == "tools.effective" } == 1)

            if idFirst { model.newChatDraft = nil } else { model.sessionId = "created" }
            await model.loadComposerCapabilitiesForAdd()
            #expect(await recorder.all().filter { $0.method == "tools.effective" }
                .compactMap { $0.params["sessionKey"]?.value as? String } == [saved, model.sessionKey])
        }
    }

    @Test(.timeLimit(.minutes(1)))
    @MainActor func `a draft's read without session tools is not kept for the sent chat`() async throws {
        try await self.withSessionTransport { transport, recorder in
            let model = OpenClawChatViewModel(sessionKey: "agent:reviewer:saved", transport: transport)
            defer { model.detachTransport() }
            try #require(model.startNewChatDraft(agentID: "reviewer"))
            await model.bootstrapTask?.value
            model.sessionId = nil
            await model.loadComposerCapabilities()
            #expect(model.composerCapabilityCatalog.skillsAvailable)
            #expect(await recorder.all().count { $0.method == "tools.effective" } == 0)

            model.newChatDraft = nil
            model.sessionId = "created"
            await model.loadComposerCapabilities()
            #expect(await recorder.all().filter { $0.method == "tools.effective" }
                .compactMap { $0.params["sessionKey"]?.value as? String } == [model.sessionKey])
        }
    }

    @Test @MainActor func `invalidated or different session catalog reads do not join`() async throws {
        for changesSession in [false, true] {
            let entered = AsyncTestGate()
            let release = AsyncTestGate()
            try await self.withSessionTransport(modelCatalog: {
                entered.open()
                await release.wait()
                return #"{"models":[]}"#
            }, { transport, recorder in
                let model = OpenClawChatViewModel(sessionKey: "agent:reviewer:sample", transport: transport)
                defer { model.detachTransport() }
                let first = model.presentationModelCatalogRead(session: model.currentSessionSnapshot())
                await entered.wait()
                var session = model.currentSessionSnapshot()
                if changesSession {
                    session.key = "agent:reviewer:other"
                } else {
                    model.invalidateModelChoices()
                }
                let replacement = model.presentationModelCatalogRead(session: session)
                release.open()
                await first.value
                await replacement.value
                let requests = await recorder.all().filter { $0.method == "models.list" }
                #expect(requests.map { $0.params["sessionKey"]?.value as? String } == [
                    "agent:reviewer:sample", changesSession ? "agent:reviewer:other" : "agent:reviewer:sample",
                ])
            })
        }
    }

    @Test @MainActor func `pull request revisits reuse reads until summary or owner changes`() async throws {
        try await self.withSessionTransport { transport, recorder in
            let model = OpenClawChatViewModel(sessionKey: "agent:reviewer:sample", transport: transport)
            func pull(_ number: Int, state: String = "open") -> ChatActivityPullRequest {
                let summary = OpenClawSessionPullRequestSnapshot.PullRequest(
                    number: number, owner: "paper-trail", repo: "review-notes", branch: "sample", title: "Preview",
                    url: "https://github.com/paper-trail/review-notes/pull/\(number)", state: state)
                return ChatActivityPullRequest.list(.init(pullRequests: [summary]))[0]
            }
            let reader = model.pullRequestWatch.reader
            for number in [148, 32, 32, 7, 148] {
                await reader.load(pull(number), sessionKey: model.sessionKey, transport: transport)
            }
            let requests = await recorder.all()
            #expect(requests.map(\.method) == Array(repeating: ["github.detail", "github.preview"], count: 3)
                .flatMap(\.self))
            #expect(requests.allSatisfy { $0.params["refresh"] == nil })
            let merged = pull(148, state: "merged")
            #expect(reader.entries[merged.url]?.overview.createdAt == "2026-03-18T12:00:00Z")
            await reader.load(merged, sessionKey: model.sessionKey, transport: transport)
            #expect(reader.entries[merged.url]?.overview.createdAt == "2026-03-19T12:00:00Z")
            let refreshed = await recorder.all().dropFirst(requests.count)
            #expect(refreshed.map(\.method) == ["github.detail", "github.preview"])
            #expect(refreshed.first?.params["refresh"]?.value as? Bool == true)

            let settled = await recorder.all().count
            await reader.load(
                merged,
                sessionKey: model.sessionKey,
                transport: transport,
                now: .now + .seconds(301))
            #expect(await recorder.all().count > settled)
            model.clearSessionOwnedState()
            #expect(reader.entries.isEmpty)
            await reader.load(merged, sessionKey: model.sessionKey, transport: transport)
            model.sessionPullRequests = try (model.sessionKey, .init(pullRequests: [#require(merged.details)]))
            model.resetSessionPullRequests()
            #expect(reader.entries.isEmpty && model.sessionPullRequests == nil)
        }
    }

    @Test(.testWaitLimit, arguments: [true, false])
    @MainActor func `incremental talk retains its own offscreen stream`(negotiated: Bool) async throws {
        try await self.withSessionTransport(streamDeltas: negotiated) { transport, recorder in
            let focus = "agent:main:visible"
            let voice = "agent:main:watch"
            try await transport.setActiveSessionKey(focus)
            let talk = TalkModeManager(allowSimulatorCapture: true)
            defer { talk.stop() }
            talk.attachGateway(transport.gateway)
            talk.updateMainSessionKey(voice)
            talk.updateGatewayConnected(true)
            await talk._debug_sendSpokenTurn("fixture")
            await transport.releaseActiveSessionSubscription()
            let requests = await recorder.all()
                .filter { $0.method == "chat.send" || $0.method.hasPrefix("sessions.messages.") }
            #expect(requests.map(\.method) == (negotiated
                    ? [
                        "sessions.messages.subscribe",
                        "sessions.messages.subscribe",
                        "chat.send",
                        "sessions.messages.unsubscribe",
                        "sessions.messages.unsubscribe",
                    ]
                    : ["sessions.messages.subscribe", "chat.send", "sessions.messages.unsubscribe"]))
            #expect(requests.first?.params["key"]?.value as? String == focus)
            #expect(requests.last?.params["key"]?.value as? String == focus)
            let turn = try #require(requests.first { $0.method == "chat.send" })
            #expect(turn.params["sessionKey"]?.value as? String == voice)
            let observers = requests.filter { $0.params["key"]?.value as? String == voice }
            let run = try #require(turn.params["idempotencyKey"]?.value as? String)
            #expect(observers
                .compactMap { $0.params["subscriptionId"]?.value as? String } == (negotiated ? [run, run] : []))
        }
    }

    @Test func `active chat subscription moves and releases on the same socket`() async throws {
        try await self.withSessionTransport { transport, recorder in
            try await transport.setActiveSessionKey("agent:reviewer:first")
            try await transport.setActiveSessionKey("agent:reviewer:first")
            try await transport.setActiveSessionKey("agent:reviewer:next")
            await transport.releaseActiveSessionSubscription()
            // The profile lookup for approval access is not a subscription request.
            let requests = await recorder.all().filter { $0.method != "users.self" }
            #expect(requests.map(\.method) == [
                "sessions.messages.subscribe", "sessions.messages.subscribe",
                "sessions.messages.unsubscribe", "sessions.messages.unsubscribe",
            ])
            #expect(requests.map { $0.params["key"]?.value as? String } == [
                "agent:reviewer:first", "agent:reviewer:next", "agent:reviewer:first", "agent:reviewer:next",
            ])
        }
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true])
    func `another chat attaches while an opening page is slow`(inSideChat: Bool) async throws {
        let previous = "agent:reviewer:previous"
        let slow = "agent:reviewer:slow"
        let next = "agent:reviewer:next"
        let observed = Mutex<Set<String>>([])
        let (admission, admit) = AsyncStream.makeStream(of: Void.self)
        let gateway = GatewayNodeSession()
        let shared = IOSChatMessageSubscriptions()
        let main = IOSGatewayChatTransport(gateway: gateway, subscriptions: shared)
        let other = inSideChat ? IOSGatewayChatTransport(gateway: gateway, subscriptions: shared) : main
        try await self.withSessionTransport(gateway: gateway, beforeReply: { request in
            guard let key = request.params["key"]?.value as? String else { return }
            if request.params["initialHistory"] != nil { for await _ in admission {} }
            switch request.method {
            case "sessions.messages.subscribe": observed.withLock { _ = $0.insert(key) }
            case "sessions.messages.unsubscribe": observed.withLock { _ = $0.remove(key) }
            default: break
            }
        }, { _, recorder in
            try await main.setActiveSessionKey(previous)
            let opening = Task { try await main.subscribeWithOpeningPage(sessionKey: slow) }
            while await !recorder.all().contains(where: { $0.params["initialHistory"] != nil }) {
                await Task.yield()
            }
            try await other.setActiveSessionKey(next)
            #expect(observed.withLock { $0 } == (inSideChat ? [previous, next] : [next]))
            #expect(await !recorder.all().contains {
                $0.method == "sessions.messages.unsubscribe" && $0.params["key"]?.value as? String == slow
            })
            if !inSideChat {
                await #expect(throws: CancellationError.self) { _ = try await opening.value }
            }

            admit.finish()
            if inSideChat {
                _ = try await opening.value
            } else {
                while await !recorder.all().contains(where: {
                    $0.method == "sessions.messages.unsubscribe" && $0.params["key"]?.value as? String == slow
                }) {
                    await Task.yield()
                }
            }
            try await other.setActiveSessionKey(next)
            #expect(observed.withLock { $0 } == (inSideChat ? [slow, next] : [next]))
        })
    }

    @Test(
        .timeLimit(.minutes(1)),
        arguments: ["sessions.messages.subscribe", "sessions.messages.unsubscribe"],
        [false, true])
    func `another chat's refusal is retried without failing the chat on screen`(
        method: String, opening: Bool) async throws
    {
        let previous = "agent:reviewer:previous"
        let next = "agent:reviewer:next"
        let refusals = Mutex((active: true, count: 0))
        let gateway = GatewayNodeSession()
        let shared = IOSChatMessageSubscriptions()
        let visible = IOSGatewayChatTransport(gateway: gateway, subscriptions: shared)
        let aboutPrevious: @Sendable (RecordedRequest) -> Bool = {
            $0.method == method && $0.params["key"]?.value as? String == previous
        }
        try await self.withSessionTransport(gateway: gateway, refuses: { request in
            guard aboutPrevious(request) else { return false }
            return refusals.withLock { state in
                if state.active { state.count += 1 }
                return state.active
            }
        }, { _, recorder in
            if method == "sessions.messages.subscribe" {
                let other = IOSGatewayChatTransport(gateway: gateway, subscriptions: shared)
                await #expect(throws: GatewayResponseError.self) { try await other.setActiveSessionKey(previous) }
            } else {
                try await visible.setActiveSessionKey(previous)
            }
            if opening {
                _ = try await visible.subscribeWithOpeningPage(sessionKey: next)
            } else {
                try await visible.setActiveSessionKey(next)
            }
            #expect(await visible.subscriptionCanReturnHistory(sessionKey: next) == false)

            while refusals.withLock({ $0.count }) == 0 {
                await Task.yield()
            }
            let attempts = await recorder.all().filter(aboutPrevious).count
            refusals.withLock { $0.active = false }
            try await visible.setActiveSessionKey(next)
            #expect(await recorder.all().filter(aboutPrevious).count == attempts + 1)
        })
    }

    @Test(.timeLimit(.minutes(1)), arguments: [false, true])
    func `a refused side chat does not keep chats left behind subscribed`(whileOpening: Bool) async throws {
        let refused = "agent:reviewer:refused"
        let first = "agent:reviewer:first"
        let second = "agent:reviewer:second"
        let gateway = GatewayNodeSession()
        let shared = IOSChatMessageSubscriptions()
        let visible = IOSGatewayChatTransport(gateway: gateway, subscriptions: shared)
        let sideChat = IOSGatewayChatTransport(gateway: gateway, subscriptions: shared)
        let (reply, refuse) = AsyncStream.makeStream(of: Void.self)
        try await self.withSessionTransport(gateway: gateway, beforeReply: {
            if $0.params["initialHistory"] != nil { for await _ in reply {} }
        }, refuses: {
            $0.method == "sessions.messages.subscribe" && $0.params["key"]?.value as? String == refused
        }, { _, recorder in
            try await visible.setActiveSessionKey(first)
            let opening = Task {
                if whileOpening {
                    _ = try await sideChat.subscribeWithOpeningPage(sessionKey: refused)
                } else {
                    try await sideChat.setActiveSessionKey(refused)
                }
            }
            while await !recorder.all().contains(where: { $0.params["key"]?.value as? String == refused }) {
                await Task.yield()
            }
            try await visible.setActiveSessionKey(second)
            refuse.finish()
            await #expect(throws: GatewayResponseError.self) { try await opening.value }
            let released = {
                await recorder.all().filter { $0.method == "sessions.messages.unsubscribe" }
                    .compactMap { $0.params["key"]?.value as? String }
            }
            while await !released().contains(first) {
                await Task.yield()
            }
            #expect(await !released().contains(second))
        })
    }

    @Test(.timeLimit(.minutes(1)))
    func `returning to a chat whose slow opening failed subscribes it again`() async throws {
        let first = "agent:reviewer:first"
        let second = "agent:reviewer:second"
        let (firstReply, replyToFirst) = AsyncStream.makeStream(of: Void.self)
        let (secondReply, replyToSecond) = AsyncStream.makeStream(of: Void.self)
        let opens: @Sendable (RecordedRequest, String) -> Bool = {
            $0.params["initialHistory"] != nil && $0.params["key"]?.value as? String == $1
        }
        let gateway = GatewayNodeSession()
        let transport = IOSGatewayChatTransport(gateway: gateway)
        try await self.withSessionTransport(gateway: gateway, beforeReply: { request in
            if opens(request, first) { for await _ in firstReply {} }
            if opens(request, second) { for await _ in secondReply {} }
        }, refuses: { opens($0, first) }, { _, recorder in
            var openings: [Task<Void, any Error>] = []
            for key in [first, second] {
                openings.append(Task { _ = try await transport.subscribeWithOpeningPage(sessionKey: key) })
                while await !recorder.all().contains(where: { opens($0, key) }) {
                    await Task.yield()
                }
            }
            replyToFirst.finish()
            try await Task.sleep(for: .milliseconds(50))

            try await transport.setActiveSessionKey(first)
            #expect(await recorder.all().contains {
                $0.method == "sessions.messages.subscribe" && $0.params["initialHistory"] == nil &&
                    $0.params["key"]?.value as? String == first
            })
            replyToSecond.finish()
            for opening in openings {
                _ = await opening.result
            }
        })
    }

    @Test func `history waits for a subscription only when that chat still has to subscribe`() async throws {
        let gateway = GatewayNodeSession()
        let transport = IOSGatewayChatTransport(gateway: gateway)
        let active = "agent:reviewer:active"
        for _ in 0..<2 {
            #expect(await transport.subscriptionCanReturnHistory(sessionKey: active) == false)
            try await self.withSessionTransport(gateway: gateway) { _, _ in
                #expect(await transport.subscriptionCanReturnHistory(sessionKey: active))
                try await transport.setActiveSessionKey(active)
                #expect(await transport.subscriptionCanReturnHistory(sessionKey: active) == false)
                #expect(await transport.subscriptionCanReturnHistory(sessionKey: "agent:reviewer:next"))
            }
        }
    }

    @Test @MainActor func `reconnecting subscribes only the active chat on the replacement socket`() async throws {
        let gateway = GatewayNodeSession()
        let transport = IOSGatewayChatTransport(gateway: gateway)
        let active = "agent:reviewer:active"
        try await self.withSessionTransport(gateway: gateway) { _, _ in
            try await transport.setActiveSessionKey("agent:reviewer:retired")
            try await transport.setActiveSessionKey(active)
        }
        try await self.withSessionTransport(gateway: gateway) { _, recorder in
            try await transport.setActiveSessionKey(active)
            try await transport.setActiveSessionKey(active)
            let replay = await recorder.all().filter { $0.method != "users.self" }
            #expect(replay.map(\.method) == ["sessions.messages.subscribe"])
            #expect(replay.first?.params["key"]?.value as? String == active)
        }
    }

    @Test func `shared chat stays subscribed until the last presentation releases it`() async throws {
        try await self.withSessionTransport { original, recorder in
            let shared = IOSChatMessageSubscriptions()
            let first = IOSGatewayChatTransport(gateway: original.gateway, subscriptions: shared)
            let other = IOSGatewayChatTransport(gateway: original.gateway, subscriptions: shared)
            let key = "agent:reviewer:next"
            try await first.setActiveSessionKey(key)
            try await other.setActiveSessionKey(key)
            await first.releaseActiveSessionSubscription()
            let retained = await recorder.all().filter { $0.method.hasPrefix("sessions.messages.") }
            #expect(retained.map(\.method) == ["sessions.messages.subscribe"])
            await other.releaseActiveSessionSubscription()
            let released = await recorder.all().filter { $0.method.hasPrefix("sessions.messages.") }
            #expect(released.map(\.method) == ["sessions.messages.subscribe", "sessions.messages.unsubscribe"])
            #expect(released.allSatisfy { $0.params["key"]?.value as? String == key })
        }
    }

    @Test func `reactions preserve hello access and encode requests on their captured route`() async throws {
        try await self.withSessionTransport { transport, recorder in
            let lease = try #require(await transport.acquireReactionsRouteLease())
            #expect(lease.access.sessionCap == "view")
            #expect(lease.access.role == "operator")
            #expect(lease.access.scopes == ["operator.write"])
            #expect(lease.access.userID == "profile-viewer")
            #expect(lease.access.canList)
            #expect(!lease.access.canReact(
                sharingRole: "viewer", visibility: "shared", archived: false, catalog: false))
            let reacquired = try #require(await transport.acquireReactionsRouteLease())
            #expect(reacquired.routeID == lease.routeID)
            #expect(reacquired.access.userID == "profile-viewer")

            let listed = try await lease.list(sessionKey: "global", agentID: "research")
            #expect(listed.sessionID == "transcript-1")
            #expect(listed.reactions["saved-1"] == [OpenClawChatReactionSummary(
                emoji: "👍", count: 1,
                identities: [OpenClawChatReactionIdentity(id: "profile-viewer", label: "Alex")])])
            let result = try await lease.set(
                sessionKey: "global", agentID: "research", messageID: "saved-1", emoji: "👍", remove: true)
            #expect(result == OpenClawChatReactionsSetResult(messageID: "saved-1", reactions: []))

            let requests = await recorder.all()
            #expect(requests.filter { $0.method == "users.self" }.count == 1)
            let list = try #require(requests.first { $0.method == "session.reactions.list" })
            #expect(list.params == ["sessionKey": AnyCodable("global"), "agentId": AnyCodable("research")])
            let set = try #require(requests.first { $0.method == "session.reactions.set" })
            #expect(set.params == [
                "sessionKey": AnyCodable("global"), "agentId": AnyCodable("research"),
                "messageId": AnyCodable("saved-1"), "emoji": AnyCodable("👍"), "remove": AnyCodable(true),
            ])

            await transport.gateway.disconnect()
            #expect(await lease.isCurrent() == false)
            #expect(await transport.acquireReactionsRouteLease() == nil)
            await #expect(throws: CancellationError.self) {
                try await lease.set(
                    sessionKey: "global", agentID: "research", messageID: "saved-1", emoji: "👍", remove: false)
            }
            #expect(await recorder.all().count == requests.count)
        }
    }

    @Test func `reaction events decode transcript identity and typed reactor summaries`() throws {
        let frame = try JSONDecoder().decode(EventFrame.self, from: Data(#"""
        {"type":"event","event":"session.reaction","payload":{
          "sessionKey":"global","agentId":"research","sessionId":"transcript-1","messageId":"saved-1",
          "emoji":"👍","action":"added","actor":{"type":"human","id":"profile-viewer"},
          "reactions":[{"emoji":"👍","count":2,"identities":[
            {"id":"profile-viewer","label":"Alex"},{"id":"profile-other"}]}]
        }}
        """#.utf8))
        guard case let .sessionReaction(event) = OpenClawChatGatewayPayloadCodec.event(from: frame) else {
            Issue.record("Expected a native session reaction event")
            return
        }
        #expect(event == OpenClawChatReactionEvent(
            sessionKey: "global", agentID: "research", sessionID: "transcript-1", messageID: "saved-1",
            reactions: [OpenClawChatReactionSummary(emoji: "👍", count: 2, identities: [
                OpenClawChatReactionIdentity(id: "profile-viewer", label: "Alex"),
                OpenClawChatReactionIdentity(id: "profile-other"),
            ])]))
    }

    @Test @MainActor func `a queued chat retains the chosen project and worktree base`() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let databases = try OpenClawClientDatabases(directoryURL: directory)
        defer { try? databases.close() }
        let store = databases.store(gatewayID: "project-test")
        try await self.withSessionTransport { transport, recorder in
            let model = OpenClawChatViewModel(
                sessionKey: "agent:reviewer:main", transport: transport,
                sessionRoutingContract: "per-sender|main|system", outbox: store)
            defer { model.detachTransport() }
            try #require(model.startNewChatDraft())
            await model.bootstrapTask?.value
            await model.composerDraftSync.load?.value
            let options = ChatProject(
                id: "atlas", name: "Atlas", repository: nil, current: false, worktree: true,
                head: "feature", defaultBranch: "main", branches: ["main", "develop"], isFolder: false)
            model.chooseProject(.init(id: "atlas", name: "Atlas", worktree: false, branch: "feature"))
            model.chooseProject(options.refreshedDestination(model.selectedProject))
            #expect(model.selectedProject?.worktree == true)
            #expect(model.selectedProject?.branch == "main")
            model.chooseProject(.init(id: "atlas", name: "Atlas", worktree: true, branch: "develop"))
            model.chooseProject(options.refreshedDestination(model.selectedProject))
            model.input = "Plan the release"
            model.applyTransportHealth(false)
            await model.send()?.value
            let queued = try #require(await store.loadCommands().first)
            let settings = try #require(queued.newChatSettings)
            #expect(settings.project?.id == "atlas")
            #expect(queued.text == "Plan the release")
            try await model.applyInitialSettings(settings, key: queued.deliverySessionKey, agentID: queued.agentID)
            let requests = await recorder.all().filter { $0.method == "sessions.create" }
            let params = try #require(requests.first?.params)
            #expect(requests.count == 1)
            #expect(params["key"]?.value as? String == queued.deliverySessionKey)
            #expect(params["projectId"]?.value as? String == "atlas")
            #expect(params["worktreeBaseRef"]?.value as? String == "develop")
            #expect(params["worktree"]?.value as? Bool == true)
            #expect(!model.canPickProject)
        }
    }

    @Test func `new session roster preserves selectable choices on its captured connection`() async throws {
        try await self.withSessionTransport { transport, recorder in
            let lease = try #require(await transport.acquireNewSessionRouteLease())
            var roster: OpenClawChatAgentsListResponse?
            try await lease.loadAgents { roster = $0 }
            #expect(roster == OpenClawChatAgentsListResponse(
                defaultId: "system",
                agents: [
                    OpenClawChatAgentChoice(id: "zeta", name: " Zeta ", emoji: "A", workspaceGit: true),
                    OpenClawChatAgentChoice(id: "legacy", name: "Assistant", emoji: "A"),
                    OpenClawChatAgentChoice(id: "alpha", name: "Assistant", emoji: "A", workspaceGit: false),
                ],
                sessionRoutingContract: "per-sender|main|system"))
            await transport.gateway.disconnect()
            await #expect(throws: Error.self) {
                try await lease.loadAgents { _ in Issue.record("Retired roster published") }
            }
            let requests = await recorder.all()
            #expect(requests.map(\.method) == ["agents.list"] + Array(repeating: "agent.identity.get", count: 3))
            #expect(requests.first?.params.isEmpty == true)
            #expect(requests.dropFirst().compactMap { $0.params["agentId"]?.value as? String }.sorted() ==
                ["alpha", "legacy", "zeta"])
        }
    }

    @Test(arguments: [
        ("gateway-a", "gateway-b"),
        (" gateway-a ", "gateway-a"),
        ("gateway-e\u{301}", "gateway-\u{E9}"),
    ])
    func `chat outbox route keeps the exact gateway owner`(owner: String, otherOwner: String) async throws {
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.deviceAuthGatewayID = owner
        options.allowStoredDeviceAuth = false
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://chat-transport-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: GatewayTestWebSocketSession()),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            let matching = IOSGatewayChatTransport(gateway: gateway, outboxGatewayID: owner)
            let foreign = IOSGatewayChatTransport(gateway: gateway, outboxGatewayID: otherOwner)

            #expect(await matching.currentSessionMutationRoute() != nil)
            #expect(await foreign.currentSessionMutationRoute() == nil)
        } catch {
            await gateway.disconnect()
            throw error
        }
        await gateway.disconnect()
    }

    @Test func `only a confirmed complete run avoids the second history read`() throws {
        func needsRead(_ fields: [String: Any]) throws -> Bool {
            var page = fields
            page["sessionKey"] = "main"
            page["inFlightRun"] = ["runId": "run", "text": "Working"]
            let payload = try JSONDecoder().decode(
                OpenClawChatHistoryPayload.self,
                from: JSONSerialization.data(withJSONObject: page))
            return IOSGatewayChatTransport.requiresDefaultOpeningHistoryWindow(payload)
        }
        let complete: [String: Any] = ["hasMore": false, "deltaCursor": "tip", "inFlightRunUnclipped": true]
        #expect(try !needsRead(complete))
        #expect(try needsRead(["hasMore": false, "deltaCursor": "tip"]))
        #expect(try needsRead(["hasMore": false, "inFlightRunUnclipped": true]))
        let partial: [String: Any] = [
            "hasMore": true, "olderCursor": "older", "windowReset": true, "inFlightRunUnclipped": false,
        ]
        for (key, value) in partial {
            var page = complete
            page[key] = value
            #expect(try needsRead(page))
        }
    }

    @Test func `history compatibility rejects only the old unsupported input run field`() {
        let unsupportedField = "invalid chat.history params: at root: unexpected property 'inputRunIds'"
        let cases: [(String, String, String, Bool)] = [
            ("chat.history", "INVALID_REQUEST", unsupportedField, true),
            ("chat.send", "INVALID_REQUEST", unsupportedField, false),
            ("chat.history", "FORBIDDEN", unsupportedField, false),
            (
                "chat.history",
                "INVALID_REQUEST",
                "invalid chat.history params: at root: unexpected property 'cursor'",
                false),
            ("chat.history", "INVALID_REQUEST", "invalid chat.history params: missing sessionKey", false),
            ("chat.history", "INVALID_REQUEST", "\(unsupportedField); missing sessionKey", false),
        ]
        for (method, code, message, expected) in cases {
            let error = GatewayResponseError(method: method, code: code, message: message, details: nil)
            #expect(IOSGatewayChatTransport.isUnsupportedHistoryInputRunIDsError(error) == expected)
        }
        #expect(!IOSGatewayChatTransport.isUnsupportedHistoryInputRunIDsError(URLError(.timedOut)))
    }

    @Test func `composer mutation compatibility preserves legacy controls only for unknown catalogs`() {
        #expect(IOSGatewayChatTransport.composerMutationAvailable(
            methodSupport: nil,
            allowedByScope: false))
        #expect(IOSGatewayChatTransport.composerMutationAvailable(
            methodSupport: true,
            allowedByScope: true))
        #expect(!IOSGatewayChatTransport.composerMutationAvailable(
            methodSupport: true,
            allowedByScope: false))
        #expect(!IOSGatewayChatTransport.composerMutationAvailable(
            methodSupport: false,
            allowedByScope: true))
    }

    @Test func `composer skill owner follows canonical session agent`() {
        let selected = IOSGatewayChatTransport.sessionTarget(
            for: "main",
            selectedAgentID: "reviewer")
        let canonical = IOSGatewayChatTransport.sessionTarget(
            for: "agent:ops:main",
            selectedAgentID: "reviewer")

        #expect(IOSGatewayChatTransport.composerAgentID(for: selected) == "reviewer")
        #expect(IOSGatewayChatTransport.composerAgentID(for: canonical) == "ops")
    }

    private static func composerSkill(source: String, blockedByAgentFilter: Bool) -> OpenClawChatComposerSkill {
        IOSGatewayChatTransport.composerSkill(SkillStatus(
            name: "Weather",
            description: "Forecasts",
            source: source,
            filePath: "/tmp/weather/SKILL.md",
            baseDir: "/tmp/weather",
            skillKey: "weather",
            primaryEnv: nil,
            emoji: nil,
            homepage: nil,
            always: false,
            disabled: false,
            blockedByAgentFilter: blockedByAgentFilter,
            eligible: !blockedByAgentFilter,
            requirements: SkillRequirements(bins: [], env: [], config: []),
            missing: SkillMissing(bins: [], env: [], config: []),
            configChecks: [],
            install: []))
    }

    @Test func `composer skill projection keeps agent filtering session enableable`() {
        let projected = Self.composerSkill(source: "openclaw-managed", blockedByAgentFilter: true)

        #expect(projected.baseEnabled)
        #expect(projected.agentFiltered)
        #expect(!projected.blocked)
    }

    @Test(arguments: [("openclaw-workshop", true), ("openclaw-workspace", false)])
    func `only a learned skill stays on in a chat that saved it as off`(source: String, isOn: Bool) {
        let skill = Self.composerSkill(source: source, blockedByAgentFilter: false)
        let switches = ChatComposerCapabilitySwitches(overrides: .init(skills: ["weather": false]), confirmed: nil)

        #expect(switches.skillEnabled(skill) == isOn)
    }

    @Test func `composer tool projection accepts only MCP tools and preserves inherited denial`() throws {
        let result = ToolsEffectiveResult(
            agentid: "main",
            profile: "default",
            groups: [ToolsEffectiveGroup(
                id: AnyCodable("tools"),
                label: "Tools",
                source: AnyCodable("mixed"),
                tools: [
                    ToolsEffectiveEntry(
                        id: "mcp-github-create-issue",
                        label: "Create issue",
                        description: "",
                        rawdescription: "",
                        source: AnyCodable("mcp"),
                        mcpserver: "github",
                        mcptoolname: "create_issue",
                        deniedbysession: true),
                    ToolsEffectiveEntry(
                        id: "core-spoof",
                        label: "Spoof",
                        description: "",
                        rawdescription: "",
                        source: AnyCodable("core"),
                        mcpserver: "github",
                        mcptoolname: "spoof"),
                ])])

        let tools = try #require(IOSGatewayChatTransport.composerToolsByServer(result)["github"])
        #expect(tools.map(\.name) == ["create_issue"])
        #expect(tools.first?.baseEnabled == true)
        #expect(tools.first?.sessionDenied == true)
    }

    @Test func `connector labels distinguish policy from discovery`() {
        func label(
            _ id: String? = nil, server: String = "docs", listed: Bool = false,
            auth: String? = nil, allowed: Bool = true, loaded: Bool = true) -> String
        {
            let notice = id.map { ToolsEffectiveNotice(
                id: $0, severity: AnyCodable("info"), message: "fixture", servers: [server]) }
            let catalog = ToolsEffectiveResult(
                agentid: "main", profile: "default", groups: [], notices: notice.map { [$0] })
            let status = IOSGatewayChatTransport.composerConnectorStatus(
                server: "docs", catalog: loaded ? catalog : nil, hasTools: listed, auth: auth)
            return OpenClawChatComposerConnector(name: "docs", baseEnabled: true, tools: [], status: status)
                .listLabel(allowed: allowed)
        }
        #expect(label("mcp-not-yet-connected") == "Not connected yet")
        #expect(label("mcp-not-yet-listed") == "Tools pending")
        #expect(label("mcp-stale-catalog") == "Tools pending")
        #expect(label(listed: true) == "Tools listed")
        #expect(label("mcp-server-diagnostic:docs", listed: true) == "Failing")
        #expect(label("mcp-server-diagnostic:other", server: "other", listed: true) == "Tools listed")
        #expect(label(auth: "unauthenticated") == "Sign-in required")
        #expect(label(listed: true, auth: "requires-authorization") == "Sign-in required")
        #expect(label(auth: "pending-authorization") == "Sign-in pending")
        #expect(label(auth: "authorized") == "No tools")
        #expect(label(loaded: false) == "Allowed")
        #expect(label(listed: true, allowed: false) == "Blocked")
    }

    @Test func `model patch result decodes authoritative Luna thinking state`() throws {
        let data = Data(
            #"""
            {
              "entry":{"thinkingLevel":"ultra"},
              "resolved":{
                "modelProvider":"openai",
                "model":"gpt-5.6-luna",
                "thinkingLevel":"max",
                "thinkingLevels":[{"id":"off","label":"off"},{"id":"max","label":"max"}]
              }
            }
            """#.utf8)

        let result = try IOSGatewayChatTransport.decodeModelPatchResult(data)

        #expect(result.modelProvider == "openai")
        #expect(result.model == "gpt-5.6-luna")
        #expect(result.thinkingLevel == "max")
        #expect(result.thinkingLevels?.map(\.id) == ["off", "max"])
    }

    @Test func `live routing guard permits an identity still loading`() {
        #expect(OpenClawChatSessionRoutingContract.expectedValue(
            nil,
            serverSupportsGuard: true) == nil)
        #expect(OpenClawChatSessionRoutingContract.expectedValue(
            " per-sender|main|reviewer ",
            serverSupportsGuard: true) == "per-sender|main|reviewer")
        #expect(OpenClawChatSessionRoutingContract.expectedValue(
            "per-sender|main|reviewer",
            serverSupportsGuard: false) == nil)
    }

    @Test func `routing contract round trips a delimited legacy main key`() throws {
        let contract = try #require(OpenClawChatSessionRoutingContract.make(
            scope: "per-sender",
            mainKey: "team|primary",
            defaultAgentID: "main"))
        let components = try #require(OpenClawChatSessionRoutingContract.parse(contract))
        #expect(components.scope == "per-sender")
        #expect(components.mainKey == "team|primary")
        #expect(components.defaultAgentID == "main")
    }

    @Test func `hello advertises guarded chat send capability`() throws {
        let data = Data(
            #"""
            {
              "type":"hello-ok",
              "protocol":4,
              "server":{"version":"test","connId":"test"},
              "features":{"methods":[],"events":[],"capabilities":["chat-send-routing-contract","session-scoped-chat-metadata","session-unread-ack-contract"]},
              "snapshot":{
                "presence":[],
                "health":{},
                "stateVersion":{"presence":0,"health":0},
                "uptimeMs":0
              },
              "auth":{},
              "policy":{}
            }
            """#.utf8)
        let hello = try JSONDecoder().decode(HelloOk.self, from: data)
        #expect(hello.supportsServerCapability(.chatSendRoutingContract))
        #expect(hello.supportsServerCapability(.sessionScopedChatMetadata))
        #expect(hello.supportsServerCapability(.sessionUnreadAckContract))
        #expect(!hello.supportsServerCapability(.sessionSettingsContract))
        #expect(!hello.supportsServerCapability(.sessionSettingsCAS))

        let currentData = Data(
            String(decoding: data, as: UTF8.self)
                .replacingOccurrences(
                    of: "session-unread-ack-contract\"]",
                    with: "session-unread-ack-contract\",\"session-settings-contract\",\"session-settings-cas-v1\"]")
                .utf8)
        let current = try JSONDecoder().decode(HelloOk.self, from: currentData)
        #expect(current.supportsServerCapability(.sessionSettingsContract))
        #expect(current.supportsServerCapability(.sessionSettingsCAS))
    }

    @Test func `session mutations dispatch normalized selected agent targets`() async throws {
        try await self.withSessionTransport { transport, recorder in
            for key in ["Matrix:Channel:Room", "global", "agent:ops:main"] {
                try await transport.patchSession(key: key, pinned: true)
                try await transport.deleteSession(key: key)
                _ = try await transport.forkSession(parentKey: key, fromLastCompleted: false)
            }

            let requests = await recorder.all()
            #expect(requests.map(\.method) == Array(
                repeating: ["sessions.patch", "sessions.delete", "sessions.create"],
                count: 3).flatMap(\.self))

            for (offset, expectedKey, expectedMutationAgentID, expectedForkAgentID) in [
                (0, "agent:reviewer:Matrix:Channel:Room", nil, "reviewer"),
                (3, "global", "reviewer", "reviewer"),
                (6, "agent:ops:main", nil, "ops"),
            ] as [(Int, String, String?, String?)] {
                let patch = requests[offset].params
                #expect(patch["key"]?.value as? String == expectedKey)
                #expect(patch["agentId"]?.value as? String == expectedMutationAgentID)
                #expect(patch["pinned"]?.value as? Bool == true)

                let delete = requests[offset + 1].params
                #expect(delete["key"]?.value as? String == expectedKey)
                #expect(delete["agentId"]?.value as? String == expectedMutationAgentID)
                #expect(delete["deleteTranscript"]?.value as? Bool == true)

                let fork = requests[offset + 2].params
                #expect(fork["parentSessionKey"]?.value as? String == expectedKey)
                #expect(fork["agentId"]?.value as? String == expectedForkAgentID)
                #expect(fork["fork"]?.value as? Bool == true)
            }
        }
    }

    @Test func `archive and restore carry the observed session identity`() async throws {
        try await self.withSessionTransport { transport, recorder in
            try await transport.patchSession(
                key: "global",
                expectedSessionID: " session-a ",
                archived: true)
            try await transport.patchSession(
                key: "global",
                expectedSessionID: "session-a",
                archived: false)

            let requests = await recorder.all()
            #expect(requests.map(\.method) == ["sessions.patch", "sessions.patch"])
            #expect(requests.allSatisfy { $0.params["key"]?.value as? String == "global" })
            #expect(requests.allSatisfy { $0.params["agentId"]?.value as? String == "reviewer" })
            #expect(requests.allSatisfy { $0.params["expectedSessionId"]?.value as? String == "session-a" })
            #expect(requests[0].params["archived"]?.value as? Bool == true)
            #expect(requests[1].params["archived"]?.value as? Bool == false)
        }
    }

    @Test func `snooze and wake carry the observed session identity`() async throws {
        try await self.withSessionTransport { transport, recorder in
            try await transport.patchSession(
                key: "global",
                expectedSessionID: " session-a ",
                snoozedUntil: .until(Date(timeIntervalSince1970: 2_000_000_000.125)))
            let erasedTransport: any OpenClawChatTransport = transport
            try await erasedTransport.patchSession(
                key: "global",
                expectedSessionID: "session-a",
                snoozedUntil: .wake)

            let requests = await recorder.all()
            try #require(requests.count == 2)
            #expect(requests.map(\.method) == ["sessions.patch", "sessions.patch"])
            #expect(requests.allSatisfy { $0.params["key"]?.value as? String == "global" })
            #expect(requests.allSatisfy { $0.params["agentId"]?.value as? String == "reviewer" })
            #expect(requests.allSatisfy { $0.params["expectedSessionId"]?.value as? String == "session-a" })
            #expect(requests[0].params["snoozedUntil"]?.value as? Int == 2_000_000_000_125)
            #expect(requests[1].params["snoozedUntil"]?.value is NSNull)
        }
    }

    @Test func `thinking changes dispatch through selected agent session target`() async throws {
        try await self.withSessionTransport { transport, recorder in
            try await transport.setSessionThinking(sessionKey: "global", thinkingLevel: "high")

            let request = try #require(await recorder.all().first)
            #expect(request.method == "sessions.patch")
            #expect(request.params["key"]?.value as? String == "global")
            #expect(request.params["agentId"]?.value as? String == "reviewer")
            #expect(request.params["thinkingLevel"]?.value as? String == "high")
        }
    }

    @Test func `write-scoped operators can change thinking and fast mode but not tool details`() async throws {
        try await self.withSessionTransport { transport, _ in
            let catalog = await transport.loadComposerCapabilityCatalog(
                sessionKey: "main", agentID: nil, isLocalDraft: false)
            // sessions.patch accepts thinkingLevel and fastMode with operator.write, as it does model;
            // verboseLevel still needs operator.admin.
            #expect(catalog.modelMutationAvailable)
            #expect(catalog.effortMutationAvailable)
            #expect(!catalog.verboseMutationAvailable)
        }
    }

    @Test(arguments: [
        ("operator.admin", ["skills.workshop.archive"], #"{"runtimeConfig":{}}"#, "reviewer", true),
        ("operator.write", ["skills.workshop.archive"], #"{"runtimeConfig":{}}"#, "reviewer", false),
        ("operator.admin", [], #"{"runtimeConfig":{}}"#, "reviewer", false),
        ("operator.admin", ["skills.workshop.archive"], #"{"runtimeConfig":{}}"#, "main", false),
        (
            "operator.admin",
            ["skills.workshop.archive"],
            #"{"runtimeConfig":{"gateway":{"controlUi":{"enabled":false}}}}"#,
            "reviewer",
            false),
    ])
    func `archiving a learned skill is suggested only when Workshop can do it`(
        scope: String,
        methods: [String],
        config: String,
        defaultAgent: String,
        isAvailable: Bool) async throws
    {
        try await self.withSessionTransport(
            scopes: [scope],
            extraMethods: methods,
            config: config,
            mainSessionKey: "agent:\(defaultAgent):main")
        { transport, _ in
            let catalog = await transport.loadComposerCapabilityCatalog(
                sessionKey: "main", agentID: nil, isLocalDraft: false)
            #expect(catalog.learnedSkillArchiveAvailable == isAvailable)
        }
    }

    @Test func `advanced session creation forwards agent worktree and base ref`() async throws {
        try await self.withSessionTransport { transport, recorder in
            let created = try await transport.createSession(
                key: "agent:builder:ios-new",
                label: "Build",
                agentID: " Builder ",
                parentSessionKey: "agent:builder:main",
                worktree: true,
                worktreeBaseRef: " origin/release ")

            #expect(created.key == "forked")
            let request = try #require(await recorder.all().first)
            #expect(request.method == "sessions.create")
            #expect(request.params["key"]?.value as? String == "agent:builder:ios-new")
            #expect(request.params["label"]?.value as? String == "Build")
            #expect(request.params["agentId"]?.value as? String == "builder")
            #expect(request.params["parentSessionKey"]?.value as? String == "agent:builder:main")
            #expect(request.params["worktree"]?.value as? Bool == true)
            #expect(request.params["worktreeBaseRef"]?.value as? String == "origin/release")
        }
    }

    @Test func `verbosity patches preserve set and clear values`() async throws {
        try await self.withSessionTransport { transport, recorder in
            _ = try await transport.patchSessionSettings(
                sessionKey: "global",
                agentID: nil,
                patch: OpenClawChatSessionSettingsPatch(verboseLevel: .some("full")))
            _ = try await transport.patchSessionSettings(
                sessionKey: "global",
                agentID: nil,
                patch: OpenClawChatSessionSettingsPatch(verboseLevel: .some(nil)))

            let requests = await recorder.all()
            #expect(requests.count == 2)
            #expect(requests.allSatisfy { $0.method == "sessions.patch" })
            #expect(requests.allSatisfy { $0.params["key"]?.value as? String == "global" })
            #expect(requests.allSatisfy { $0.params["agentId"]?.value as? String == "reviewer" })
            #expect(requests[0].params["verboseLevel"]?.value as? String == "full")
            #expect(requests[1].params["verboseLevel"]?.value is NSNull)
            #expect(requests.allSatisfy { $0.params["model"] == nil })
            #expect(requests.allSatisfy { $0.params["thinkingLevel"] == nil })
        }
    }

    @Test func `fast mode patches preserve boolean and explicit null`() async throws {
        try await self.withSessionTransport { transport, recorder in
            _ = try await transport.patchSessionSettings(
                sessionKey: "global",
                agentID: nil,
                patch: OpenClawChatSessionSettingsPatch(fastMode: .some(.on)))
            _ = try await transport.patchSessionSettings(
                sessionKey: "global",
                agentID: nil,
                patch: OpenClawChatSessionSettingsPatch(fastMode: .some(nil)))

            let requests = await recorder.all()
            #expect(requests.count == 2)
            #expect(requests[0].params["fastMode"]?.value as? Bool == true)
            #expect(requests[1].params["fastMode"]?.value is NSNull)
            #expect(requests.allSatisfy { $0.params["verboseLevel"] == nil })
        }
    }

    @Test(arguments: [true, false, nil] as [Bool?])
    func `session mutation leases preserve advertised and omitted read capabilities`(
        unreadAckAdvertisement: Bool?) async throws
    {
        try await self.withSessionTransport(unreadAckAdvertisement: unreadAckAdvertisement) { transport, recorder in
            let lease = try #require(await transport.acquireSessionMutationRouteLease())
            try await lease.patchSession(
                key: "global",
                label: nil,
                category: nil,
                pinned: true,
                archived: nil,
                unread: nil)
            try await lease.patchSession(
                key: "global",
                label: nil,
                category: nil,
                pinned: nil,
                archived: nil,
                unread: true)
            for marker in [nil, .some(nil), .some(1234.5)] as [Double??] {
                try await lease.patchSession(
                    key: "global",
                    expectedMarkedUnreadAt: marker,
                    label: nil,
                    category: nil,
                    pinned: nil,
                    archived: nil,
                    unread: false)
            }

            let requests = await recorder.all()
            try #require(requests.count == 5)
            #expect(requests.allSatisfy { $0.method == "sessions.patch" })
            #expect(requests.allSatisfy { $0.params["key"]?.value as? String == "global" })
            #expect(requests.allSatisfy { $0.params["agentId"]?.value as? String == "reviewer" })
            #expect(requests[0].params["pinned"]?.value as? Bool == true)
            #expect(requests[0].params["unread"] == nil)
            #expect(requests[1].params["unread"]?.value as? Bool == true)
            if unreadAckAdvertisement == true {
                #expect(requests[2].params["expectedMarkedUnreadAt"] == nil)
                #expect(requests[3].params["expectedMarkedUnreadAt"]?.value is NSNull)
                #expect(requests[4].params["expectedMarkedUnreadAt"]?.value as? Double == 1234.5)
            } else {
                #expect(requests.allSatisfy { $0.params["expectedMarkedUnreadAt"] == nil })
            }
            #expect(requests.dropFirst(2).allSatisfy { $0.params["unread"]?.value as? Bool == false })
        }
    }

    @Test @MainActor func `source context refreshes after invalidation and retires with its physical route`() async throws {
        let recorder = RequestRecorder()
        let socketSession = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0 else { return }
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: throw URLError(.cannotParseResponse)
                }
                let request = try await recorder.record(data)
                let path = sendIndex == 1 ? "/first" : "/second"
                socket.emitReceiveSuccess(.data(Data(
                    #"{"type":"res","id":"\#(request.id)","ok":true,"payload":{"runtimeConfig":{"gateway":{"controlUi":{"basePath":"\#(path)","automaticallyFetchFavicons":false}}}}}"#
                        .utf8)))
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect", methods: ["config.get"]))
            })
        })
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        options.deviceAuthGatewayID = "source-resource-test"
        let url = try #require(URL(string: "ws://source-resource-test.invalid"))
        let config = GatewayConnectConfig(
            url: url,
            stableID: "source-resource-test",
            token: nil,
            bootstrapToken: nil,
            password: nil,
            nodeOptions: options)
        let loader = IOSSourceResourceLoader(gateway: gateway, connectionProvider: {
            IOSMediaArtifactLoader.Connection(config: config, gatewayID: "source-resource-test", customHeaders: [:])
        })
        do {
            try await gateway.connect(
                url: url,
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
            let route = try #require(await gateway.currentRoute())
            let context = await loader.loadContext(ifCurrentRoute: route)
            #expect(context?.basePath == "/first")
            #expect(context?.automaticallyFetchFavicons == false)
            #expect(await loader.loadContext(ifCurrentRoute: route) == context)
            #expect(await recorder.all().count == 1)

            await loader.invalidate()
            #expect(await loader.loadContext(ifCurrentRoute: route)?.basePath == "/second")
            await gateway.disconnect()
            #expect(await loader.loadContext(ifCurrentRoute: route) == nil)
            #expect(await loader.loadFavicon(host: "docs.example.com", ifCurrentRoute: route) == nil)
            #expect(await recorder.all().map(\.method) == ["config.get", "config.get"])
        } catch {
            await gateway.disconnect()
            throw error
        }
    }

    @Test func `requests fail fast when gateway not connected`() async {
        let gateway = GatewayNodeSession()
        let transport = IOSGatewayChatTransport(gateway: gateway)

        do {
            _ = try await transport.requestHistory(sessionKey: "node-test")
            Issue.record("Expected requestHistory to throw when gateway not connected")
        } catch {}

        do {
            _ = try await transport.sendMessage(
                sessionKey: "node-test",
                message: "hello",
                thinking: "low",
                idempotencyKey: "idempotency",
                attachments: [])
            Issue.record("Expected sendMessage to throw when gateway not connected")
        } catch {}

        do {
            _ = try await transport.sendMessage(
                sessionKey: "node-test",
                agentID: "main",
                expectedSessionRoutingContract: "per-sender|main|main",
                message: "hello",
                thinking: "low",
                idempotencyKey: "guarded-idempotency",
                attachments: [])
            Issue.record("Expected guarded sendMessage to fail before dispatch")
        } catch is OpenClawChatTransportSendError {
            // Expected: a missing route never reached chat.send.
        } catch {
            Issue.record("Expected a typed pre-dispatch failure, got \(error)")
        }

        do {
            _ = try await transport.requestHealth(timeoutMs: 250)
            Issue.record("Expected requestHealth to throw when gateway not connected")
        } catch {}

        do {
            try await transport.resetSession(sessionKey: "node-test")
            Issue.record("Expected resetSession to throw when gateway not connected")
        } catch {}

        do {
            try await transport.setActiveSessionKey("node-test")
            Issue.record("Expected setActiveSessionKey to throw when gateway not connected")
        } catch {}
    }

    @Test func `maps session message event to session message`() {
        let payload = AnyCodable([
            "sessionKey": AnyCodable("agent:main:main"),
            "agentId": AnyCodable("main"),
            "messageId": AnyCodable("msg-1"),
            "messageSeq": AnyCodable(7),
            "message": AnyCodable([
                "role": AnyCodable("assistant"),
                "content": AnyCodable([
                    AnyCodable([
                        "type": AnyCodable("text"),
                        "text": AnyCodable("agent reply"),
                    ]),
                ]),
                "timestamp": AnyCodable(1234.5),
            ]),
        ])
        let frame = EventFrame(
            type: "event",
            event: "session.message",
            payload: payload,
            seq: 1,
            stateversion: nil)
        let mapped = OpenClawChatGatewayPayloadCodec.event(from: frame)

        switch mapped {
        case let .sessionMessage(message):
            #expect(message.sessionKey == "agent:main:main")
            #expect(message.agentId == "main")
            #expect(message.messageId == "msg-1")
            #expect(message.messageSeq == 7)
            #expect(message.message?.role == "assistant")
            #expect(message.message?.content.first?.text == "agent reply")
            #expect(message.message?.transcriptMessageID == "msg-1")
        default:
            Issue.record("expected .sessionMessage from session.message event, got \(String(describing: mapped))")
        }
    }

    @Test @MainActor func `canonical transcript identity deduplicates replayed assistant messages`() {
        let original = Self.canonicalAssistantMessage(timestamp: 1234.5)
        let replay = Self.canonicalAssistantMessage(timestamp: 5678.5)

        let messages = OpenClawChatViewModel.dedupeMessages([original, replay])

        #expect(messages.count == 1)
        #expect(messages.first?.transcriptMessageID == "canonical-assistant-1")
    }

    @Test @MainActor func `distinct transcript identities preserve identical assistant replies`() {
        let first = Self.canonicalAssistantMessage(timestamp: 1234.5)
        let second = Self.canonicalAssistantMessage(
            timestamp: 1234.5,
            transcriptMessageID: "canonical-assistant-2")

        let messages = OpenClawChatViewModel.dedupeMessages([first, second])

        #expect(messages.count == 2)
        #expect(messages.map(\.transcriptMessageID) == ["canonical-assistant-1", "canonical-assistant-2"])
    }

    @Test @MainActor func `history reconciles a replay by its canonical transcript identity`() {
        let original = Self.canonicalAssistantMessage(timestamp: 1234.5)
        let replay = Self.canonicalAssistantMessage(timestamp: 5678.5)

        let messages = OpenClawChatViewModel.reconcileMessageIDs(
            previous: [original],
            incoming: [replay])

        #expect(messages.count == 1)
        #expect(messages.first?.id == original.id)
        #expect(messages.first?.timestamp == replay.timestamp)
        #expect(messages.first?.transcriptMessageID == "canonical-assistant-1")
    }

    @Test @MainActor func `canonical adoption keeps the durable transcript identity`() {
        let existing = OpenClawChatMessage(
            role: "assistant",
            content: [Self.assistantText],
            timestamp: 1234.5)
        let incoming = Self.canonicalAssistantMessage(timestamp: 5678.5)

        let adopted = OpenClawChatViewModel.adoptingCanonicalMessage(incoming, over: existing)

        #expect(adopted.id == existing.id)
        #expect(adopted.timestamp == incoming.timestamp)
        #expect(adopted.transcriptMessageID == "canonical-assistant-1")
    }

    @Test @MainActor func `user idempotency still reconciles an optimistic canonical echo`() {
        let original = OpenClawChatMessage(
            role: "user",
            content: [Self.assistantText],
            timestamp: 1234.5,
            idempotencyKey: "run-1:user")
        let echo = OpenClawChatMessage(
            role: "user",
            content: [Self.assistantText],
            timestamp: 5678.5,
            transcriptMessageID: "canonical-user-1",
            idempotencyKey: "run-1:user")

        let messages = OpenClawChatViewModel.reconcileMessageIDs(
            previous: [original],
            incoming: [echo])

        #expect(messages.count == 1)
        #expect(messages.first?.id == original.id)
        #expect(messages.first?.transcriptMessageID == "canonical-user-1")
    }

    private static var assistantText: OpenClawChatMessageContent {
        OpenClawChatMessageContent(
            type: "text",
            text: "agent reply",
            mimeType: nil,
            fileName: nil,
            content: nil)
    }

    private static func canonicalAssistantMessage(
        timestamp: Double,
        transcriptMessageID: String = "canonical-assistant-1") -> OpenClawChatMessage
    {
        OpenClawChatMessage(
            role: "assistant",
            content: [self.assistantText],
            timestamp: timestamp,
            transcriptMessageID: transcriptMessageID)
    }

    @Test func `maps sessions changed event to authoritative refresh signal`() {
        let payload = AnyCodable([
            "sessionKey": AnyCodable("agent:main:main"),
            "agentId": AnyCodable("main"),
            "reason": AnyCodable("command-metadata"),
        ])
        let frame = EventFrame(
            type: "event",
            event: "sessions.changed",
            payload: payload,
            seq: 1,
            stateversion: nil)

        let mapped = OpenClawChatGatewayPayloadCodec.event(from: frame)
        guard case let .sessionsChanged(change) = mapped else {
            Issue.record("expected .sessionsChanged, got \(String(describing: mapped))")
            return
        }
        #expect(change == .init(
            sessionKey: "agent:main:main",
            agentId: "main",
            reason: "command-metadata"))
    }

    @Test func `maps chat event to chat`() {
        let payload = AnyCodable([
            "runId": AnyCodable("run-1"),
            "sessionKey": AnyCodable("main"),
            "state": AnyCodable("final"),
        ])
        let frame = EventFrame(type: "event", event: "chat", payload: payload, seq: 1, stateversion: nil)
        let mapped = OpenClawChatGatewayPayloadCodec.event(from: frame)

        switch mapped {
        case let .chat(chat):
            #expect(chat.runId == "run-1")
            #expect(chat.sessionKey == "main")
            #expect(chat.state == "final")
        default:
            Issue.record("expected .chat from chat event, got \(String(describing: mapped))")
        }
    }

    @Test func `maps unknown event to nil`() {
        let frame = EventFrame(
            type: "event",
            event: "unknown",
            payload: AnyCodable(["a": AnyCodable(1)]),
            seq: 1,
            stateversion: nil)
        let mapped = OpenClawChatGatewayPayloadCodec.event(from: frame)
        #expect(mapped == nil)
    }

    @Test(arguments: [(rows: 5, hasMore: true, reads: 1), (2, true, 2), (2, false, 1)])
    func `the Watch preview loads the whole page only when the latest messages have too few rows`(
        rows: Int, hasMore: Bool, reads: Int) async throws
    {
        let limits = Mutex([Int?]())
        let gateway = GatewayNodeSession()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { socket, message, _ in
                let data: Data = switch message {
                case let .data(value): value
                case let .string(value): Data(value.utf8)
                @unknown default: Data()
                }
                let frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                guard frame["method"] as? String == "chat.history" else { return }
                let limit = (frame["params"] as? [String: Any])?["limit"] as? Int
                limits.withLock { $0.append(limit) }
                let messages = (0..<(limit == nil ? 5 : rows)).map { index in
                    ["role": "assistant", "timestamp": index, "content": [["type": "text", "text": "Row \(index)"]]]
                        as [String: Any]
                }
                try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                    "type": "res", "id": #require(frame["id"] as? String), "ok": true,
                    "payload": ["sessionKey": "agent:main:main", "messages": messages, "hasMore": hasMore],
                ])))
            }, receiveHook: { socket, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect"))
            })
        })
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        try await gateway.connect(
            url: #require(URL(string: "ws://watch-preview-test.invalid")),
            credentials: .init(),
            connectOptions: options,
            sessionBox: WebSocketSessionBox(session: session),
            onConnected: {},
            onDisconnected: { _ in },
            onInvoke: { BridgeInvokeResponse(id: $0.id, ok: true) })
        let items = try await IOSGatewayChatTransport(gateway: gateway, globalAgentId: "main")
            .watchPreview(sessionKey: "agent:main:main")
        await gateway.disconnect()
        #expect(items.count == (reads == 2 ? 5 : rows))
        #expect(limits.withLock { $0 } == Array([40, nil].prefix(reads)))
    }
}

struct LocalFixtureChatTransportTests {
    @Test(arguments: [
        (LocalChatFixture.appleReviewDemo, ["main"]),
        (LocalChatFixture.appScreenshots, ["main", "research", "automation"]),
    ])
    @MainActor func `new session options expose fixture agents and create the selected session`(
        fixture: LocalChatFixture,
        expectedAgentIDs: [String]) async throws
    {
        let transport = LocalFixtureChatTransport(fixture: fixture)
        let route = try #require(await transport.acquireNewSessionRouteLease())
        var response: OpenClawChatAgentsListResponse?
        try await route.loadAgents { response = $0 }
        let catalog = try #require(response)

        #expect(catalog.defaultId == fixture.defaultAgentID)
        #expect(catalog.agents.map(\.id) == expectedAgentIDs)
        #expect(catalog.agents.allSatisfy { $0.workspaceGit == false })
        let selectedAgentID = try #require(catalog.agents.last?.id)
        let created = try await route.createSession(
            key: "fixture-selected-agent",
            label: nil,
            agentID: selectedAgentID,
            parentSessionKey: nil,
            worktree: nil,
            worktreeBaseRef: nil)
        #expect(created.key == "fixture-selected-agent")
    }

    @Test func `new session options reject unavailable agents and worktrees`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appScreenshots)
        let route = try #require(await transport.acquireNewSessionRouteLease())

        await #expect(throws: NSError.self) {
            try await route.createSession(
                key: "unknown-agent",
                label: nil,
                agentID: "missing",
                parentSessionKey: nil,
                worktree: nil,
                worktreeBaseRef: nil)
        }
        await #expect(throws: NSError.self) {
            try await route.createSession(
                key: "unsupported-worktree",
                label: nil,
                agentID: "main",
                parentSessionKey: nil,
                worktree: true,
                worktreeBaseRef: "main")
        }
    }

    @Test func `sent user turn carries gateway idempotency metadata`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appleReviewDemo)

        _ = try await transport.sendMessage(
            sessionKey: "main",
            message: "hello",
            thinking: "auto",
            idempotencyKey: "fixture-run",
            attachments: [])
        let history = try await transport.requestHistory(sessionKey: "main")
        let decoded = try #require(history.messages).compactMap { payload -> OpenClawChatMessage? in
            guard let data = try? JSONEncoder().encode(payload) else { return nil }
            return try? JSONDecoder().decode(OpenClawChatMessage.self, from: data)
        }

        #expect(decoded.last(where: { $0.role == "user" })?.idempotencyKey == "fixture-run:user")
    }

    @Test func `Apple Review fixture persists capability mutations into session readback`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appleReviewDemo)
        #expect(transport.supportsComposerCapabilities)
        let catalog = await transport.loadComposerCapabilityCatalog(
            sessionKey: "main", agentID: "main", isLocalDraft: false)
        #expect(catalog.permissionMutationAvailable)
        #expect(catalog.toolOverrideMutationAvailable)
        let overrides = OpenClawChatSessionToolOverrides(
            webSearch: false,
            skills: ["autoreview": false],
            mcpServers: ["GitHub": false])

        _ = try await transport.patchSessionSettings(
            sessionKey: "main",
            agentID: "main",
            patch: OpenClawChatSessionSettingsPatch(
                expectedSessionID: "apple-review-demo-main",
                permissionMode: .some(.workspace),
                toolOverrides: .some(overrides)))

        let session = try #require(
            try await transport.listSessions(limit: nil, search: nil, archived: false).sessions.first)
        #expect(session.permissionMode == .workspace)
        #expect(session.toolOverrides == overrides)
    }
}

extension IOSGatewayChatTransportTests {
    @Test(arguments: [nil, "tip-1"] as [String?], ["none", "maxBytes", "other", "offset", "receipts"])
    func `history pages preserve cursor budgets and decode delta envelopes`(
        cursor: String?, rejection: String) async throws
    {
        let receiptRead = rejection == "receipts" && cursor == nil
        let recorder = ProgressRequestRecorder()
        let socketSession = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(
                sendHook: { socket, message, sendIndex in
                    guard sendIndex > 0 else { return }
                    let data: Data = switch message {
                    case let .data(value): value
                    case let .string(value): Data(value.utf8)
                    @unknown default: throw URLError(.cannotParseResponse)
                    }
                    let frame = try #require(JSONSerialization
                        .jsonObject(with: data) as? [String: Any])
                    let id = try #require(frame["id"] as? String)
                    let params = try #require(frame["params"] as? [String: Any])
                    #expect(frame["method"] as? String == "chat.history")
                    try await recorder.append(JSONSerialization.data(withJSONObject: params))
                    if receiptRead, params["inputRunIds"] != nil {
                        #expect(params["maxBytes"] == nil)
                        try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                            id: id,
                            code: "INVALID_REQUEST",
                            message: "invalid chat.history params: at root: unexpected property 'inputRunIds'",
                            details: [:])))
                        return
                    }
                    if ["maxBytes", "other"].contains(rejection), await recorder.snapshot().count == 1 {
                        let field = rejection == "maxBytes" ? "maxBytes" : "sessionKey"
                        try socket.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.errorResponseData(
                            id: id,
                            code: "INVALID_REQUEST",
                            message: "invalid chat.history params: at root: unexpected property '\(field)'",
                            details: [:])))
                        return
                    }
                    if rejection == "offset", cursor == nil, params["maxBytes"] != nil {
                        let payload: [String: Any] = [
                            "sessionKey": "agent:main:main", "messages": [], "hasMore": true, "nextOffset": 32,
                        ]
                        try socket.emitReceiveSuccess(.data(JSONSerialization.data(withJSONObject: [
                            "type": "res", "id": id, "ok": true, "payload": payload,
                        ])))
                        return
                    }
                    let payload = #"""
                    {
                      "kind":"delta","deltaCursor":"tip-2",
                      "messages":[{"sessionKey":"agent:main:main","messageId":"m2",
                        "message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}],
                      "sessionInfo":{"hasActiveRun":false}
                    }
                    """#
                    socket
                        .emitReceiveSuccess(
                            .data(
                                Data(
                                    #"{"type":"res","id":"\#(id)","ok":true,"payload":\#(payload)}"#
                                        .utf8)))
                },
                receiveHook: { socket, receiveIndex in
                    if receiveIndex ==
                        0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                    return .data(GatewayWebSocketTestSupport.connectOkData(
                        id: socket.snapshotConnectRequestID() ?? "connect",
                        methods: ["chat.history"]))
                })
        })
        let gateway = GatewayNodeSession()
        var options = GatewayWebSocketTestSupport.identityFreeOperatorConnectOptions
        options.allowStoredDeviceAuth = false
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://history-test.invalid")),
                credentials: .init(),
                connectOptions: options,
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { BridgeInvokeResponse(
                    id: $0.id,
                    ok: true) })
            let transport = IOSGatewayChatTransport(
                gateway: gateway,
                globalAgentId: "main")
            let shouldFail = rejection == "other" || (rejection == "maxBytes" && cursor != nil)
            do {
                let payload = if receiptRead {
                    try await transport.requestHistory(sessionKey: "main", cursor: nil, inputRunIDs: ["run-1"])
                } else if let cursor {
                    try await transport.requestHistory(sessionKey: "main", cursor: cursor)
                } else {
                    try await transport.requestHistory(sessionKey: "main")
                }
                #expect(!shouldFail)
                #expect(payload.kind == "delta")
                #expect(payload.deltaCursor == "tip-2")
                #expect(payload.messages?.count == 1)
            } catch let error as GatewayResponseError {
                #expect(shouldFail)
                #expect(error.code == "INVALID_REQUEST")
            }
            let requests = await recorder.snapshot()
            let retried = (["maxBytes", "offset"].contains(rejection) && cursor == nil) || receiptRead
            try #require(requests.count == (retried ? 2 : 1))
            let data = try #require(requests.first)
            let params = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            if let cursor {
                #expect(params["cursor"] as? String == cursor)
            } else {
                #expect(params["cursor"] == nil)
            }
            #expect(params["maxBytes"] as? Int == (receiptRead || cursor != nil ? nil : 256 * 1024))
            #expect(params["limit"] == nil)
            if retried {
                var expected = params
                expected.removeValue(forKey: receiptRead ? "inputRunIds" : "maxBytes")
                let retry = try #require(JSONSerialization.jsonObject(with: requests[1]) as? [String: Any])
                #expect(NSDictionary(dictionary: retry).isEqual(to: expected))
            }
            await gateway.disconnect()
        } catch {
            await gateway.disconnect()
            throw error
        }
    }
}
