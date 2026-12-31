import Darwin
import Foundation
import OpenClawKit
import OpenClawProtocol
import os
import Testing
@testable import OpenClaw

private actor StubMacNodeHostWorker: MacNodeHostWorking {
    let manifest: MacNodeHostManifest
    private var requests: [BridgeInvokeRequest] = []

    init(commands: [String] = ["system.run", "mcp.tools.call.v1"]) {
        self.manifest = MacNodeHostManifest(
            version: "test",
            caps: ["system", "mcp"],
            commands: commands,
            pathEnv: "/usr/bin:/bin")
    }

    func start(launch _: MacNodeHostWorkerLaunch) async throws -> MacNodeHostManifest {
        self.manifest
    }

    func supports(_ command: String) async -> Bool {
        self.manifest.commands.contains(command)
    }

    func invoke(_ request: BridgeInvokeRequest) async -> BridgeInvokeResponse {
        self.requests.append(request)
        return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: #"{"owner":"cli"}"#)
    }

    func handleInput(invokeId _: String, seq _: Int, payloadJSON _: String) async {}
    func cancel(invokeId _: String) async {}

    func setRoute(_: GatewayNodeSessionRoute?, authorityGeneration _: UInt64) async -> Bool {
        true
    }

    func gatewayConnected(ifCurrentRoute _: GatewayNodeSessionRoute) async {}
    func stop() async {}
    func invokedCommands() -> [String] {
        self.requests.map(\.command)
    }
}

