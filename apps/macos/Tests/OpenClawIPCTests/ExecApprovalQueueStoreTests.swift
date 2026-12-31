import ConcurrencyExtras
import Foundation
import OpenClawProtocol
import Testing
@testable import OpenClaw
@testable import OpenClawKit

private struct ApprovalFixtureRequest: Encodable, Sendable {
    struct Command: Encodable, Sendable {
        let command: String?
        let title: String?
        let description: String?
        let sessionKey: String?
        let allowedDecisions: [String]?
        let cwd: String?
        let warningText: String?
        let host: String?
    }

    let id: String
    let request: Command
    let createdAtMs: Int
    let expiresAtMs: Int

    init(
        id: String,
        sessionKey: String? = "main",
        command: String? = "echo safe",
        title: String? = nil,
        description: String? = nil,
        createdOffsetMs: Int = 0,
        createdAtMs: Int? = nil,
        expiresOffsetMs: Int = 60000,
        allowedDecisions: [String]? = nil,
        cwd: String? = nil,
        warningText: String? = nil)
    {
        let nowMs = Int(Date().timeIntervalSince1970 * 1000)
        self.id = id
        self.request = Command(
            command: command,
            title: title,
            description: description,
            sessionKey: sessionKey,
            allowedDecisions: allowedDecisions,
            cwd: cwd,
            warningText: warningText,
            host: warningText == nil ? nil : "gateway")
        self.createdAtMs = createdAtMs ?? nowMs + createdOffsetMs
        self.expiresAtMs = nowMs + expiresOffsetMs
    }

    var json: String {
        get throws {
            try #require(String(data: JSONEncoder().encode(self), encoding: .utf8))
        }
    }
}

private struct ApprovalGatewayRequest: Sendable {
    let gatewayURL: URL
    let id: String
    let method: String
    let approvalId: String?
    let decision: String?
    let kind: String?
}

private actor ApprovalGatewayRequestLog {
    private var makeListedRequests: @Sendable () -> [ApprovalFixtureRequest]
    private var makeListedPluginRequests: @Sendable () -> [ApprovalFixtureRequest]
    private let presentation: @Sendable (String) -> String?
    private var makeListedSystemRequests: @Sendable () -> [ApprovalFixtureRequest]
    private var requests: [ApprovalGatewayRequest] = []
    private var nextSequence = 0
    private var resolveRejection: String?
    private var unavailableMethods: Set<String> = []

    init(
        initialRequests: @escaping @Sendable () -> [ApprovalFixtureRequest],
        systemRequests: @escaping @Sendable () -> [ApprovalFixtureRequest],
        pluginRequests: @escaping @Sendable () -> [ApprovalFixtureRequest],
        presentation: @escaping @Sendable (String) -> String?)
    {
        self.makeListedRequests = initialRequests
        self.makeListedSystemRequests = systemRequests
        self.makeListedPluginRequests = pluginRequests
        self.presentation = presentation
    }

    func append(_ request: ApprovalGatewayRequest) {
        self.requests.append(request)
    }

    func requests(method: String) -> [ApprovalGatewayRequest] {
        self.requests.filter { $0.method == method }
    }

    func listResponse(method: String) throws -> String {
        // Start fixture lifetimes at the Gateway response, after cold connection work.
        let requests = switch method {
        case "openclaw.approval.list": self.makeListedSystemRequests()
        case "plugin.approval.list": self.makeListedPluginRequests()
        default: self.makeListedRequests()
        }
        return try #require(String(data: JSONEncoder().encode(requests), encoding: .utf8))
    }

    func presentationResponse(id: String) -> String {
        self.presentation(id) ?? #"{"ok":true}"#
    }

    func setListedPluginRequests(_ requests: @escaping @Sendable () -> [ApprovalFixtureRequest]) {
        self.makeListedPluginRequests = requests
    }

    func setListedRequests(_ requests: @escaping @Sendable () -> [ApprovalFixtureRequest]) {
        self.makeListedRequests = requests
    }

    /// Simulates another client (the modal prompter) winning the resolution
    /// race server-side: resolves reject and the authoritative list is empty.
    func markResolvedElsewhere(reason: String = "APPROVAL_ALREADY_RESOLVED") {
        self.resolveRejection = reason
        self.makeListedRequests = { [] }
    }

    func resolveRejectionReason() -> String? {
        self.resolveRejection
    }

    func rejectTemporarily(methods: Set<String>) {
        self.unavailableMethods = methods
    }

    func isUnavailable(method: String) -> Bool {
        self.unavailableMethods.contains(method)
    }

    func nextEventSequence() -> Int {
        self.nextSequence += 1
        return self.nextSequence
    }
}