@Suite(.serialized, .testWaitLimit)
struct MacNodeHostWorkerTests {
    @Test(arguments: ["unfinished", "input-denied", "close-failed", "rejected", "permission", "locked"])
    func `native desktop children require the pending stream and release its execution`(
        disposition: String) async throws
    {
        let gateway = GatewayNodeSession()
        let socketSession = GatewayTestWebSocketSession()
        let worker = MacNodeHostWorker(session: gateway)
        let (requests, continuation) = AsyncStream<BridgeInvokeRequest>.makeStream()
        worker.setNativeDesktopHandler { parent, request in
            if request.paramsJSON?.contains("__close_execution") == true {
                #expect(parent.admissionSettled)
            }
            continuation.yield(request)
            if request.id == "click" ||
                (request.id == "capture" && ["rejected", "permission", "locked"].contains(disposition)) ||
                (request.id == "explicit-close" && disposition == "close-failed")
            {
                let code: OpenClawNodeErrorCode = switch disposition {
                case "locked": .desktopLocked
                case "rejected": .unavailable
                default: .permissionMissing
                }
                let capability = request.id == "capture" ? "screenRecording" : "accessibility"
                return BridgeInvokeResponse(
                    id: request.id,
                    ok: false,
                    payloadJSON: #"{"private":"synthetic"}"#,
                    error: OpenClawNodeError(
                        code: code,
                        message: "PERMISSION_MISSING: private synthetic detail",
                        details: .init(capabilities: [capability], state: .denied)))
            }
            return BridgeInvokeResponse(id: request.id, ok: true, payloadJSON: #"{"format":"jpeg","base64":"eA=="}"#)
        }
        let script = #"""
        printf '%s%s\n' '{"type":"ready","version":"test",' \
          '"manifest":{"caps":[],"commands":["desktop.stream"],"pathEnv":"/bin"}}'
        while IFS= read -r line; do
          generation=$(printf '%s' "$line" | sed -n 's/.*"generation":\([0-9][0-9]*\).*/\1/p')
          case "$line" in
            *'"type":"invoke"'*)
              printf '{"type":"native-desktop","generation":%s,%s%s\n' "$generation" \
                '"id":"orphan","parentInvokeId":"missing",' \
                '"executionId":"00000000-0000-4000-8000-000000000001","command":"screen.snapshot","params":{}}'
              ;;
            *'"id":"orphan"'*)
              printf '{"type":"native-desktop","generation":%s,%s%s\n' "$generation" \
                '"id":"capture","parentInvokeId":"stream","timeoutMs":45000,' \
                '"executionId":"00000000-0000-4000-8000-000000000001","command":"screen.snapshot","params":{}}'
              ;;
            *'"id":"capture"'*)
              if [ '\#(disposition)' = input-denied ]; then
                printf '{"type":"native-desktop","generation":%s,%s%s%s\n' "$generation" \
                  '"id":"click","parentInvokeId":"stream","timeoutMs":250,' \
                  '"executionId":"00000000-0000-4000-8000-000000000001","command":"computer.act",' \
                  '"params":{"action":"left_click","x":1,"y":2,"refWidth":10}}'
                IFS= read -r line || exit 1
              fi
              reply=$line
              if [ '\#(disposition)' != unfinished ]; then
                printf '{"type":"native-desktop","generation":%s,%s%s\n' "$generation" \
                  '"id":"explicit-close","parentInvokeId":"stream","timeoutMs":500,' \
                  '"executionId":"00000000-0000-4000-8000-000000000001","command":"close","params":{}}'
              else
                printf '{"type":"invoke-result","generation":%s,"result":{"id":"stream","ok":true}}\n' "$generation"
              fi
              ;;
            *'"id":"explicit-close"'*)
              if [ '\#(disposition)' = close-failed ]; then reply=$line; fi
              printf '{"type":"native-desktop","generation":%s,%s%s\n' "$generation" \
                '"id":"replacement","parentInvokeId":"stream",' \
                '"executionId":"00000000-0000-4000-8000-000000000002","command":"screen.snapshot","params":{}}'
              ;;
            *'"id":"replacement"'*)
              printf '{"type":"invoke-result","generation":%s,"result":{"id":"stream","ok":true,"payload":%s}}\n' \
                "$generation" "$reply"
              ;;
          esac
        done
        """#
        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(command: ["/bin/sh", "-c", script]))
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://native-desktop.example.invalid")),
                credentials: GatewayNodeSessionCredentials(),
                connectOptions: GatewayConnectOptions(
                    role: "node",
                    scopes: [],
                    caps: [],
                    commands: ["desktop.stream"],
                    permissions: [:],
                    clientId: "openclaw-macos",
                    clientMode: "node",
                    clientDisplayName: "Test",
                    includeDeviceIdentity: false),
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { await worker.invoke($0) })
            let route = try #require(await gateway.currentRoute())
            #expect(await worker.setRoute(route, authorityGeneration: 1))
            await worker.gatewayConnected(ifCurrentRoute: route)
            let response = await worker.invoke(BridgeInvokeRequest(
                id: "stream", command: "desktop.stream", nodeId: "test-node", sessionKey: "test-session"))
            #expect(response.ok)
            if disposition != "unfinished" {
                let reply = try #require(response.payload?.value as? [String: Any])
                let error = try #require(reply["error"] as? [String: String])
                #expect(reply["ok"] as? Bool == false)
                let expected = switch disposition {
                case "locked": "COMPUTER_DESKTOP_LOCKED"
                case "permission": "SCREEN_RECORDING_REQUIRED"
                case "input-denied": "ACCESSIBILITY_REQUIRED"
                default: "UNAVAILABLE"
                }
                #expect(error["code"] == expected)
                #expect(error["message"]?.contains("private synthetic detail") == false)
                #expect((reply["result"] as? [String: Any])?.isEmpty == true)
            }
            var iterator = requests.makeAsyncIterator()
            let capture = try #require(await iterator.next())
            #expect(capture.command == "screen.snapshot")
            #expect(capture.timeoutMs == 45000)
            #expect(capture.nodeId == "test-node")
            #expect(capture.sessionKey == "test-session")
            var closingExecutionID = "00000000-0000-4000-8000-000000000001"
            if disposition == "input-denied" {
                let click = try #require(await iterator.next())
                #expect(click.command == "computer.act")
                #expect(click.timeoutMs == 250)
                #expect(click.paramsJSON?.contains("left_click") == true)
            }
            if disposition != "unfinished" {
                let explicitClose = try #require(await iterator.next())
                #expect(explicitClose.id == "explicit-close")
                #expect(explicitClose.timeoutMs == 500)
                #expect(explicitClose.command == "computer.act")
                #expect(explicitClose.paramsJSON?.contains("__close_execution") == true)
                if disposition != "close-failed" {
                    let replacement = try #require(await iterator.next())
                    try #require(replacement.command == "screen.snapshot")
                    #expect(replacement.id == "replacement")
                    #expect(replacement.timeoutMs == 30000)
                    closingExecutionID = "00000000-0000-4000-8000-000000000002"
                }
            }
            let close = try #require(await iterator.next())
            #expect(close.command == "computer.act")
            #expect(close.paramsJSON?.contains("__close_execution") == true)
            #expect(close.paramsJSON?.contains(closingExecutionID) == true)
        } catch {
            await worker.stop()
            await gateway.disconnect()
            continuation.finish()
            throw error
        }
        await worker.stop()
        await gateway.disconnect()
        continuation.finish()
    }

    @Test func `native desktop children disclose only actionable permissions`() {
        func code(_ details: OpenClawPermissionDetails?) -> String? {
            let error = OpenClawNodeError(code: .permissionMissing, message: "Private diagnostic", details: details)
            return MacNodeHostWorker.nativeDesktopError(error)["code"]
        }
        #expect(code(nil) == "PERMISSION_MISSING")
        #expect(code(.init(capabilities: ["unknown"], state: .denied)) == "PERMISSION_MISSING")
        #expect(code(.init(capabilities: ["accessibility"], state: .denied)) == "ACCESSIBILITY_REQUIRED")
        #expect(code(.init(capabilities: ["eventPosting"], state: .restartRequired)) == "EVENT_POSTING_REQUIRED")
        let combined = PermissionManager.missingPermission([
            (.screenRecording, .denied), (.computerControl, .disabledInOpenClaw),
        ])
        #expect(code(combined?.details) == "COMPUTER_CONTROL_REQUIRED")
        let ambiguous = OpenClawPermissionDetails(capabilities: ["screenRecording", "accessibility"], state: .denied)
        #expect(code(ambiguous) == "PERMISSION_MISSING")
    }

    @Test func `worker crash retry budget is bounded and exponentially delayed`() throws {
        let input = MacNodeHostWorkerLaunch(
            command: ["/usr/local/bin/openclaw", "node", "worker"],
            configurationGeneration: 4)
        var policy = MacNodeHostWorkerRetryPolicy(maximumRetryCount: 5)

        try policy.prepareForStart(input)
        let dispositions = (0..<20).map { _ in policy.recordUnexpectedExit(for: input) }

        #expect(dispositions.prefix(5) == [
            .retry(attempt: 1, delayNanoseconds: 1_000_000_000),
            .retry(attempt: 2, delayNanoseconds: 2_000_000_000),
            .retry(attempt: 3, delayNanoseconds: 4_000_000_000),
            .retry(attempt: 4, delayNanoseconds: 8_000_000_000),
            .retry(attempt: 5, delayNanoseconds: 10_000_000_000),
        ])
        #expect(dispositions.dropFirst(5).allSatisfy {
            $0 == .giveUp(unexpectedExitCount: 6)
        })
        #expect(throws: MacNodeHostWorkerRetryPolicy.RetryBudgetExhausted.self) {
            try policy.prepareForStart(input)
        }
    }

    @Test func `new worker input resets an exhausted crash retry budget`() throws {
        let original = MacNodeHostWorkerLaunch(
            command: ["/usr/local/bin/openclaw", "node", "worker"],
            configurationGeneration: 4)
        let updated = MacNodeHostWorkerLaunch(
            command: original.command,
            configurationGeneration: 5)
        var policy = MacNodeHostWorkerRetryPolicy(maximumRetryCount: 1)

        try policy.prepareForStart(original)
        #expect(policy.recordUnexpectedExit(for: original) ==
            .retry(attempt: 1, delayNanoseconds: 1_000_000_000))
        #expect(policy.recordUnexpectedExit(for: original) == .giveUp(unexpectedExitCount: 2))

        try policy.prepareForStart(updated)
        #expect(policy.recordUnexpectedExit(for: updated) ==
            .retry(attempt: 1, delayNanoseconds: 1_000_000_000))
    }

    @Test func `worker reserves five minutes for cold startup`() {
        // Process readiness is covered below; a short shell sleep cannot prove this default policy.
        #expect(MacNodeHostWorker.defaultStartupTimeout == 300)
    }

    @Test func `worker launches in the selected checkout`() async throws {
        let checkout = try makeTempDirForTests().resolvingSymlinksInPath()
        defer { try? FileManager.default.removeItem(at: checkout) }
        let expectedCurrentDirectory = try #require(realpath(checkout.path, nil))
        defer { free(expectedCurrentDirectory) }
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let script = """
        printf '{"type":"ready","version":"test","manifest":{"caps":[],"commands":[],"pathEnv":"%s"}}\\n' \
          "$(/bin/pwd -P)"
        while IFS= read -r line; do :; done
        """

        let manifest = try await worker.start(launch: MacNodeHostWorkerLaunch(
            command: ["/bin/sh", "-c", script],
            currentDirectoryURL: checkout))

        #expect(manifest.pathEnv == String(cString: expectedCurrentDirectory))
        await worker.stop()
    }

    @Test(arguments: [("true", true), ("false", false), ("1", false), ("null", false)])
    func `worker hosting readiness requires an explicit Boolean fact`(raw: String, expected: Bool) async throws {
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let script = """
        printf '%s\\n' '{"type":"ready","version":"test","workerHostingEnabled":\(raw),"manifest":{"caps":[],\
        "commands":[],"pathEnv":"/bin"}}'
        while IFS= read -r line; do :; done
        """
        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(command: ["/bin/sh", "-c", script]))
        #expect(await worker.isWorkerHostingEnabled() == expected)
        await worker.stop()
        #expect(await worker.isWorkerHostingEnabled() == false)
    }

    @Test func `private worker hosting transitions notify once without changing its manifest`() async throws {
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let changes = OSAllocatedUnfairLock(initialState: 0)
        let observer = NotificationCenter.default.addObserver(
            forName: .openclawNodeHostHostingChanged,
            object: worker,
            queue: nil) { _ in changes.withLock { $0 += 1 } }
        defer { NotificationCenter.default.removeObserver(observer) }
        let script = """
        printf '%s\\n' '{"type":"ready","version":"test","workerHostingEnabled":true,"manifest":{"caps":["system"],\
        "commands":["system.run"],"pathEnv":"/bin"}}'
        IFS= read -r invoke
        printf '%s\\n' '{"type":"worker-hosting","enabled":true}'
        printf '%s\\n' '{"type":"worker-hosting","enabled":false}'
        printf '%s\\n' '{"type":"worker-hosting","enabled":1}'
        printf '%s\\n' '{"type":"invoke-result","generation":0,"result":{"id":"hosting-proof","ok":true}}'
        while IFS= read -r line; do :; done
        """
        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(command: ["/bin/sh", "-c", script]))
        #expect(await worker.isWorkerHostingEnabled())
        #expect(changes.withLock { $0 } == 1)
        let response = await worker.invoke(BridgeInvokeRequest(id: "hosting-proof", command: "system.run"))
        #expect(response.ok)
        #expect(await worker.isWorkerHostingEnabled() == false)
        #expect(await worker.supports("system.run"))
        #expect(changes.withLock { $0 } == 2)
        await worker.stop()
        #expect(changes.withLock { $0 } == 2)
    }

    @Test(arguments: [false, true])
    func `node reapproval refreshes the current worker without interrupting its invoke`(
        retireRouteBeforeApproval: Bool) async throws
    {
        let directory = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: directory) }
        let framesFile = directory.appendingPathComponent("frames.jsonl")
        let invokeReceived = directory.appendingPathComponent("invoke.pid")
        let gateway = GatewayNodeSession()
        let socketSession = GatewayTestWebSocketSession()
        let worker = MacNodeHostWorker(session: gateway)
        let script = #"""
        printf '%s\n' '{"type":"ready","version":"test","workerHostingEnabled":true,"manifest":{"caps":["system"],\#
        "commands":["system.run"],"pathEnv":"/bin"}}'
        refreshes=0
        invoked=false
        while IFS= read -r line; do
          printf '%s\n' "$line" >> "$1"
          generation=$(printf '%s' "$line" | sed -n 's/.*"generation":\([0-9][0-9]*\).*/\1/p')
          case "$line" in
            *'"type":"invoke"'*)
              invoked=true
              printf '%s\n' "$$" > "$2"
              ;;
            *'"type":"runner-inventory-refresh"'*)
              refreshes=$((refreshes + 1))
              if "$invoked"; then
                printf '{"type":"invoke-result","generation":%s,"result":{"id":"held","ok":true,\#
        "payload":{"refreshes":%s}}}\n' "$generation" "$refreshes"
              fi
              ;;
          esac
        done
        """#
        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(
            command: ["/bin/sh", "-c", script, "worker", framesFile.path, invokeReceived.path]))
        var invoking: Task<BridgeInvokeResponse, Never>?
        do {
            try await gateway.connect(
                url: #require(URL(string: "ws://worker.example.invalid")),
                credentials: GatewayNodeSessionCredentials(),
                connectOptions: GatewayConnectOptions(
                    role: "node",
                    scopes: [],
                    caps: ["system"],
                    commands: ["system.run"],
                    permissions: [:],
                    clientId: "openclaw-macos",
                    clientMode: "node",
                    clientDisplayName: "Worker Test",
                    includeDeviceIdentity: false),
                sessionBox: WebSocketSessionBox(session: socketSession),
                onConnected: {},
                onDisconnected: { _ in },
                onInvoke: { await worker.invoke($0) })
            let socket = try #require(socketSession.latestTask())
            let route = try #require(await gateway.currentRoute())
            #expect(await worker.setRoute(route, authorityGeneration: 1))
            await worker.gatewayConnected(ifCurrentRoute: route)
            let approval = try URLSessionWebSocketTask.Message.data(JSONSerialization.data(withJSONObject: [
                "type": "event",
                "event": "node.pair.resolved",
                "payload": [
                    "nodeId": "device-identity",
                    "requestId": "reapproval",
                    "decision": "approved",
                    "ts": 1,
                ],
            ]))
            if retireRouteBeforeApproval {
                #expect(await worker.setRoute(nil, authorityGeneration: 2))
                let receives = socket.snapshotCallbackReceiveCount()
                socket.emitReceiveSuccess(approval)
                try await TestWait.state("approval receive callback") {
                    socket.snapshotCallbackReceiveCount() > receives
                }
                #expect(await worker.setRoute(route, authorityGeneration: 3))
                await worker.gatewayConnected(ifCurrentRoute: route)
            }
            let activeInvoke = Task {
                await worker.invoke(BridgeInvokeRequest(id: "held", command: "system.run"))
            }
            invoking = activeInvoke
            let workerPID = try await TestProcessSupport.waitForPID(in: invokeReceived)
            socket.emitReceiveSuccess(approval)
            let response = try await TestWait.value(of: activeInvoke, "inventory refresh response")
            #expect(response.ok)
            #expect(response.payload?.dictionaryValue?["refreshes"]?.intValue == 1)
            #expect(await worker.isWorkerHostingEnabled())
            #expect(await gateway.currentRoute() == route)
            #expect(socketSession.snapshotMakeCount() == 1)
            #expect(socket.snapshotCancelCount() == 0)
            #expect(!TestProcessSupport.processIsGone(workerPID))

            let frames = try String(contentsOf: framesFile, encoding: .utf8).split(separator: "\n").map {
                try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any])
            }
            let invoke = try #require(frames.first { $0["type"] as? String == "invoke" })
            let refreshes = frames.filter { $0["type"] as? String == "runner-inventory-refresh" }
            #expect(refreshes.count == 1)
            #expect(refreshes.first?["generation"] as? UInt64 == invoke["generation"] as? UInt64)
            #expect(frames.filter { $0["type"] as? String == "gateway-connection" }.count ==
                (retireRouteBeforeApproval ? 5 : 2))
            #expect(!frames.contains { $0["type"] as? String == "invoke-cancel" })
            await gateway.disconnect()
            await worker.stop()
        } catch {
            await gateway.disconnect()
            await worker.stop()
            _ = await invoking?.value
            throw error
        }
    }

    @Test(arguments: [
        OpenClawSystemCommand.run.rawValue,
        "mcp.tools.call.v1",
        "codex.terminal.resume.v1",
        "system.worker.start",
    ])
    func `Mac runtime forwards worker-owned commands to the shared worker`(command: String) async {
        let worker = StubMacNodeHostWorker(commands: command == "system.worker.start" ? [] : [command])
        let runtime = MacNodeRuntime(nodeHostWorker: worker)

        let response = await runtime.handleInvoke(BridgeInvokeRequest(
            id: "worker-run",
            command: command,
            paramsJSON: #"{"command":["/usr/bin/true"]}"#))

        #expect(response.ok)
        #expect(response.payloadJSON == #"{"owner":"cli"}"#)
        #expect(await worker.invokedCommands() == [command])
    }

    @Test(arguments: [OpenClawScreenCommand.snapshot.rawValue, OpenClawComputerCommand.act.rawValue])
    func `selected CUA provider gives the command pair exclusively to the worker`(command: String) async {
        let worker = StubMacNodeHostWorker(commands: [command])
        let services = await MainActor.run { MacNodeRuntimeTests.MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })

        let response = await runtime.handleInvoke(BridgeInvokeRequest(
            id: "cua-owned",
            command: command,
            paramsJSON: "{}"))

        #expect(response.ok)
        #expect(response.payloadJSON == #"{"owner":"cli"}"#)
        #expect(await worker.invokedCommands() == [command])
    }

    @Test func `selected CUA provider never falls back to native snapshot`() async {
        let worker = StubMacNodeHostWorker(commands: [])
        let services = await MainActor.run { MacNodeRuntimeTests.MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { true },
            computerControlProvider: { .cua })

        let response = await runtime.handleInvoke(BridgeInvokeRequest(
            id: "cua-unavailable",
            command: OpenClawScreenCommand.snapshot.rawValue))

        #expect(!response.ok)
        #expect(response.error?.message == "UNAVAILABLE: selected CUA provider is not ready")
        #expect(await worker.invokedCommands().isEmpty)
    }

    @Test(arguments: [
        MacNodeCodexThreadCatalogContract.listCommand,
        MacNodeCodexThreadCatalogContract.turnsCommand,
    ])
    func `native session catalogs own commands shared with the worker`(command: String) async {
        let worker = StubMacNodeHostWorker(commands: [command])
        let payload = #"{"owner":"native"}"#
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            codexThreadCatalogEnabled: { true },
            codexThreadListRequest: { _ in payload },
            codexThreadTurnsRequest: { _ in payload })

        let response = await runtime.handleInvoke(BridgeInvokeRequest(
            id: "native-catalog",
            command: command,
            paramsJSON: #"{"limit":1}"#))

        #expect(response.ok)
        #expect(response.payloadJSON == payload)
        #expect(await worker.invokedCommands().isEmpty)
    }

    @Test(arguments: [
        MacNodeCodexThreadCatalogContract.listCommand,
        MacNodeCodexThreadCatalogContract.turnsCommand,
    ])
    func `worker owns Codex catalog commands when native catalog is disabled`(command: String) async {
        let worker = StubMacNodeHostWorker(commands: [command])
        let nativeCatalogEnabledReads = OSAllocatedUnfairLock(initialState: 0)
        let runtime = MacNodeRuntime(
            nodeHostWorker: worker,
            codexThreadCatalogEnabled: {
                nativeCatalogEnabledReads.withLock {
                    $0 += 1
                    return false
                }
            })

        let response = await runtime.handleInvoke(BridgeInvokeRequest(
            id: "worker-codex-catalog",
            command: command,
            paramsJSON: #"{"limit":1}"#))

        #expect(response.ok)
        #expect(response.payloadJSON == #"{"owner":"cli"}"#)
        #expect(await worker.invokedCommands() == [command])
        #expect(nativeCatalogEnabledReads.withLock { $0 } == 1)
    }

    @Test func `worker cannot bypass native capability consent`() async {
        let command = OpenClawComputerCommand.act.rawValue
        let worker = StubMacNodeHostWorker(commands: [command])
        let services = await MainActor.run { MacNodeRuntimeTests.MainActorServicesProbe() }
        let runtime = await MacNodeRuntime(
            nodeHostWorker: worker,
            desktopAvailability: services.desktopAvailability,
            makeMainActorServices: { services },
            computerControlEnabled: { false },
            computerControlProvider: { .cua },
            codexThreadCatalogEnabled: { false })

        let response = await runtime.handleInvoke(BridgeInvokeRequest(
            id: "native-disabled",
            command: command))

        #expect(!response.ok)
        #expect(response.error?.code == .permissionMissing)
        #expect(response.error?.details == .init(capabilities: ["computerControl"], state: .disabledInOpenClaw))
        #expect(await worker.invokedCommands().isEmpty)
    }

    @Test(arguments: [
        OpenClawCanvasCommand.present.rawValue,
        OpenClawCanvasCommand.hide.rawValue,
        OpenClawCanvasCommand.navigate.rawValue,
    ])
    func `worker cannot bypass the canvas presenter consent gate`(command: String) async {
        await TestIsolation.withUserDefaultsValues([canvasEnabledKey: false]) {
            let worker = StubMacNodeHostWorker(commands: [command])
            let runtime = MacNodeRuntime(nodeHostWorker: worker)

            let response = await runtime.handleInvoke(BridgeInvokeRequest(
                id: "canvas-disabled",
                command: command))

            #expect(!response.ok)
            #expect(response.error?.code == .permissionMissing)
            #expect(response.error?.details == .init(capabilities: ["canvas"], state: .disabledInOpenClaw))
            #expect(await worker.invokedCommands().isEmpty)
        }
    }

    @Test func `worker cannot claim commands in the retired canvas namespace`() async {
        await TestIsolation.withUserDefaultsValues([canvasEnabledKey: true]) {
            let command = "canvas.plugin.render"
            let worker = StubMacNodeHostWorker(commands: [command])
            let runtime = MacNodeRuntime(nodeHostWorker: worker)

            let response = await runtime.handleInvoke(BridgeInvokeRequest(
                id: "canvas-retired",
                command: command))

            #expect(!response.ok)
            #expect(response.error?.code == .invalidRequest)
            #expect(response.error?.message == "INVALID_REQUEST: unknown command")
            #expect(await worker.invokedCommands().isEmpty)
        }
    }

    @Test func `capability union preserves native order and adds worker commands once`() {
        #expect(MacNodeModeCoordinator.mergingUnique(
            ["canvas", "screen", "system"],
            ["system", "mcp"]) == ["canvas", "screen", "system", "mcp"])
    }

    @Test func `provider selection filters command ownership and publishes each provider descriptor`() throws {
        let descriptor = OpenClawProtocol.AnyCodable([
            "contractVersion": OpenClawProtocol.AnyCodable(2),
        ])
        let manifest = MacNodeHostManifest(
            version: "test",
            caps: ["screen", "computer"],
            commands: [OpenClawScreenCommand.snapshot.rawValue, OpenClawComputerCommand.act.rawValue],
            computerUse: descriptor,
            pathEnv: "/usr/bin:/bin")

        let peekaboo = try #require(MacNodeModeCoordinator.workerManifest(manifest, for: .peekaboo))
        #expect(!peekaboo.commands.contains(OpenClawScreenCommand.snapshot.rawValue))
        #expect(!peekaboo.commands.contains(OpenClawComputerCommand.act.rawValue))
        #expect(peekaboo.computerUse == nil)
        let peekabooDescriptor = try #require(MacNodeModeCoordinator.computerUseDescriptor(
            provider: .peekaboo,
            commands: [OpenClawScreenCommand.snapshot.rawValue, OpenClawComputerCommand.act.rawValue],
            workerManifest: peekaboo))
        let peekabooJSON = try JSONEncoder().encode(peekabooDescriptor)
        let peekabooObject = try #require(
            JSONSerialization.jsonObject(with: peekabooJSON) as? [String: Any])
        #expect(peekabooObject["contractVersion"] as? Int == 2)
        #expect((peekabooObject["provider"] as? [String: Any])?["id"] as? String == "peekaboo")
        let actions = try #require(peekabooObject["actions"] as? [String])
        #expect(actions.contains("get_window_state"))
        #expect(actions.contains("invoke_menu"))
        #expect(!actions.contains("zoom"))
        #expect(!actions.contains("get_browser_state"))
        #expect(!actions.contains("start_recording"))
        let features = try #require(peekabooObject["features"] as? [String: Any])
        #expect(features["recording"] as? Bool == false)
        #expect(features["agentCursor"] as? Bool == true)
        #expect(features["multiDisplay"] as? Bool == true)

        let cua = try #require(MacNodeModeCoordinator.workerManifest(manifest, for: .cua))
        #expect(cua.commands == manifest.commands)
        #expect(MacNodeModeCoordinator.computerUseDescriptor(
            provider: .cua,
            commands: cua.commands,
            workerManifest: cua) == descriptor)
    }

    @Test(arguments: [ComputerControlProvider.peekaboo, .cua])
    func `bounded native bridge omits desktop attachment without changing provider ownership`(
        provider: ComputerControlProvider) throws
    {
        let manifest = MacNodeHostManifest(
            version: "test",
            caps: ["screen", "computer", "system"],
            commands: ["desktop.stream", "screen.snapshot", "computer.act", "system.run"],
            computerUse: OpenClawProtocol.AnyCodable(["contractVersion": 2]),
            pathEnv: "/usr/bin:/bin")
        let direct = try #require(MacNodeModeCoordinator.workerManifest(manifest, for: provider))
        let native = try #require(MacNodeModeCoordinator.workerManifest(
            manifest, for: provider, supportsDesktopStreaming: false))
        #expect(direct.commands.contains("desktop.stream"))
        #expect(native.commands == direct.commands.filter { $0 != "desktop.stream" })
        #expect(native.caps == direct.caps)
        #expect(native.computerUse == direct.computerUse)
        #expect(native.pathEnv == direct.pathEnv)
    }

    @Test func `elevation host never advertises a persisted CUA provider`() throws {
        let suiteName = "MacNodeElevationHostProviderTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        defaults.set(true, forKey: computerControlEnabledKey)
        defaults.set(ComputerControlProvider.cua.rawValue, forKey: computerControlProviderKey)
        let provider = ComputerControlProvider.current(
            defaults: defaults,
            cuaAvailable: true,
            launchPlan: AppLaunchRuntimePlan(arguments: ["OpenClaw", "--elevation-host"]))
        #expect(provider == .peekaboo)

        let cuaDescriptor = OpenClawProtocol.AnyCodable(["provider": "cua"])
        let manifest = MacNodeHostManifest(
            version: "test",
            caps: ["screen", "computer"],
            commands: [OpenClawScreenCommand.snapshot.rawValue, OpenClawComputerCommand.act.rawValue],
            computerUse: cuaDescriptor,
            pathEnv: "/usr/bin:/bin")
        let workerManifest = try #require(MacNodeModeCoordinator.workerManifest(manifest, for: provider))
        #expect(workerManifest.computerUse == nil)
        let advertised = try #require(MacNodeModeCoordinator.computerUseDescriptor(
            provider: provider,
            commands: manifest.commands,
            workerManifest: workerManifest))
        let data = try JSONEncoder().encode(advertised)
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        #expect((object["provider"] as? [String: Any])?["id"] as? String == "peekaboo")
    }

    @Test func `stale route updates cannot replace newer worker authority`() async {
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        #expect(await worker.setRoute(nil, authorityGeneration: 4))
        #expect(await worker.setRoute(nil, authorityGeneration: 4))
        #expect(await worker.setRoute(nil, authorityGeneration: 5))
        #expect(await worker.setRoute(nil, authorityGeneration: 3) == false)
        #expect(await worker.setRoute(nil, authorityGeneration: 4) == false)
    }

    @Test func `worker forces app exec host without fallback or startup respawn`() async throws {
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let script = """
        test "$OPENCLAW_NODE_EXEC_HOST" = app || exit 42
        test "$OPENCLAW_NODE_EXEC_FALLBACK" = 0 || exit 43
        test "$OPENCLAW_NO_RESPAWN" = 1 || exit 46
        printf '%s\\n' '{"type":"ready","version":"test","manifest":{"caps":["system"],"commands":["system.run"],\
        "pathEnv":"/usr/bin:/bin"},"inventory":{"skills":null,"pluginTools":[]}}'
        # Progress belongs to the invoke; ready already lets the app send that invoke.
        while IFS= read -r line; do
          case "$line" in
            *'"id":"worker-permission"'*)
              printf '%s\\n' '{"type":"invoke-result","generation":0,"result":{"id":"worker-permission","ok":false,"error":{"code":"PERMISSION_MISSING","message":"PERMISSION_MISSING: screenRecording","details":{"capabilities":["screenRecording"],"state":"restart-required"}}}}'
              ;;
            *'"type":"invoke"'*)
              printf '%s\\n' '{"type":"gateway-request","generation":0,"id":"gateway-1",\
        "method":"node.invoke.progress","params":{"invokeId":"worker-run","nodeId":"","seq":0,"chunk":"hello"},\
        "timeoutMs":1000}'
              IFS= read -r unavailable
              printf '%s' "$unavailable" | grep -q '"type":"gateway-response"' || exit 44
              printf '%s' "$unavailable" | grep -q '"ok":false' || exit 45
              printf '%s\\n' '{"type":"invoke-result","generation":0,"result":{"id":"worker-run","ok":true,\
        "payload":{"owner":"cli","generations":[0,1,9007199254740993,18446744073709551615],"flags":[false,true]}}}'
              ;;
          esac
        done
        """

        let manifest = try await worker.start(launch: MacNodeHostWorkerLaunch(
            command: ["/bin/sh", "-c", script]))
        #expect(manifest.commands == ["system.run"])
        let response = await worker.invoke(BridgeInvokeRequest(
            id: "worker-run",
            command: "system.run",
            paramsJSON: #"{"command":["/usr/bin/true"]}"#))
        let permissionResponse = await worker.invoke(BridgeInvokeRequest(
            id: "worker-permission", command: "system.run", paramsJSON: "{}"))
        await worker.stop()
        #expect(response.ok)
        #expect(permissionResponse.error == OpenClawNodeError(
            code: .permissionMissing,
            message: "PERMISSION_MISSING: screenRecording",
            details: .init(capabilities: ["screenRecording"], state: .restartRequired)))

        struct Response: Decodable {
            struct Payload: Decodable {
                let owner: String
                let generations: [UInt64]
                let flags: [Bool]
            }

            let payload: Payload
        }
        let decoded = try JSONDecoder().decode(Response.self, from: JSONEncoder().encode(response))
        #expect(decoded.payload.owner == "cli")
        #expect(decoded.payload.generations == [0, 1, 9_007_199_254_740_993, UInt64.max])
        #expect(decoded.payload.flags == [false, true])
    }

    @Test func `worker strips inherited CUA values and receives only the app-provided endpoint`() async throws {
        let endpoint = CuaDriverWorkerEndpoint(
            socketPath: "/private/test/cua.sock",
            binaryPath: "/Applications/OpenClaw.app/Contents/Resources/cua-driver")
        let endpointValue = try endpoint.environmentValue()
        let inheritedKeys = [CuaDriverWorkerEnvironment.endpoint] +
            CuaDriverWorkerEnvironment.inheritedFamilyPrefixes.flatMap {
                [$0 + "SOCKET_PATH", $0 + "BINARY_PATH"]
            }
        let inheritedEnvironment = Dictionary(uniqueKeysWithValues: inheritedKeys.map {
            ($0, Optional("inherited"))
        })
        let script = """
        test "$OPENCLAW_CUA_DRIVER_ENDPOINT" = "$1" || exit 41
        test "$(env | grep -Ec '^(OPENCLAW_)?CUA_DRIVER_')" = 1 || exit 42
        printf '%s\\n' '{"type":"ready","version":"test","manifest":{"caps":[],"commands":[],\
        "pathEnv":"/usr/bin:/bin"},"inventory":{"skills":null,"pluginTools":[]}}'
        while IFS= read -r line; do :; done
        """

        try await TestIsolation.withEnvValues(inheritedEnvironment) {
            let worker = MacNodeHostWorker(session: GatewayNodeSession())
            _ = try await worker.start(launch: MacNodeHostWorkerLaunch(
                command: ["/bin/sh", "-c", script, "worker", endpointValue],
                environment: [
                    CuaDriverWorkerEnvironment.endpoint: endpointValue,
                ]))
            await worker.stop()
        }
    }

    @Test func `unbound worker strips every inherited CUA endpoint value`() async throws {
        let inheritedKeys = [CuaDriverWorkerEnvironment.endpoint] +
            CuaDriverWorkerEnvironment.inheritedFamilyPrefixes.flatMap {
                [$0 + "SOCKET_PATH", $0 + "BINARY_PATH"]
            }
        let inheritedEnvironment = Dictionary(uniqueKeysWithValues: inheritedKeys.map {
            ($0, Optional("inherited"))
        })
        let script = """
        test "$(env | grep -Ec '^(OPENCLAW_)?CUA_DRIVER_')" = 0 || exit 41
        printf '%s\\n' '{"type":"ready","version":"test","manifest":{"caps":[],"commands":[],\
        "pathEnv":"/usr/bin:/bin"},"inventory":{"skills":null,"pluginTools":[]}}'
        while IFS= read -r line; do :; done
        """

        try await TestIsolation.withEnvValues(inheritedEnvironment) {
            let worker = MacNodeHostWorker(session: GatewayNodeSession())
            _ = try await worker.start(launch: MacNodeHostWorkerLaunch(
                command: ["/bin/sh", "-c", script]))
            await worker.stop()
        }
    }
}

extension MacNodeHostWorkerTests {
    @Test(arguments: [false, true])
    func `worker cancellation settles when the child suppresses its result`(cancelThroughTask: Bool) async throws {
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let marker = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-worker-cancel-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: marker) }
        let script = """
        printf '%s\\n' '{"type":"ready","version":"test","manifest":{"caps":["terminal"],\
        "commands":["codex.terminal.resume.v1"],"pathEnv":"/usr/bin:/bin"},"inventory":{"skills":null,\
        "pluginTools":[]}}'
        IFS= read -r buffered_invoke
        IFS= read -r input
        IFS= read -r buffered_cancel
        printf '%s' "$buffered_invoke" | grep -q '"id":"terminal-1"' || exit 40
        printf '%s' "$input" | grep -q '"type":"invoke-input"' || exit 41
        printf '%s' "$input" | grep -q '"invokeId":"terminal-1"' || exit 42
        printf '%s' "$input" | grep -q '"seq":7' || exit 43
        printf '%s' "$buffered_cancel" | grep -q '"type":"invoke-cancel"' || exit 44
        printf '%s' "$buffered_cancel" | grep -q '"invokeId":"terminal-1"' || exit 45
        IFS= read -r active_invoke
        printf '%s' "$active_invoke" | grep -q '"id":"terminal-2"' || exit 46
        printf '%s\\n' "$$" > "$1"
        IFS= read -r active_cancel
        printf '%s' "$active_cancel" | grep -q '"type":"invoke-cancel"' || exit 47
        printf '%s' "$active_cancel" | grep -q '"invokeId":"terminal-2"' || exit 48
        while IFS= read -r line; do :; done
        """

        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(
            command: ["/bin/sh", "-c", script, "worker", marker.path]))
        await worker.handleInput(invokeId: "terminal-1", seq: 7, payloadJSON: #"{"data":"x"}"#)
        await worker.cancel(invokeId: "terminal-1")
        var invoking: Task<BridgeInvokeResponse, Never>?
        do {
            let buffered = await worker.invoke(BridgeInvokeRequest(
                id: "terminal-1",
                command: "codex.terminal.resume.v1"))
            guard !Task.isCancelled else {
                Issue.record("Still waiting for buffered invocation cancellation")
                throw CancellationError()
            }
            #expect(!buffered.ok)
            #expect(buffered.error?.message == "UNAVAILABLE: node-host worker invocation cancelled")

            let activeInvoke = Task {
                await worker.invoke(BridgeInvokeRequest(
                    id: "terminal-2",
                    command: "codex.terminal.resume.v1"))
            }
            invoking = activeInvoke
            _ = try await TestProcessSupport.waitForPID(in: marker)
            if cancelThroughTask {
                activeInvoke.cancel()
            } else {
                await worker.cancel(invokeId: "terminal-2")
            }
            let active = try await TestWait.value(of: activeInvoke, "active invocation cancellation")
            await worker.stop()
            #expect(!active.ok)
            #expect(active.error?.message == "UNAVAILABLE: node-host worker invocation cancelled")
        } catch {
            await worker.stop()
            _ = await invoking?.value
            throw error
        }
    }

    @Test(arguments: [false, true])
    func `pre cancelled worker caller does not dispatch or poison a reused invoke id`(
        bufferedControls: Bool) async throws
    {
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let script = """
        printf '%s\\n' '{"type":"ready","version":"test",\
        "manifest":{"caps":["system"],"commands":["system.run"],"pathEnv":"/usr/bin:/bin"}}'
        for expected in shared barrier; do
          IFS= read -r invoke
          printf '%s' "$invoke" | grep -q '"type":"invoke"' || exit 40
          printf '%s' "$invoke" | grep -q "\\\"id\\\":\\\"$expected\\\"" || exit 41
          printf '{"type":"invoke-result","generation":0,"result":{"id":"%s","ok":true}}\\n' "$expected"
        done
        while IFS= read -r line; do :; done
        """
        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(command: ["/bin/sh", "-c", script]))
        if bufferedControls {
            await worker.handleInput(invokeId: "shared", seq: 7, payloadJSON: #"{"data":"x"}"#)
            await worker.cancel(invokeId: "shared")
            await worker.cancel(invokeId: "other")
        }
        let entry = AsyncTestGate()
        let cancelled = Task {
            await entry.wait()
            return await worker.invoke(BridgeInvokeRequest(id: "shared", command: "system.run"))
        }
        cancelled.cancel()
        do {
            let response = try await TestWait.value(of: cancelled, "pre-cancelled invocation")
            #expect(!response.ok)
            #expect(response.error?.message == "UNAVAILABLE: node-host worker invocation cancelled")
            let reused = await worker.invoke(BridgeInvokeRequest(id: "shared", command: "system.run"))
            #expect(reused.ok)
            let barrier = await worker.invoke(BridgeInvokeRequest(id: "barrier", command: "system.run"))
            #expect(barrier.ok)
            if bufferedControls {
                let other = await worker.invoke(BridgeInvokeRequest(id: "other", command: "system.run"))
                guard !Task.isCancelled else {
                    Issue.record("Still waiting for other buffered invocation cancellation")
                    throw CancellationError()
                }
                #expect(other.error?.message == "UNAVAILABLE: node-host worker invocation cancelled")
            }
            await worker.stop()
        } catch {
            entry.open()
            cancelled.cancel()
            await worker.stop()
            _ = await cancelled.value
            throw error
        }
    }

    @Test func `ready worker exit notifies its route owner`() async throws {
        try await confirmation("unexpected worker exit") { confirmed in
            let exitGate = AsyncTestGate()
            let expectedGeneration: UInt64 = 42
            let worker = MacNodeHostWorker(session: GatewayNodeSession()) { generation in
                #expect(generation == expectedGeneration)
                confirmed()
                exitGate.open()
            }
            let script = """
            printf '%s\\n' '{"type":"ready","version":"test","workerHostingEnabled":true,\
            "manifest":{"caps":["system"],"commands":["system.run"],"pathEnv":"/usr/bin:/bin"},\
            "inventory":{"skills":null,"pluginTools":[]}}'
            sleep 0.05
            exit 7
            """

            _ = try await worker.start(launch: MacNodeHostWorkerLaunch(
                command: ["/bin/sh", "-c", script],
                configurationGeneration: expectedGeneration))
            await exitGate.wait()
            #expect(await worker.isWorkerHostingEnabled() == false)
        }
    }

    @Test func `worker deinit terminates its owned process`() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-worker-deinit-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let pidFile = directory.appendingPathComponent("worker.pid")
        defer {
            TestProcessSupport.killLeakedProcesses(in: [pidFile])
            try? FileManager.default.removeItem(at: directory)
        }
        var worker: MacNodeHostWorker? = MacNodeHostWorker(session: GatewayNodeSession())
        let script = """
        printf '%s\n' "$$" > "$1"
        printf '%s\n' '{"type":"ready","version":"test","manifest":{"caps":[],"commands":[],"pathEnv":"/bin"}}'
        while :; do /bin/sleep 1; done
        """

        _ = try await #require(worker).start(launch: MacNodeHostWorkerLaunch(command: [
            "/bin/sh",
            "-c",
            script,
            "worker",
            pidFile.path,
        ]))
        let pid = try await TestProcessSupport.waitForPID(in: pidFile)

        worker = nil

        #expect(try await TestProcessSupport.waitUntilGone(pid))
    }

    @Test func `changed worker command replaces the running process`() async throws {
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let firstScript = """
        printf '%s\\n' '{"type":"ready","version":"first","manifest":{"caps":["system"],"commands":["system.run"],\
        "pathEnv":"/usr/bin:/bin"},"inventory":{"skills":null,"pluginTools":[]}}'
        while IFS= read -r line; do :; done
        """
        let secondScript = """
        printf '%s\\n' '{"type":"ready","version":"second","manifest":{"caps":["system"],"commands":["system.run"],\
        "pathEnv":"/usr/bin:/bin"},"inventory":{"skills":null,"pluginTools":[]}}'
        while IFS= read -r line; do :; done
        """

        let first = try await worker.start(launch: MacNodeHostWorkerLaunch(
            command: ["/bin/sh", "-c", firstScript]))
        let second = try await worker.start(launch: MacNodeHostWorkerLaunch(
            command: ["/bin/sh", "-c", secondScript]))

        #expect(first.version == "first")
        #expect(second.version == "second")
        await worker.stop()
    }

    @Test func `stop cancels a changed launch during worker cleanup`() async throws {
        let directory = try makeTempDirForTests()
        let firstPIDFile = directory.appendingPathComponent("first.pid")
        let replacementPIDFile = directory.appendingPathComponent("replacement.pid")
        defer {
            TestProcessSupport.killLeakedProcesses(in: [replacementPIDFile, firstPIDFile])
            try? FileManager.default.removeItem(at: directory)
        }
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let script = """
        printf '%s\n' "$$" > "$1"
        printf '%s\n' '{"type":"ready","version":"test","workerHostingEnabled":true,"manifest":{"caps":[],\
        "commands":[],"pathEnv":"/bin"}}'
        kill -STOP "$$"
        """
        let command = ["/bin/sh", "-c", script, "worker"]

        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(command: command + [firstPIDFile.path]))
        let firstPID = try #require(TestProcessSupport.pollPID(in: firstPIDFile))
        let cleanupTasks = OSAllocatedUnfairLock<(
            hosting: Task<Bool, Never>,
            stop: Task<Void, Never>)?>(initialState: nil)
        let observer = NotificationCenter.default.addObserver(
            forName: .openclawNodeHostHostingChanged,
            object: worker,
            queue: nil)
        { _ in
            guard !TestProcessSupport.processIsGone(firstPID) else { return }
            let hosting = Task.immediate { await worker.isWorkerHostingEnabled() }
            let stop = Task.immediate { await worker.stop() }
            cleanupTasks.withLock { $0 = (hosting, stop) }
        }
        defer { NotificationCenter.default.removeObserver(observer) }

        do {
            _ = try await worker.start(launch: MacNodeHostWorkerLaunch(command: command + [replacementPIDFile.path]))
            Issue.record("The replacement worker started")
            await worker.stop()
        } catch {
            #expect(error.localizedDescription == "worker stopped")
        }
        let tasks = try #require(cleanupTasks.withLock { $0 }, "Hosting must turn off before the old worker is reaped")
        #expect(await tasks.hosting.value == false)
        await tasks.stop.value
        #expect(!FileManager.default.fileExists(atPath: replacementPIDFile.path))
    }

    @Test func `stop waits for the worker leader and reaps its descendants`() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-worker-stop-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let leaderPIDFile = directory.appendingPathComponent("leader.pid")
        let descendantPIDFile = directory.appendingPathComponent("descendant.pid")
        let termCompleteFile = directory.appendingPathComponent("term-complete")
        defer {
            TestProcessSupport.killLeakedProcesses(in: [descendantPIDFile, leaderPIDFile])
            try? FileManager.default.removeItem(at: directory)
        }
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        // Keep TERM entry in shell builtins so helper scheduling cannot consume
        // the owner's bounded shutdown grace before the marker is written.
        let script = """
        printf '%s\n' "$$" > "$1"
        /bin/sh -c 'trap "" HUP TERM; printf "%s\\n" "$$" > "$1"; while :; do /bin/sleep 1; done' \
          descendant "$2" </dev/null >/dev/null 2>&1 &
        while [ ! -s "$2" ]; do /bin/sleep 0.01; done
        trap ': > "$3"; /bin/sleep 0.2; exit 0' TERM
        printf '%s\n' '{"type":"ready","version":"test","manifest":{"caps":[],"commands":[],"pathEnv":"/bin"}}'
        while IFS= read -r line; do :; done
        """

        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(command: [
            "/bin/sh",
            "-c",
            script,
            "worker",
            leaderPIDFile.path,
            descendantPIDFile.path,
            termCompleteFile.path,
        ]))
        let leaderPID = try await TestProcessSupport.waitForPID(in: leaderPIDFile)
        let descendantPID = try await TestProcessSupport.waitForPID(in: descendantPIDFile)

        await worker.stop()

        #expect(FileManager.default.fileExists(atPath: termCompleteFile.path))
        #expect(TestProcessSupport.processIsGone(leaderPID))
        #expect(TestProcessSupport.processIsGone(descendantPID))
    }

    @Test func `worker drains stdout while a large stdin frame is backpressured`() async throws {
        let directory = try makeTempDirForTests()
        defer { try? FileManager.default.removeItem(at: directory) }
        let firstReceived = directory.appendingPathComponent("first-received.pid")
        let worker = MacNodeHostWorker(session: GatewayNodeSession())
        let script = """
        printf '%s\\n' '{"type":"ready","version":"test","manifest":{"caps":["system"],"commands":["system.run"],\
        "pathEnv":"/usr/bin:/bin"},"inventory":{"skills":null,"pluginTools":[]}}'
        IFS= read -r first
        printf '%s\\n' "$$" > "$1"
        # Wait for the large write to begin before filling stdout. Neither pipe
        # can finish unless the app drains output independently of its writer.
        head -c 1 >/dev/null
        printf '{"type":"invoke-result","generation":0,"result":{"id":"first","ok":true,"payload":{"blob":"'
        head -c 2097152 /dev/zero | tr '\\000' x
        printf '"}}}\\n'
        # Buffer the remaining frame instead of timing the shell's large-line read.
        head -n 1 >/dev/null
        printf '%s\\n' '{"type":"invoke-result","generation":0,"result":{"id":"second","ok":true,\
        "payload":{"done":true}}}'
        while IFS= read -r line; do :; done
        """
        _ = try await worker.start(launch: MacNodeHostWorkerLaunch(
            command: ["/bin/sh", "-c", script, "worker", firstReceived.path]))

        do {
            let first = Task {
                await worker.invoke(BridgeInvokeRequest(
                    id: "first",
                    command: "system.run",
                    paramsJSON: #"{"command":["/usr/bin/true"]}"#))
            }
            _ = try await TestProcessSupport.waitForPID(in: firstReceived)
            let largeParams = #"{"blob":""# + String(repeating: "x", count: 2 * 1024 * 1024) + #""}"#
            let second = Task {
                await worker.invoke(BridgeInvokeRequest(
                    id: "second",
                    command: "system.run",
                    paramsJSON: largeParams))
            }
            let responses = try await [
                TestWait.value(of: first, "first backpressured response"),
                TestWait.value(of: second, "second backpressured response"),
            ]
            await worker.stop()
            let allResponsesSucceeded = responses.allSatisfy(\.ok)
            #expect(allResponsesSucceeded)
            let firstPayload = try #require(responses[0].payload?.value as? [String: Any])
            #expect((firstPayload["blob"] as? String)?.count == 2 * 1024 * 1024)
        } catch {
            await worker.stop()
            throw error
        }
    }

    // Regression: a worker that exits before its ready manifest must consume the
    // crash retry budget and carry its stderr into the start error. Before this,
    // startup-time CLI refusals (for example a state database schema mismatch)
    // never notified the retry policy, so the coordinator respawned the broken
    // CLI forever and the operator only ever saw "exited(1)" in os_log.
    @Test func `startup exit consumes retry budget and surfaces worker stderr`() async throws {
        let exitGate = AsyncTestGate()
        let exitGeneration = OSAllocatedUnfairLock<UInt64?>(initialState: nil)
        let worker = MacNodeHostWorker(
            session: GatewayNodeSession(),
            startupTimeout: 5,
            onUnexpectedExit: { generation in
                exitGeneration.withLock { $0 = generation }
                exitGate.open()
            })
        let script = """
        echo 'refused: state database uses newer schema version' >&2
        sleep 0.2
        exit 7
        """

        do {
            _ = try await worker.start(launch: MacNodeHostWorkerLaunch(
                command: ["/bin/sh", "-c", script],
                configurationGeneration: 3))
            Issue.record("worker start unexpectedly succeeded")
        } catch {
            let workerError = try #require(error as? MacNodeHostWorker.WorkerError)
            guard case let .unavailable(reason, diagnostic) = workerError else {
                Issue.record("worker start did not report an unavailable error")
                return
            }
            #expect(reason.contains("exited"))
            #expect(!reason.contains("state database"))
            #expect(diagnostic?.contains("state database uses newer schema version") == true)
            #expect(error.localizedDescription.contains("state database uses newer schema version"))
        }

        await exitGate.wait()
        #expect(exitGeneration.withLock { $0 } == 3)
        await worker.stop()
    }
}