private final class ApprovalGatewayFixture: @unchecked Sendable {
    let requestLog: ApprovalGatewayRequestLog
    let session: GatewayTestWebSocketSession
    let gateway: GatewayConnection

    init(
        initialRequests: @escaping @Sendable () -> [ApprovalFixtureRequest] = { [] },
        systemRequests: @escaping @Sendable () -> [ApprovalFixtureRequest] = { [] },
        pluginRequests: @escaping @Sendable () -> [ApprovalFixtureRequest] = { [] },
        presentation: @escaping @Sendable (String) -> String? = { _ in nil },
        advertisedMethods: [String] = [],
        listResponseDelay: Duration = .zero,
        beforeListResponse: (@Sendable () async -> Void)? = nil,
        gatewayURL: @escaping @Sendable () -> URL = { URL(string: "ws://127.0.0.1:1")! })
    {
        let requestLog = ApprovalGatewayRequestLog(
            initialRequests: initialRequests, systemRequests: systemRequests,
            pluginRequests: pluginRequests, presentation: presentation)
        self.requestLog = requestLog
        self.session = GatewayTestWebSocketSession(taskFactory: {
            let connectionURL = gatewayURL()
            return GatewayTestWebSocketTask(sendHook: { socket, message, sendIndex in
                guard sendIndex > 0,
                      let request = Self.decodeRequest(message, gatewayURL: connectionURL)
                else { return }
                await requestLog.append(request)
                if await requestLog.isUnavailable(method: request.method) {
                    let response = ResponseFrame(
                        type: "res",
                        id: request.id,
                        ok: false,
                        error: ErrorShape(code: "UNAVAILABLE", message: "temporary fixture failure"))
                    try socket.emitReceiveSuccess(.data(JSONEncoder().encode(response)))
                    return
                }
                if request.method.hasSuffix("approval.resolve"),
                   let reason = await requestLog.resolveRejectionReason()
                {
                    let response = ResponseFrame(
                        type: "res",
                        id: request.id,
                        ok: false,
                        error: ErrorShape(
                            code: "INVALID_REQUEST",
                            message: "approval already resolved",
                            details: .init(["reason": reason])))
                    try socket.emitReceiveSuccess(.data(JSONEncoder().encode(response)))
                    return
                }
                if request.method == "exec.approval.list", listResponseDelay > .zero {
                    try await Task.sleep(for: listResponseDelay)
                }
                let payload = if request.method.hasSuffix(".approval.list") {
                    try await requestLog.listResponse(method: request.method)
                } else if request.method == "approval.get", let approvalID = request.approvalId {
                    await requestLog.presentationResponse(id: approvalID)
                } else {
                    #"{"ok":true}"#
                }
                if request.method.hasSuffix(".approval.list") {
                    await beforeListResponse?()
                }
                let response = #"{"type":"res","id":"\#(request.id)","ok":true,"payload":\#(payload)}"#
                socket.emitReceiveSuccess(.data(Data(response.utf8)))
            }, receiveHook: { socket, receiveIndex in
                if receiveIndex == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: socket.snapshotConnectRequestID() ?? "connect",
                    methods: advertisedMethods))
            })
        })
        self.gateway = GatewayConnection(
            configProvider: { (url: gatewayURL(), token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: self.session))
    }

    @MainActor
    func withStore(_ body: @MainActor (ExecApprovalQueueStore) async throws -> Void) async rethrows {
        let store = self.gateway.approvalQueue
        do {
            try await body(store)
        } catch {
            store.stop()
            await self.gateway.shutdown()
            throw error
        }
        store.stop()
        await self.gateway.shutdown()
    }

    func sendEvent(
        name: String,
        payload: String,
        sourceLocation: SourceLocation = #_sourceLocation) async throws
    {
        let socket = try await readySocket(sourceLocation: sourceLocation)
        let sequence = await requestLog.nextEventSequence()
        let event = #"{"type":"event","event":"\#(name)","seq":\#(sequence),"payload":\#(payload)}"#
        socket.emitReceiveSuccess(.data(Data(event.utf8)))
    }

    private func readySocket(sourceLocation: SourceLocation = #_sourceLocation) async throws
    -> GatewayTestWebSocketTask {
        try await TestWait.state("approval socket receive handler", sourceLocation: sourceLocation) {
            self.session.latestTask()?.hasPendingReceiveHandler() == true
        }
        return try #require(self.session.latestTask())
    }

    private static func decodeRequest(
        _ message: URLSessionWebSocketTask.Message,
        gatewayURL: URL) -> ApprovalGatewayRequest?
    {
        let data: Data? = switch message {
        case let .data(data): data
        case let .string(value): value.data(using: .utf8)
        @unknown default: nil
        }
        guard let data,
              let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = frame["id"] as? String,
              let method = frame["method"] as? String
        else { return nil }
        let parameters = frame["params"] as? [String: Any]
        return ApprovalGatewayRequest(
            gatewayURL: gatewayURL,
            id: id,
            method: method,
            approvalId: parameters?["id"] as? String,
            decision: parameters?["decision"] as? String,
            kind: parameters?["kind"] as? String)
    }
}

@Suite(.serialized, .testWaitLimit)
@MainActor
struct ExecApprovalQueueStoreTests {
    @Test(arguments: [false, true])
    func `captured approval cannot resolve through another gateway`(refreshReplacement: Bool) async throws {
        let urlA = try #require(URL(string: "ws://127.0.0.1:49240/"))
        let urlB = try #require(URL(string: "ws://127.0.0.1:49241/"))
        let source = LockIsolated(urlA)
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [ApprovalFixtureRequest(id: "shared-id", command: "echo gateway-a")] },
            gatewayURL: { source.value })
        try await fixture.withStore { store in
            await store.refresh()
            let capturedA = try #require(store.requests.first)
            let originalOwnerID = try #require(store.attentionRequests.first?.ownerID)
            #expect(capturedA.preview == "echo gateway-a")

            source.withValue { $0 = urlB }
            try await fixture.gateway.refresh()
            await fixture.requestLog.setListedRequests {
                [ApprovalFixtureRequest(id: "shared-id", command: "echo gateway-b")]
            }
            if refreshReplacement {
                await store.refresh()
                #expect(store.requests.first?.preview == "echo gateway-b")
            }

            // A menu button retains the displayed item before its Task starts.
            // The same server-local id may now describe a different command on B.
            await store.resolve(request: capturedA, decision: .deny)
            #expect(await fixture.requestLog.requests(method: "exec.approval.resolve").isEmpty)
            if refreshReplacement {
                #expect(store.requests.first?.preview == "echo gateway-b")
            }

            await store.refresh()
            let currentB = try #require(store.requests.first)
            #expect(store.attentionRequests.first?.ownerID != originalOwnerID)
            await store.resolve(request: currentB, decision: .allowOnce)
            let resolutions = await fixture.requestLog.requests(method: "exec.approval.resolve")
            #expect(resolutions.count == 1)
            #expect(resolutions.first?.gatewayURL == urlB)
            #expect(resolutions.first?.decision == "allow-once")
        }
    }

    @Test func `refresh seeds direct gateway list and excludes expired approvals`() async {
        let fixture = ApprovalGatewayFixture(initialRequests: {
            [
                ApprovalFixtureRequest(id: "later", sessionKey: "work", createdOffsetMs: 200),
                ApprovalFixtureRequest(id: "expired", expiresOffsetMs: -100),
                ApprovalFixtureRequest(id: "earlier", createdOffsetMs: -200),
            ]
        })
        await fixture.withStore { store in
            await store.refresh()

            #expect(store.requests.map(\.id) == ["earlier", "later"])
            #expect(store.requests.last?.sessionKey == "work")
            #expect(store.requests.first?.allowedDecisions == [.allowOnce, .deny])
            #expect(await fixture.requestLog.requests(method: "exec.approval.list").count == 1)
        }
    }

    @Test func `losing a resolution race re-syncs from the authoritative queue`() async throws {
        let fixture = ApprovalGatewayFixture(initialRequests: {
            [ApprovalFixtureRequest(id: "contested")]
        })
        try await fixture.withStore { store in
            await store.refresh()
            let contested = try #require(store.requests.first)

            // The modal prompter (a second presentation surface on the same event
            // stream) resolves first; the gateway rejects this store's attempt.
            await fixture.requestLog.markResolvedElsewhere()
            // A malformed response can also trigger timeout recovery; require a decoded rejection.
            let rejection = try await #require(throws: GatewayResponseError.self) {
                try await fixture.gateway.requestVoid(
                    method: .execApprovalResolve,
                    params: ["id": .init(contested.id), "decision": .init("deny")],
                    timeoutMs: 10000)
            }
            #expect(rejection.code == "INVALID_REQUEST")
            #expect(rejection.detailsReason == "APPROVAL_ALREADY_RESOLVED")

            await store.resolve(request: contested, decision: .deny)

            #expect(store.requests.isEmpty)
            #expect(await fixture.requestLog.requests(method: "exec.approval.list").count == 2)
        }
    }

    @Test func `temporary resolve and list failures preserve the current gateway approval`() async throws {
        let fixture = ApprovalGatewayFixture(initialRequests: {
            [ApprovalFixtureRequest(id: "pending")]
        })
        try await fixture.withStore { store in
            await store.refresh()
            let request = try #require(store.requests.first)
            await fixture.requestLog.rejectTemporarily(methods: ["exec.approval.resolve", "exec.approval.list"])

            await store.resolve(request: request, decision: .deny)

            #expect(store.requests.map(\.id) == ["pending"])
            #expect(await fixture.requestLog.requests(method: "exec.approval.resolve").count == 1)
            #expect(await fixture.requestLog.requests(method: "exec.approval.list").count == 2)

            await fixture.requestLog.rejectTemporarily(methods: [])
            await store.resolve(request: request, decision: .allowOnce)
            #expect(store.requests.isEmpty)
            #expect(await fixture.requestLog.requests(method: "exec.approval.resolve").count == 2)
        }
    }

    @Test func `requested and resolved events update the shared queue`() async throws {
        let fixture = ApprovalGatewayFixture()
        try await fixture.withStore { store in
            store.start()
            await store.refresh()
            let chatWindowQueue = fixture.gateway.approvalQueue

            let request = ApprovalFixtureRequest(id: "live", sessionKey: "agent:main:work")
            try await fixture.sendEvent(name: "exec.approval.requested", payload: request.json)
            try await TestWait.observed("live approval") { store.requests.map(\.id) == ["live"] }
            try #require(store.requests.map(\.id) == ["live"])
            #expect(store.requests.first?.sessionKey == "agent:main:work")
            #expect(chatWindowQueue.requests.map(\.id) == ["live"])

            try await fixture.sendEvent(name: "exec.approval.resolved", payload: #"{"id":"live"}"#)
            try await TestWait.observed("empty approval queue") { store.requests.isEmpty }
            try #require(store.requests.isEmpty)
            #expect(chatWindowQueue.requests.isEmpty)
        }
    }

    @Test func `expiry keeps its deadline when the main actor delays task startup`() async {
        // The child owns the actor stall so parallel suites keep their own deadlines.
        await #expect(processExitsWith: .success) {
            for listResponseDelayMs in [0, 600] {
                try await ExecApprovalQueueStoreTests.checkDelayedExpiry(listResponseDelayMs: listResponseDelayMs)
            }
        }
    }

    private static func checkDelayedExpiry(
        listResponseDelayMs: Int,
        sourceLocation: SourceLocation = #_sourceLocation) async throws
    {
        let fixture = ApprovalGatewayFixture(initialRequests: {
            [ApprovalFixtureRequest(id: "delayed-expiry-task", expiresOffsetMs: 3000)]
        }, listResponseDelay: .milliseconds(listResponseDelayMs))
        try await fixture.withStore { store in
            await store.refresh()
            #expect(
                store.requests.map(\.id) == ["delayed-expiry-task"],
                "list response delay: \(listResponseDelayMs) ms")
            let request = try #require(store.requests.first)
            // Hold the actor past the published deadline before the queued expiry task can start.
            Self.blockUntilExpiry(request.expiresAtMs)
            try await TestWait
                .observed("expired delayed approval", sourceLocation: sourceLocation) { store.requests.isEmpty }
            try #require(store.requests.isEmpty, "list response delay: \(listResponseDelayMs) ms")
        }
    }

    private static func blockUntilExpiry(_ expiresAtMs: Int) {
        Thread.sleep(until: Date(timeIntervalSince1970: Double(expiresAtMs) / 1000))
    }

    @Test func `explicit decision policy excludes allow always and blocks unavailable decisions`() async {
        let fixture = ApprovalGatewayFixture(initialRequests: {
            [
                ApprovalFixtureRequest(
                    id: "deny-only",
                    allowedDecisions: ["allow-always", "deny"]),
            ]
        })
        await fixture.withStore { store in
            await store.refresh()
            guard let request = store.requests.first else {
                Issue.record("Expected the pending approval to be listed")
                return
            }

            #expect(request.allowedDecisions == [.deny])
            await store.resolve(request: request, decision: .allowAlways)
            await store.resolve(request: request, decision: .allowOnce)
            #expect(await fixture.requestLog.requests(method: "exec.approval.resolve").isEmpty)

            await store.resolve(request: request, decision: .deny)
            let resolution = await fixture.requestLog.requests(method: "exec.approval.resolve")
            #expect(resolution.count == 1)
            #expect(resolution.first?.approvalId == "deny-only")
            #expect(resolution.first?.decision == "deny")
            #expect(store.requests.isEmpty)
        }
    }

    @Test func `system agent approvals resolve through the unified kind-aware gateway method`() async throws {
        let fixture = ApprovalGatewayFixture(advertisedMethods: ["openclaw.approval.list"])
        try await fixture.withStore { store in
            store.start()
            await store.refresh()

            let request = ApprovalFixtureRequest(id: "system", allowedDecisions: ["allow-once", "deny"])
            try await fixture.sendEvent(name: "openclaw.approval.requested", payload: request.json)
            try await TestWait.observed("system approval") { store.requests.first?.id == "system" }
            try #require(store.requests.first?.id == "system")
            let queued = try #require(store.requests.first)

            await store.resolve(request: queued, decision: .allowOnce)

            let resolution = await fixture.requestLog.requests(method: "approval.resolve")
            #expect(resolution.count == 1)
            #expect(resolution.first?.approvalId == "system")
            #expect(resolution.first?.decision == "allow-once")
            #expect(resolution.first?.kind == "system-agent")
            #expect(store.requests.isEmpty)
        }
    }

    @Test(arguments: [false, true])
    func `reconnect reloads advertised system approvals with current authority`(supportsSystemList: Bool) async throws {
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [ApprovalFixtureRequest(id: "exec-pending")] },
            systemRequests: { [ApprovalFixtureRequest(id: "system-pending", command: "echo recovered")] },
            advertisedMethods: supportsSystemList ? ["openclaw.approval.list"] : [])
        try await fixture.withStore { store in
            store.start()
            let initialLease = try await fixture.gateway.acquireServerLease()
            // Startup may finish before the menu opens; its refresh need not coalesce.
            try await TestWait.observed("initial advertised approval lists") {
                Set(store.requests.map(\.id)) ==
                    (supportsSystemList ? ["exec-pending", "system-pending"] : ["exec-pending"])
            }
            try #require(
                Set(store.requests.map(\.id)) ==
                    (supportsSystemList ? ["exec-pending", "system-pending"] : ["exec-pending"]))
            await store.refresh()
            var captured: ExecApprovalQueueItem?
            if supportsSystemList {
                let event = ApprovalFixtureRequest(id: "system-pending", command: "echo before-reconnect")
                try await fixture.sendEvent(name: "openclaw.approval.requested", payload: event.json)
                try await TestWait.observed("approval before reconnect") {
                    store.requests.contains { $0.preview == "echo before-reconnect" }
                }
                try #require(store.requests.contains { $0.preview == "echo before-reconnect" })
                await store.refresh()
                captured = try #require(store.requests.first { $0.kind == .systemAgent })
            }
            await fixture.gateway.shutdown()
            #expect(!fixture.gateway.serverLeaseMatchesCurrentState(initialLease))
            let listsBeforeReconnect = await fixture.requestLog.requests(method: "openclaw.approval.list")
            await store.refresh()
            let recoveredLease = try #require(await fixture.gateway.captureServerLease())
            #expect(recoveredLease != initialLease)
            #expect(fixture.gateway.serverLeaseMatchesCurrentState(recoveredLease))
            #expect(fixture.session.snapshotMakeCount() == 2)
            if let captured {
                await store.resolve(request: captured, decision: .deny)
            }
            #expect(await fixture.requestLog.requests(method: "approval.resolve").isEmpty)
            let systemLists = await fixture.requestLog.requests(method: "openclaw.approval.list")

            if supportsSystemList {
                #expect(systemLists.count > listsBeforeReconnect.count)
                let recovered = try #require(store.requests.first { $0.kind == .systemAgent })
                #expect(recovered.preview == "echo recovered")
                await store.resolve(request: recovered, decision: .allowOnce)
                let resolutions = await fixture.requestLog.requests(method: "approval.resolve")
                #expect(resolutions.count == 1)
                #expect(resolutions.first?.approvalId == recovered.id)
                #expect(resolutions.first?.kind == "system-agent")
                #expect(resolutions.first?.decision == "allow-once")
            } else {
                #expect(systemLists.isEmpty)
                #expect(store.requests.allSatisfy { $0.kind == .exec })
            }
            let exec = try #require(store.requests.first { $0.kind == .exec })
            await store.resolve(request: exec, decision: .allowOnce)
            let execResolutions = await fixture.requestLog.requests(method: "exec.approval.resolve")
            #expect(execResolutions.count == 1)
            #expect(execResolutions.first?.approvalId == exec.id)
            #expect(execResolutions.first?.decision == "allow-once")
            #expect(store.requests.isEmpty)
        }
        #expect(fixture.session.snapshotCancelCount() == 2)
    }

    @Test func `a replacement hello reloads both approval kinds without reopening the menu`() async throws {
        let phase = LockIsolated("before")
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [ApprovalFixtureRequest(id: "exec-pending", command: "exec-\(phase.value)")] },
            systemRequests: { [ApprovalFixtureRequest(id: "system-pending", command: "system-\(phase.value)")] },
            advertisedMethods: ["openclaw.approval.list"])
        try await fixture.withStore { store in
            store.start()
            await store.refresh()
            #expect(Set(store.requests.map(\.preview)) == ["exec-before", "system-before"])

            phase.withValue { $0 = "after" }
            await fixture.gateway.shutdown()
            _ = try await fixture.gateway.acquireServerLease()

            try await TestWait.observed("replacement approval lists") {
                Set(store.requests.map(\.preview)) == ["exec-after", "system-after"]
            }
            try #require(Set(store.requests.map(\.preview)) == ["exec-after", "system-after"])
        }
    }

    @Test func `overlapping refreshes cannot replace a newer approval event`() async throws {
        let holdResponse = LockIsolated(false)
        let responseCaptured = LockIsolated(false)
        let responseRecorded = AsyncTestSignal()
        let releaseResponse = AsyncTestGate()
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [ApprovalFixtureRequest(id: "resolved-during-list")] },
            beforeListResponse: {
                guard holdResponse.value else { return }
                responseCaptured.withValue { $0 = true }
                responseRecorded.notify()
                await releaseResponse.wait()
            })
        try await fixture.withStore { store in
            store.start()
            await store.refresh()
            try #require(store.requests.count == 1)
            holdResponse.withValue { $0 = true }
            let first = Task { await store.refresh() }
            let second = Task { await store.refresh() }
            defer {
                first.cancel()
                second.cancel()
                releaseResponse.open()
            }
            try await responseRecorded.wait("held approval list") { responseCaptured.value }
            try #require(responseCaptured.value)

            await fixture.requestLog.setListedRequests { [] }
            try await fixture.sendEvent(
                name: "exec.approval.resolved",
                payload: #"{"id":"resolved-during-list"}"#)
            try await TestWait.observed("empty approval queue") { store.requests.isEmpty }
            try #require(store.requests.isEmpty)
            releaseResponse.open()
            await first.value
            await second.value
            #expect(store.requests.isEmpty)
        }
    }

    @Test func `initial reconciliation converges after a newer approval event`() async throws {
        let responseCaptured = LockIsolated(false)
        let responseRecorded = AsyncTestSignal()
        let releaseResponse = AsyncTestGate()
        let fixture = ApprovalGatewayFixture(
            initialRequests: {
                [ApprovalFixtureRequest(id: "resolved-during-list"), ApprovalFixtureRequest(id: "still-pending")]
            },
            beforeListResponse: {
                responseCaptured.withValue { $0 = true }
                responseRecorded.notify()
                await releaseResponse.wait()
            })
        try await fixture.withStore { store in
            defer { releaseResponse.open() }
            store.start()
            _ = try await fixture.gateway.acquireServerLease()
            try await responseRecorded.wait("held approval list") { responseCaptured.value }
            try #require(responseCaptured.value)

            let request = ApprovalFixtureRequest(id: "resolved-during-list")
            try await fixture.sendEvent(name: "exec.approval.requested", payload: request.json)
            try await TestWait.observed("requested approval") { store.requests.map(\.id) == [request.id] }
            try #require(store.requests.map(\.id) == [request.id])
            await fixture.requestLog.setListedRequests { [ApprovalFixtureRequest(id: "still-pending")] }
            try await fixture.sendEvent(name: "exec.approval.resolved", payload: #"{"id":"resolved-during-list"}"#)
            try await TestWait.observed("empty approval queue") { store.requests.isEmpty }
            try #require(store.requests.isEmpty)

            releaseResponse.open()
            try await TestWait.observed("reconciled pending approval") { store.requests.map(\.id) == ["still-pending"] }
            try #require(store.requests.map(\.id) == ["still-pending"])
        }
    }

    @Test(arguments: [false, true])
    func `Unicode-equivalent approval IDs resolve and expire independently`(viaEvents: Bool) async throws {
        let composed = "\u{E9}"
        let decomposed = "e\u{301}"
        let makeRequests: @Sendable () -> [ApprovalFixtureRequest] = {
            [
                ApprovalFixtureRequest(id: composed, createdAtMs: 1),
                ApprovalFixtureRequest(id: decomposed, createdAtMs: 1, expiresOffsetMs: 1500),
            ]
        }
        let fixture = ApprovalGatewayFixture(initialRequests: { viaEvents ? [] : makeRequests() })
        try await fixture.withStore { store in
            store.start()
            await store.refresh()
            if viaEvents {
                for request in makeRequests() {
                    try await fixture.sendEvent(name: "exec.approval.requested", payload: request.json)
                }
                try await TestWait.observed("two Unicode approvals") { store.requests.count == 2 }
                try #require(store.requests.count == 2)
            }
            #expect(store.requests.map(\.idKey) == [Data(decomposed.utf8), Data(composed.utf8)])
            let resolved = try JSONEncoder().encode(["id": composed])
            try await fixture.sendEvent(
                name: "exec.approval.resolved",
                payload: #require(String(data: resolved, encoding: .utf8)))
            try await TestWait.observed("remaining Unicode approval") {
                store.requests.map(\.idKey) == [Data(decomposed.utf8)]
            }
            try #require(store.requests.map(\.idKey) == [Data(decomposed.utf8)])
            try await TestWait.observed("empty approval queue") { store.requests.isEmpty }
            try #require(store.requests.isEmpty)
        }
    }

    @Test(arguments: [false, true])
    func `canonical presentation requires byte-identical approval identity`(exactID: Bool) async {
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [ApprovalFixtureRequest(id: "\u{E9}")] },
            presentation: { _ in
                let id = exactID ? "\u{E9}" : "e\u{301}"
                return """
                {"approval":{"id":"\(id)","urlPath":"/approval/synthetic","status":"pending",
                "createdAtMs":1,"expiresAtMs":9999999999999,
                "presentation":{"kind":"exec","commandText":"echo canonical","allowedDecisions":["deny"]}}}
                """
            },
            advertisedMethods: ["approval.get"])
        await fixture.withStore { store in
            await store.refresh()
            #expect(store.requests.map(\.preview) == (exactID ? ["echo canonical"] : []))
        }
    }

    @Test(arguments: ["/work/dev", "/work/prod", "", "/work/…[truncated]"])
    func `login directory belongs to the current queue request`(directory: String) async throws {
        let warning = try #require(String(data: JSONEncoder().encode(ExecLoginReview.warning), encoding: .utf8))
        let request = ApprovalFixtureRequest(id: "current", cwd: directory, warningText: ExecLoginReview.warning)
        let other = ApprovalFixtureRequest(id: "other", cwd: "/work/old", warningText: ExecLoginReview.warning)
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [request, other] },
            presentation: { id in
                let item = id == request.id ? request : other
                let command = id == request.id ? "echo safe" : "echo changed"
                return """
                {"approval":{"id":"\(id)","urlPath":"/approve/\(id)","status":"pending",
                "createdAtMs":\(item.createdAtMs),"expiresAtMs":\(item.expiresAtMs),
                "presentation":{"kind":"exec","commandText":"\(command)","warningText":\(warning),
                "host":"gateway","allowedDecisions":["allow-once","deny"]}}}
                """
            },
            advertisedMethods: ["approval.get"])
        try await fixture.withStore { store in
            await store.refresh()
            let current = try #require(store.requests.first { $0.id == request.id })
            let valid = directory == "/work/dev" || directory == "/work/prod"
            #expect(current.loginDetails?.directory == (valid ? directory : nil))
            #expect(current.allowedDecisions == (valid ? [.allowOnce, .deny] : [.deny]))
            let stale = try #require(store.requests.first { $0.id == other.id })
            #expect(stale.loginDetails?.directory == nil)
            #expect(stale.allowedDecisions == [.deny])
        }
    }

    @Test func `plugin attention uses canonical presentation without acquiring exec decisions`() async throws {
        let source = ApprovalFixtureRequest(
            id: "plugin", sessionKey: "agent:main:review", command: nil,
            title: "Raw plugin title", description: "Raw description", createdOffsetMs: -20000,
            allowedDecisions: ["allow-once", "allow-always", "deny"])
        let fixture = ApprovalGatewayFixture(
            pluginRequests: { [source] },
            presentation: { _ in
                """
                {"approval":{"id":"plugin","urlPath":"/approval/plugin","status":"pending",
                "createdAtMs":1,"expiresAtMs":9999999999999,"sourceSessionKey":"different-projection",
                "presentation":{"kind":"plugin","title":"Review deployment","description":"Publish the staged site",
                "detail":"Target: preview environment","severity":"warning","allowedDecisions":["allow-once","deny"]}}}
                """
            },
            advertisedMethods: ["plugin.approval.list", "approval.get"])
        try await fixture.withStore { store in
            await store.refresh()
            let request = try #require(store.requests.first)
            #expect(request.kind == .plugin)
            #expect(request.preview == "Review deployment\n\nPublish the staged site\n\nTarget: preview environment")
            #expect(request.sessionKey == "agent:main:review")
            #expect(request.createdAtMs == source.createdAtMs)
            #expect(request.expiresAtMs == source.expiresAtMs)
            #expect(store.attentionRequests.first?.kind == .approval)
            #expect(request.allowedDecisions.isEmpty)
            await store.resolve(request: request, decision: .allowOnce)
            await store.resolve(request: request, decision: .deny)
            #expect(await fixture.requestLog.requests(method: "exec.approval.resolve").isEmpty)
            #expect(await fixture.requestLog.requests(method: "approval.resolve").isEmpty)
            #expect(await fixture.requestLog.requests(method: "approval.get").count == 1)
        }
    }

    @Test func `one approval kind failing preserves its rows while other kinds refresh`() async {
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [ApprovalFixtureRequest(id: "exec-old")] },
            pluginRequests: { [ApprovalFixtureRequest(id: "plugin-pending", command: nil, title: "Review upload")] },
            advertisedMethods: ["plugin.approval.list"])
        await fixture.withStore { store in
            await store.refresh()
            #expect(Set(store.requests.map(\.id)) == ["exec-old", "plugin-pending"])
            await fixture.requestLog.setListedRequests { [ApprovalFixtureRequest(id: "exec-new")] }
            await fixture.requestLog.rejectTemporarily(methods: ["plugin.approval.list"])
            await store.refresh()
            #expect(Set(store.requests.map(\.id)) == ["exec-new", "plugin-pending"])
        }
    }

    @Test func `terminal canonical presentation removes an approval still returned by list`() async {
        let fixture = ApprovalGatewayFixture(
            initialRequests: { [ApprovalFixtureRequest(id: "finished")] },
            presentation: { _ in
                """
                {"approval":{"id":"finished","urlPath":"/approval/finished","status":"expired","reason":"timeout",
                "createdAtMs":1,"expiresAtMs":2,"resolvedAtMs":2,
                "presentation":{"kind":"exec","commandText":"echo safe","allowedDecisions":["deny"]}}}
                """
            },
            advertisedMethods: ["approval.get"])
        await fixture.withStore { store in
            await store.refresh()
            #expect(store.requests.isEmpty)
            #expect(await fixture.requestLog.requests(method: "approval.get").count == 1)
        }
    }

    @Test func `plugin events clear attention on resolution and cannot be revived by an older list`() async throws {
        let holdResponse = LockIsolated(false)
        let responseCaptured = LockIsolated(false)
        let responseRecorded = AsyncTestSignal()
        let releaseResponse = AsyncTestGate()
        let source = ApprovalFixtureRequest(id: "plugin-live", command: nil, title: "Approve preview")
        let fixture = ApprovalGatewayFixture(
            pluginRequests: { [source] },
            advertisedMethods: ["plugin.approval.list"],
            beforeListResponse: {
                guard holdResponse.value else { return }
                responseCaptured.withValue { $0 = true }
                responseRecorded.notify()
                await releaseResponse.wait()
            })
        try await fixture.withStore { store in
            store.start()
            await store.refresh()
            try #require(store.requests.first?.kind == .plugin)
            holdResponse.withValue { $0 = true }
            let refresh = Task { await store.refresh() }
            defer {
                refresh.cancel()
                releaseResponse.open()
            }
            try await responseRecorded.wait("held approval list") { responseCaptured.value }
            try #require(responseCaptured.value)
            await fixture.requestLog.setListedPluginRequests { [] }
            try await fixture.sendEvent(name: "plugin.approval.resolved", payload: #"{"id":"plugin-live"}"#)
            try await TestWait.observed("empty approval queue") { store.requests.isEmpty }
            try #require(store.requests.isEmpty)
            releaseResponse.open()
            await refresh.value
            #expect(store.requests.isEmpty)
            try await fixture.sendEvent(name: "plugin.approval.requested", payload: source.json)
            try await TestWait.observed("plugin approval") { store.requests.first?.kind == .plugin }
            try #require(store.requests.first?.kind == .plugin)
            #expect(store.requests.first?.allowedDecisions.isEmpty == true)
        }
    }
}
