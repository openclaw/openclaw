import AppKit
import Foundation
import OpenClawKit
import OpenClawProtocol
import SwiftUI
import Testing
@testable import OpenClaw

private actor OnboardingMethodRecorder {
    private var methods: [String] = []

    func record(_ method: String) {
        self.methods.append(method)
    }

    func snapshot() -> [String] {
        self.methods
    }
}

private actor DesktopWizardFixture {
    private var selection = "unset"
    private var followUpFailed = false
    private var readAfterOff = false
    private var savedReads = 0
    private var interruptedReads: Int?

    private func failure(_ receipt: String) -> String {
        """
        {"done":true,"status":"error","desktopOutcome":"\(receipt)","error":"Private fixture detail"}
        """
    }

    func reply(_ method: String, message: URLSessionWebSocketTask.Message, scenario: String) throws -> String? {
        let data: Data? = switch message {
        case let .data(data): data
        case let .string(string): string.data(using: .utf8)
        @unknown default: nil
        }
        let request = try JSONSerialization.jsonObject(with: #require(data)) as? [String: Any]
        let params = try #require(request?["params"] as? [String: Any])
        switch method {
        case "computer.status":
            #expect(params["probe"] as? Bool == false)
            #expect(params["includeDesktop"] as? Bool == true)
            if self.selection == "cleared" { return #"{"desktop":{}}"# }
            var visible = self.selection
            if self.selection == "on" {
                self.savedReads += 1
                switch scenario {
                case "cancel-stale", "continue-stale", "inline-off-error": visible = "unset"
                case "follow-up-cancel", "follow-up-error", "cancel-unavailable": return #"{"desktop":{}}"#
                case "newer-off": visible = "off"
                case "refresh-off" where self.savedReads > 1: visible = "off"
                default: break
                }
            }
            if self.selection == "off", ["off-unavailable", "off-stale"].contains(scenario) {
                if !self.readAfterOff {
                    self.readAfterOff = true
                    if scenario == "off-unavailable" { return #"{"desktop":{}}"# }
                }
                visible = "on"
            }
            var actions = visible == "on" ? #"["test","repair","off"]"# : #"["setup"]"#
            if visible == "off", scenario == "off-incomplete" { actions = #"["setup","off"]"# }
            let pending = visible == "off" && scenario == "off-manual"
            let delayed = scenario == "saved-reload" && visible == "on" && self.savedReads < 3
            let replacing = scenario.hasPrefix("saved-replacement") && visible == "on" && self.savedReads < 3
            let application = replacing ? #""pendingApplication":true,"# : ""
            let target = pending ? "manual" : (visible == "on" && !delayed ? "interactive" : "none")
            let availability = visible == "on" ? "unknown" : (pending ? "available" : "unavailable")
            var lastTest = "null"
            if scenario == "model-failed", self.followUpFailed, visible == "on" {
                lastTest = #"{"outcome":"failed","atMs":42}"#
            }
            if visible == "on", scenario.hasPrefix("saved-") || scenario == "refresh-off" {
                lastTest = #"{"outcome":"passed","atMs":42}"#
            }
            var approval = visible == "on" ? "valid" : "missing"
            if replacing, scenario == "saved-replacement-unverified" {
                approval = self.savedReads == 1 ? "unknown" : "missing"
                actions = self.savedReads == 1 ? #"["test","off"]"# : #"["setup","off"]"#
            }
            if visible == "off", scenario == "off-unknown" { approval = "unknown" }
            if let reads = self.interruptedReads {
                self.interruptedReads = reads + 1
                if reads == 1 {
                    approval = "missing"
                    actions = #"["setup","off"]"#
                }
            }
            return """
            {"desktop":{"hostName":"Fixture Mac","platform":"darwin","target":"\(target)",
            "availability":"\(availability)","selection":"\(visible)","approval":"\(approval)",
            \(application)"actions":\(actions),"lastTest":\(lastTest)}}
            """
        case "wizard.start":
            #expect(params["flow"] as? String == "desktop")
            if self.selection == "on" {
                if params["desktopAction"] as? String == "test" {
                    #expect(scenario == "model-failed")
                    self.followUpFailed = true
                    return """
                    {"sessionId":"test","done":false,"step":{"id":"model","type":"note","executor":"client",
                    "message":"Choose a permitted model with vision and tool support in Model Setup, then retry."}}
                    """
                }
                if params["desktopAction"] as? String == "repair" {
                    #expect(scenario == "repair-error")
                    return """
                    {"sessionId":"repair","done":false,"step":{"id":"repair","type":"select","executor":"client",
                    "options":[{"value":"skip","label":"Skip"},{"value":"repair","label":"Repair and test"}]}}
                    """
                }
                #expect(params["desktopAction"] as? String == "off")
                if scenario == "throw-start", !self.followUpFailed {
                    self.followUpFailed = true
                    return nil
                }
                return #"{"sessionId":"disable","done":false,"step":{"id":"review-off","executor":"client","type":"note"}}"#
            }
            #expect(params["desktopAction"] as? String == "setup")
            return #"{"sessionId":"setup","done":false,"step":{"id":"review","type":"note","executor":"client"}}"#
        case "wizard.cancel":
            if scenario.hasPrefix("throw-") {
                #expect(params["sessionId"] as? String == "disable")
                if scenario == "throw-confirmed" {
                    self.selection = "off"
                    return #"{"status":"done","desktopOutcome":"off"}"#
                }
                if scenario == "throw-missing" { return #"{"status":"cancelled"}"# }
                let receipt = String(scenario.dropFirst("throw-".count))
                return #"{"status":"cancelled","desktopOutcome":"\#(receipt)"}"#
            }
            if scenario == "follow-up-cancel" {
                #expect(params["sessionId"] as? String == "disable")
                return #"{"status":"cancelled","desktopOutcome":"unchanged"}"#
            }
            #expect(params["sessionId"] as? String == "setup")
            return self.selection == "on"
                ? #"{"status":"cancelled","desktopOutcome":"saved"}"#
                : #"{"status":"cancelled","desktopOutcome":"unchanged"}"#
        default:
            #expect(method == "wizard.next")
            if self.selection == "testing" {
                #expect(params["sessionId"] as? String == "setup")
                #expect(params["answer"] == nil)
                self.selection = "on"
                if !scenario.hasPrefix("cancel-"), !scenario.hasPrefix("inline-off"), scenario != "continue-stale" {
                    return #"{"done":true,"status":"done","desktopOutcome":"saved"}"#
                }
                return """
                {"done":false,"step":{"id":"saved","executor":"client","type":"select","initialValue":"continue",
                "message":"Gateway desktop access was saved. Desktop test passed on Fixture Mac.",
                "options":[{"value":"continue","label":"Continue setup"},
                {"value":"off","label":"Turn off Gateway desktop control"}]}}
                """
            }
            let answer = try #require(params["answer"] as? [String: Any])
            if answer["stepId"] as? String == "review" {
                #expect(answer["value"] == nil)
                return """
                {"done":false,"step":{"id":"consent","type":"select","executor":"client",
                "message":"Allow OpenClaw to see and control this computer?","initialValue":"skip",
                "options":[{"value":"skip","label":"Skip for now"},
                {"value":"allow","label":"Allow and test on Fixture Mac"}]}}
                """
            }
            if answer["stepId"] as? String == "model" {
                return #"{"done":true,"desktopOutcome":"unchanged"}"#
            }
            if answer["stepId"] as? String == "repair" {
                #expect(params["sessionId"] as? String == "repair")
                #expect(answer["value"] as? String == "repair")
                return self.failure("unchanged")
            }
            if answer["stepId"] as? String == "saved" {
                #expect(params["sessionId"] as? String == "setup")
                if scenario.hasPrefix("inline-off") {
                    #expect(answer["value"] as? String == "off")
                    if scenario == "inline-off-error" { return self.failure("saved") }
                    self.selection = "off"
                    return #"{"done":false,"step":{"id":"disabled","type":"note","executor":"client"}}"#
                }
                #expect(answer["value"] as? String == "continue")
                return #"{"done":true,"desktopOutcome":"saved"}"#
            }
            if answer["stepId"] as? String == "review-off" {
                if scenario == "follow-up-error", !self.followUpFailed {
                    self.followUpFailed = true
                    return self.failure("unchanged")
                }
                #expect(answer["value"] == nil)
                return """
                {"done":false,"step":{"id":"off","type":"select","executor":"client",
                "initialValue":"skip","options":[{"value":"skip","label":"Skip"},{"value":"off","label":"Turn off"}]}}
                """
            }
            if self.selection == "off" {
                #expect(answer["stepId"] as? String == "disabled")
                return #"{"done":true,"desktopOutcome":"off"}"#
            }
            if self.selection == "on" {
                #expect(params["sessionId"] as? String == "disable")
                #expect(answer["stepId"] as? String == "off")
                #expect(answer["value"] as? String == "off")
                if scenario.hasPrefix("throw-"), !self.followUpFailed {
                    self.followUpFailed = true
                    return nil
                }
                if scenario == "off-cleared" {
                    self.selection = "cleared"
                    return #"{"done":true,"desktopOutcome":"cleared"}"#
                }
                if scenario == "off-interrupted" {
                    self.interruptedReads = 0
                    return self.failure("unknown")
                }
                self.selection = "off"
                if scenario == "off-incomplete" { return self.failure("unknown") }
                return #"{"done":false,"step":{"id":"disabled","type":"note","executor":"client"}}"#
            }
            #expect(params["sessionId"] as? String == "setup")
            #expect(answer["stepId"] as? String == "consent")
            if answer["value"] as? String == "skip" { return #"{"done":true,"desktopOutcome":"unchanged"}"# }
            #expect(answer["value"] as? String == "allow")
            if scenario == "grant-error" { return self.failure("unchanged") }
            self.selection = "testing"
            return """
            {"done":false,"status":"running","step":{"id":"permissions","executor":"gateway",
            "type":"progress","message":"Allow Screen Recording on Fixture Mac."}}
            """
        }
    }
}

private actor OnboardingRequestGate {
    private var released = false
    private var continuation: CheckedContinuation<Void, Never>?

    func wait() async {
        if !self.released {
            await withCheckedContinuation { continuation in
                self.continuation = continuation
            }
        }
    }

    func release() {
        self.released = true
        self.continuation?.resume()
        self.continuation = nil
    }
}

private func onboardingRequestMethod(from message: URLSessionWebSocketTask.Message) -> String? {
    let data: Data? = switch message {
    case let .data(data): data
    case let .string(string): string.data(using: .utf8)
    @unknown default: nil
    }
    guard let data,
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    return object["method"] as? String
}

private func respondToOnboardingHealth(
    task: GatewayTestWebSocketTask,
    id: String,
    method: String?) -> Bool
{
    guard method == "health" else { return false }
    task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id)))
    return true
}

private let verifiedInferenceModelRef = "openai/gpt-5.5"

private func verifiedInferenceResponse(id: String, utility: Bool = false) -> Data {
    let targetField = utility ? ",\"modelTarget\":\"utility\"" : ""
    return Data(
        """
        {
          "type": "res",
          "id": "\(id)",
          "ok": true,
          "payload": {
            "ok": true,
            "modelRef": "\(verifiedInferenceModelRef)",
            "latencyMs": 42\(targetField)
          }
        }
        """.utf8)
}

private func configuredAgentsResponse(
    id: String, modelRef: String, utility: Bool = false, primaryModel: String? = nil) -> Data
{
    let modelField = utility
        ? #""utilityModel": "\#(modelRef)""#
        : #""model": { "primary": "\#(modelRef)" }"#
    let primaryField = primaryModel.map { #", "model": { "primary": "\#($0)" }"# } ?? ""
    return Data(
        """
        {
          "type": "res",
          "id": "\(id)",
          "ok": true,
          "payload": {
            "defaultId": "main",
            "mainKey": "main",
            "scope": "per-sender",
            "agents": [{
              "id": "main",
              \(modelField)\(primaryField)
            }]
          }
        }
        """.utf8)
}

private func transientVerificationErrorResponse(id: String) -> Data {
    Data(
        """
        {
          "type": "res",
          "id": "\(id)",
          "ok": false,
          "error": { "code": "UNAVAILABLE", "message": "temporary disconnect" }
        }
        """.utf8)
}

@Suite(.serialized, .testWaitLimit)
@MainActor
struct OnboardingDashboardHandoffTests {
    @Test(
        .enabled(if: ProcessInfo.processInfo.environment["OPENCLAW_ONBOARDING_RENDER_DIR"] != nil),
        arguments: ["later", "browser", "node"])
    func `ready page names only its non-AI outcome`(completion: String) async throws {
        let output = try OnboardingRenderTests.outputDirectory()
        let state = AppState(preview: true)
        state.connectionMode = .local
        state.isPaused = true
        let view = OnboardingView(state: state)
        // Choosing "Set up later" leaves an explicit unconfigured selection.
        if completion == "later" { state.connectionMode = .unconfigured }
        if completion == "browser" { view.savedBrowserGatewayName = "Fixture browser Gateway" }
        if completion == "node" { view.finishState.connectionCompletion = .node("Fixture node Gateway") }
        _ = AppKitTestSupport.application
        let hosting = NSHostingView(rootView: view.readyPage()
            .frame(width: OnboardingView.windowWidth, height: OnboardingView.windowHeight)
            .environment(\.locale, Locale(identifier: "en_US")))
        hosting.setFrameSize(hosting.fittingSize)
        let window = NSWindow(contentRect: hosting.frame, styleMask: [], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = hosting
        defer {
            window.contentView = nil
            window.close()
        }
        hosting.layoutSubtreeIfNeeded()
        let elements = try await AppKitTestSupport.accessibilityElements(in: hosting)
        let names = elements.flatMap { element -> [String] in
            let value: Any? = element.accessibilityValue?()
            return [element.accessibilityLabel?(), AppKitTestSupport.accessibilityTitle(of: element), value as? String]
                .compactMap(\.self)
        }
        try #require(names.contains("You’re all set!"))
        #expect(names.contains("Gateway added") == (completion == "browser"))
        #expect(names.contains("Node setup complete") == (completion == "node"))
        #expect(names.contains("Configure later") == (completion == "later"))
        try OnboardingRenderTests.capturePage(
            view.readyPage(),
            name: "done-\(completion)",
            label: "Native page · \(completion) completion fixture · navigation omitted",
            output: output)
    }

    @Test func `a verified browser Gateway completes setup before Finish without a local Gateway`() async throws {
        let url = try #require(URL(string: "wss://studio.example"))
        await TestIsolation.withUserDefaultsValues([
            onboardingSeenKey: nil,
            onboardingVersionKey: nil,
            connectionModeKey: nil,
            primaryGatewayDeferredFingerprintKey: nil,
        ]) {
            let seen = AppStateStore.shared.onboardingSeen
            defer { AppStateStore.shared.onboardingSeen = seen }
            let state = AppState(preview: true)
            state.connectionMode = .unconfigured
            let view = OnboardingView(state: state)

            view.didSaveBrowserGateway(MacGatewayProfile(id: "studio", name: "Studio", url: url))

            #expect(AppDefaults.standard.bool(forKey: onboardingSeenKey))
            #expect(AppDefaults.standard.integer(forKey: onboardingVersionKey) == currentOnboardingVersion)
            #expect(ConnectionModeResolver.resolve(root: [:]).mode == .unconfigured)
            #expect(!view.finishState.didFinish)
        }
    }

    @Test func `saving a primary route clears browser completion and restores AI verification`() {
        let state = AppState(preview: true)
        state.connectionMode = .remote
        let view = OnboardingView(state: state, aiSetupRouteIdentityProvider: { nil })
        view.savedBrowserGatewayName = "Fixture browser Gateway"
        #expect(!view.pageOrder.contains(view.aiPageIndex))
        view.didSaveRemoteConnection()
        #expect(view.savedBrowserGatewayName == nil)
        #expect(view.pageOrder.contains(view.aiPageIndex))
        #expect(!view.aiSetup.connected)
        view.configuredGatewayProbe.invalidate()
    }

    @Test(arguments: [false, true])
    func `fresh activation finishes once and opens its role destination`(
        utility: Bool) async throws
    {
        try await self.freshActivation(utility: utility, scenario: "legacy")
    }

    @Test(arguments: [
        "skip", "cancel", "off", "remote", "returning", "close", "read-only",
        "cancel-stale", "cancel-unavailable", "continue-stale", "newer-off", "inline-off",
        "grant-error", "repair-error", "inline-off-error", "off-incomplete", "off-unavailable",
        "off-interrupted", "off-stale", "off-manual", "off-unknown", "off-cleared",
        "follow-up-cancel", "follow-up-error", "model-failed", "saved-reload",
        "saved-idle", "saved-replacement", "saved-replacement-unverified", "refresh-off", "throw-confirmed",
        "throw-start", "throw-unchanged", "throw-missing", "throw-off", "throw-cleared", "throw-unknown",
    ])
    func `desktop wizard preserves the verified destination`(scenario: String) async throws {
        try await self.freshActivation(utility: scenario == "cancel", scenario: scenario)
    }

    @Test(arguments: [false, true])
    func `desktop waits come from the leased hello before cancellable status`(configured: Bool) async throws {
        let requested = OnboardingRequestGate()
        let methods = OnboardingMethodRecorder()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, index in
                guard index > 0, let id = GatewayWebSocketTestSupport.requestID(from: message),
                      let method = onboardingRequestMethod(from: message) else { return }
                await methods.record(method)
                if respondToOnboardingHealth(task: task, id: id, method: method) { return }
                if method == "computer.status" { await requested.release() }
            }, receiveHook: { task, index in
                if index == 0 { return .data(GatewayWebSocketTestSupport.connectChallengeData()) }
                let data = GatewayWebSocketTestSupport.connectOkData(
                    id: task.snapshotConnectRequestID() ?? "connect",
                    capabilities: ["computer-desktop-setup-v1"],
                    scopes: ["operator.admin"])
                guard configured else { return .data(data) }
                var frame = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                var payload = try #require(frame["payload"] as? [String: Any])
                var policy = try #require(payload["policy"] as? [String: Any])
                policy["desktopOnboardingTimeouts"] = [
                    "desktop.mac-onboarding-status": 4000,
                    "desktop.mac-onboarding-reconnect": 16000,
                    "desktop.mac-onboarding-start": 50000,
                    "desktop.mac-onboarding-next": 1_400_000,
                    "desktop.mac-onboarding-cancel": 15000,
                    "desktop.mac-onboarding-cancel-reconnect": 2000,
                ]
                payload["policy"] = policy
                frame["payload"] = payload
                return .data(try JSONSerialization.data(withJSONObject: frame))
            })
        })
        let url = try #require(URL(string: "ws://localhost:18789"))
        let gateway = GatewayConnection(
            configProvider: { (url: url, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        let lease = try await gateway.acquireServerLease()
        let setup = OnboardingDesktopSetup(gateway: gateway, lease: lease)
        let attempt = Task { await setup.begin() }
        await requested.wait()
        attempt.cancel()
        let offered = await attempt.value
        #expect(!offered)
        #expect(await methods.snapshot() == ["health", "computer.status"])
        #expect(setup.timeouts.status == (configured ? 4000 : 5000))
        #expect(setup.timeouts.reconnect == (configured ? 16000 : 5000))
        #expect(setup.timeouts.start == (configured ? 50000 : 1_200_000))
        #expect(setup.timeouts.next == (configured ? 1_400_000 : 1_200_000))
        #expect(setup.timeouts.cancel == (configured ? 15000 : 10000))
        #expect(setup.timeouts.cancelReconnect == (configured ? 2000 : 5000))
        await gateway.shutdown()
    }

    @Test func `first run only offers an unset signed-in desktop with a server setup action`() {
        func eligible(
            target: String = "interactive",
            selection: String = "unset",
            approval: String = "missing",
            actions: [String] = ["setup"]) -> Bool
        {
            OnboardingDesktopSetup.Desktop(
                hostName: "Fixture Mac", platform: "darwin", target: target, selection: selection,
                approval: approval, availability: "unavailable", actions: actions, lastTest: nil).canOffer
        }
        #expect(eligible())
        #expect(eligible(target: "none"))
        #expect(!eligible(target: "managed"))
        #expect(!eligible(target: "manual"))
        #expect(!eligible(selection: "off"))
        #expect(!eligible(selection: "on"))
        #expect(!eligible(approval: "valid"))
        #expect(!eligible(actions: ["test", "off"]))
    }

    private func checkDesktopView(
        _ setup: OnboardingDesktopSetup,
        name: String? = nil,
        recovery: String? = nil,
        waiting: Bool? = nil) async throws
    {
        let directory = ProcessInfo.processInfo.environment["OPENCLAW_TEST_MENU_CAPTURE_DIR"]
        let savedReload = waiting == true || name == "onboarding-desktop-saved-reload"
        let savedIdle = waiting == false || name == "onboarding-desktop-saved-idle"
        guard recovery != nil || directory != nil || savedReload || savedIdle else { return }
        _ = AppKitTestSupport.application
        let hosting = NSHostingView(rootView: OnboardingDesktopSetupView(model: setup, complete: {})
            .frame(width: OnboardingView.windowWidth, height: OnboardingView.windowHeight)
            .background(Color(nsColor: .windowBackgroundColor))
            .environment(\.locale, Locale(identifier: "en_US"))
            .environment(\.colorScheme, .light))
        hosting.appearance = NSAppearance(named: .aqua)
        hosting.setFrameSize(hosting.fittingSize)
        let window = NSWindow(contentRect: hosting.frame, styleMask: [], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = hosting
        defer {
            window.contentView = nil
            window.close()
        }
        hosting.layoutSubtreeIfNeeded()
        if recovery != nil || savedReload || savedIdle {
            let elements = try await AppKitTestSupport.accessibilityElements(in: hosting)
            let labels = elements.flatMap { element -> [String] in
                let value: Any? = element.accessibilityValue?()
                return [AppKitTestSupport.accessibilityName(of: element), value as? String].compactMap { $0 }
            }
            if savedReload || savedIdle {
                #expect(labels.contains("Gateway computer access was saved."))
                #expect(labels.contains("The desktop test passed."))
                let restart = labels.contains { $0.contains("restart the Gateway") }
                #expect(restart == savedReload)
                if savedReload, setup.desktop?.target == "interactive" {
                    #expect(labels.contains("Gateway computer access may still be enabled."))
                    #expect(labels.contains("Approval not verified.") == (setup.desktop?.approval == "unknown"))
                    #expect(labels.contains("This Mac needs approval.") == (setup.desktop?.approval == "missing"))
                }
                let onDemand = labels.contains { $0.contains("checks desktop availability") }
                #expect(onDemand == savedIdle)
                let ask = labels.contains { $0.contains("Ask an agent with vision") }
                #expect(ask == savedIdle)
                #expect(labels.contains("Refresh Computer Control") == (waiting != false))
                #expect(labels.contains("Turn off Gateway computer control"))
                #expect(labels.contains("Continue"))
            } else if setup.outcome == "cleared" || (setup.outcome == "off" && !setup.canTurnOff) {
                #expect(!labels.contains("The Gateway couldn’t complete this operation."))
                #expect(!labels.contains("Turn off Gateway computer control"))
                #expect(!labels.contains("Finish clearing approval"))
                #expect(labels.contains("Refresh Computer Control") == setup.needsRefresh)
                let confirmed = labels.contains("Gateway computer control is off. macOS permissions are unchanged.")
                #expect(confirmed == setup.offConfirmed)
            } else if recovery == "Refresh Computer Control" {
                #expect(labels.contains { $0.contains("Could not confirm computer access.") })
                #expect(!labels.contains("The Gateway couldn’t complete this operation."))
            } else {
                #expect(labels.contains("The Gateway couldn’t complete this operation."))
            }
            if setup.outcome == "cleared" {
                #expect(!labels.contains("Computer settings are unchanged."))
                #expect(!labels.contains("Gateway computer control is off. macOS permissions are unchanged."))
                #expect(labels.contains("Other desktop settings are unchanged."))
            }
            if setup.outcome == "off" || setup.outcome == "cleared" || setup.outcome == "unknown" {
                #expect(!labels.contains { $0.contains("Try again or review access") })
                #expect(!labels.contains { $0.contains("Couldn’t turn off Gateway computer control.") })
            }
            if recovery == "Test again" || recovery == "Repair and test" {
                #expect(labels.contains { $0.contains("Try again or review access") })
            }
            if recovery == "Finish clearing approval" {
                #expect(labels.contains("Off was saved, but the previous approval still needs to be cleared."))
                #expect(labels.contains("Refresh Computer Control"))
            }
            if setup.turnOffFailed {
                #expect(labels.contains { $0.contains("Couldn’t turn off Gateway computer control.") })
                #expect(labels.contains("Refresh Computer Control"))
            }
            if let recovery {
                #expect(labels.contains(recovery))
                #expect(!labels.contains("Gateway computer access was saved."))
                #expect(!labels.contains("The desktop test passed."))
            }
            #expect(!labels.contains { $0.contains("Private fixture detail") })
        }
        guard let name, let directory else { return }
        let bitmap = try #require(hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds))
        hosting.cacheDisplay(in: hosting.bounds, to: bitmap)
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        let output = URL(fileURLWithPath: directory, isDirectory: true)
        try png.write(to: output.appendingPathComponent("\(name)-window.png"))
        let record: [String: Any] = [
            "name": name, "source": "OnboardingDesktopSetupView", "synthetic": true,
            "requiresVisualInspection": true,
        ]
        try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
            .write(to: output.appendingPathComponent("\(name)-capture-status.json"))
    }

    private func checkThrownTurnOff(_ setup: OnboardingDesktopSetup, scenario: String) async throws -> [String] {
        var methods = ["wizard.start"]
        await setup.start("off")
        if scenario != "throw-start" {
            let review = try #require(setup.step)
            await setup.answer(review)
            let choice = try #require(setup.step)
            await setup.answer(choice, value: AnyCodable("off"))
            methods += ["wizard.next", "wizard.next", "wizard.cancel"]
        }
        methods.append("computer.status")
        #expect(setup.operationFailed)
        if scenario == "throw-confirmed" {
            #expect(setup.outcome == "off")
            #expect(setup.offConfirmed)
            #expect(!setup.needsRefresh)
            #expect(!setup.canTurnOff)
            try await self.checkDesktopView(
                setup, recovery: "Gateway computer control is off. macOS permissions are unchanged.")
            return methods
        }
        #expect(setup.desktop?.approval == "valid")
        if scenario == "throw-off" || scenario == "throw-cleared" {
            #expect(setup.outcome == (scenario == "throw-off" ? "off" : "cleared"))
            #expect(!setup.turnOffFailed)
            #expect(!setup.canTurnOff)
            #expect(setup.needsRefresh == (scenario == "throw-off"))
            #expect(!setup.offConfirmed)
            if scenario == "throw-off" {
                try await self.checkDesktopView(
                    setup,
                    name: "onboarding-desktop-off-pending",
                    recovery: "Off was saved. Access may still be active. Check Settings → Gateway → Computer Control.")
            } else {
                try await self.checkDesktopView(
                    setup, name: "onboarding-desktop-cleared", recovery: "Local desktop approval cleared.")
            }
            return methods
        }
        let uncertain = scenario == "throw-unknown"
        #expect(setup.outcome == (uncertain ? "unknown" : "saved"))
        #expect(setup.turnOffFailed == !uncertain)
        #expect(setup.needsRefresh)
        #expect(setup.canTurnOff)
        try await self.checkDesktopView(
            setup,
            name: scenario == "throw-unchanged" ? "onboarding-desktop-off-failed" : nil,
            recovery: uncertain ? "Refresh Computer Control" : "Turn off Gateway computer control")
        await setup.refresh()
        methods.append("computer.status")
        #expect(!setup.operationFailed)
        #expect(!setup.needsRefresh)
        return methods
    }

    private func freshActivation(utility: Bool, scenario: String) async throws {
        let suiteName = "OnboardingFreshActivationHandoffTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let targetField = utility ? ",\"modelTarget\":\"utility\"" : ""
        let methods = OnboardingMethodRecorder()
        let desktop = DesktopWizardFixture()
        let cancelled = OnboardingRequestGate()
        let capabilities = ["openclaw-setup-model-ref"] + (scenario == "legacy" ? [] : ["computer-desktop-setup-v1"])
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex > 0,
                      let id = GatewayWebSocketTestSupport.requestID(from: message),
                      let method = onboardingRequestMethod(from: message)
                else { return }
                await methods.record(method)
                if respondToOnboardingHealth(task: task, id: id, method: method) { return }
                switch method {
                case "openclaw.setup.detect":
                    task.emitReceiveSuccess(.data(Data("""
                    {"type":"res","id":"\(id)","ok":true,"payload":{
                      "candidates":[{"kind":"claude-cli","label":"Claude","detail":"installed",
                        "modelRef":"\(verifiedInferenceModelRef)","recommended":false,
                        "credentials":true\(targetField)}],
                      "manualProviders":[],"prepareOptions":[],
                      "workspace":"/tmp/openclaw-workspace","configuredModel":null,"setupComplete":false}}
                    """.utf8)))
                case "openclaw.setup.activate":
                    task.emitReceiveSuccess(.data(verifiedInferenceResponse(id: id, utility: utility)))
                case "computer.status", "wizard.start", "wizard.next", "wizard.cancel":
                    guard let payload = try await desktop.reply(method, message: message, scenario: scenario) else {
                        let error = try GatewayWebSocketTestSupport.errorResponseData(
                            id: id, code: "UNAVAILABLE", message: "Private fixture detail", details: [:])
                        task.emitReceiveSuccess(.data(error))
                        return
                    }
                    if method == "wizard.cancel" { await cancelled.release() }
                    task.emitReceiveSuccess(.data(GatewayWebSocketTestSupport.okResponseData(id: id, payload: payload)))
                default:
                    break
                }
            }, receiveHook: { task, receiveIndex in
                if receiveIndex == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: task.snapshotConnectRequestID() ?? "connect",
                    capabilities: capabilities,
                    scopes: scenario == "read-only" ? ["operator.read"] : ["operator.admin"]))
            })
        })
        let url = try #require(URL(string: "ws://localhost:18789"))
        let gateway = GatewayConnection(
            configProvider: { (url: url, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        let state = AppState(preview: true)
        state.connectionMode = scenario == "remote" ? .remote : .local
        state.onboardingSeen = scenario == "returning"
        var handoffs: [OnboardingDashboardHandoff] = []
        let view = OnboardingView(
            state: state,
            aiSetupGateway: gateway,
            systemAgentDefaults: defaults,
            aiSetupRouteIdentityProvider: { "local" },
            dashboardHandoffOpener: { handoffs.append($0) })

        view.prepareSystemAgentHandoff()
        await view.aiSetup.detectConnections()
        await view.aiSetup.activate(kind: "claude-cli")

        #expect(view.aiSetup.connected)
        var expectedMethods = ["openclaw.setup.detect", "openclaw.setup.activate"]
        if !["legacy", "remote", "returning", "read-only"].contains(scenario) {
            try await TestWait.observed("desktop choice follows verification") {
                view.finishState.desktopSetup?.step?.id == "review"
            }
            let setup = try #require(view.finishState.desktopSetup)
            let review = try #require(setup.step)
            await setup.answer(review)
            let step = try #require(setup.step)
            #expect(step.id == "consent")
            #expect(handoffs.isEmpty)
            #expect(!view.finish())
            #expect(setup.desktop?.hostName == "Fixture Mac")
            expectedMethods += ["computer.status", "wizard.start", "wizard.next"]
            #expect(await methods.snapshot().filter { $0 != "health" } == expectedMethods)
            if scenario == "close" {
                view.onboardingDidDisappear()
                await cancelled.wait()
                await setup.answer(step, value: AnyCodable("allow"))
                #expect(await methods.snapshot().filter { $0 != "health" } == expectedMethods + ["wizard.cancel"])
                #expect(view.finishState.desktopSetup == nil)
                #expect(handoffs.isEmpty)
                #expect(OnboardingSystemAgentResumeStore.pendingState(for: "local", defaults: defaults) == .completed)
                await gateway.shutdown()
                return
            }
            if scenario == "cancel" {
                await setup.cancel()
                #expect(setup.outcome == "unchanged")
                #expect(!setup.operationFailed)
                #expect(!setup.canTurnOff)
                expectedMethods += ["wizard.cancel", "computer.status"]
            } else if scenario == "grant-error" {
                await setup.answer(step, value: AnyCodable("allow"))
                #expect(setup.operationFailed)
                #expect(setup.outcome == "unchanged")
                #expect(!setup.canTurnOff)
                try await self.checkDesktopView(setup, recovery: "Retry")
                expectedMethods += ["wizard.next", "computer.status"]
            } else if scenario == "skip" {
                await setup.answer(step, value: AnyCodable("skip"))
                #expect(setup.finished)
                expectedMethods += ["wizard.next", "computer.status"]
            } else {
                if scenario == "off" {
                    try await self.checkDesktopView(setup, name: "onboarding-desktop-consent")
                }
                await setup.answer(step, value: AnyCodable("allow"))
                let savedStep = setup.step
                expectedMethods += ["wizard.next", "wizard.next"]
                if scenario == "inline-off" {
                    let saved = try #require(savedStep)
                    #expect(saved.id == "saved")
                    await setup.answer(saved, value: AnyCodable("off"))
                    let disabled = try #require(setup.step)
                    await setup.answer(disabled)
                    expectedMethods += ["wizard.next", "wizard.next", "computer.status"]
                } else {
                    if scenario.hasPrefix("cancel-") {
                        #expect(savedStep?.id == "saved")
                        await setup.cancel()
                        expectedMethods += ["wizard.cancel", "computer.status"]
                    } else if scenario == "inline-off-error" {
                        let saved = try #require(savedStep)
                        #expect(saved.id == "saved")
                        await setup.answer(saved, value: AnyCodable("off"))
                        #expect(setup.operationFailed)
                        try await self.checkDesktopView(setup, recovery: "Turn off Gateway computer control")
                        expectedMethods += ["wizard.next", "computer.status"]
                    } else if scenario == "continue-stale" {
                        let saved = try #require(savedStep)
                        #expect(saved.id == "saved")
                        await setup.answer(saved, value: AnyCodable("continue"))
                        expectedMethods += ["wizard.next", "computer.status"]
                    } else {
                        #expect(savedStep == nil)
                        expectedMethods.append("computer.status")
                    }
                    if scenario.hasPrefix("throw-") {
                        #expect(setup.outcome == "saved")
                        #expect(setup.canTurnOff)
                        expectedMethods += try await self.checkThrownTurnOff(setup, scenario: scenario)
                    }
                    if scenario == "refresh-off" {
                        #expect(setup.outcome == "saved")
                        #expect(setup.needsRefresh)
                        await setup.refresh()
                        expectedMethods.append("computer.status")
                        #expect(!setup.needsRefresh)
                    }
                    let resolved = ["newer-off", "refresh-off", "throw-off", "throw-cleared", "throw-confirmed"]
                    if !resolved.contains(scenario) {
                        #expect(setup.operationFailed == (scenario == "inline-off-error"))
                        #expect(setup.outcome == "saved")
                        #expect(setup.canTurnOff)
                        if scenario.hasPrefix("saved-") {
                            #expect(setup.desktop?.lastTest?.outcome == "passed")
                            #expect(setup.desktop?.availability == "unknown")
                            #expect(setup.needsRefresh)
                            if scenario != "saved-idle" {
                                let unverified = scenario == "saved-replacement-unverified"
                                let target = scenario == "saved-reload" ? "none" : "interactive"
                                #expect(setup.desktop?.target == target)
                                #expect(setup.desktop?.approval == (unverified ? "unknown" : "valid"))
                                let capture: String? = switch scenario {
                                case "saved-reload": "onboarding-desktop-saved-reload"
                                case "saved-replacement-unverified": "onboarding-desktop-saved-unverified"
                                default: nil
                                }
                                try await self.checkDesktopView(setup, name: capture, waiting: true)
                                await setup.refresh()
                                #expect(setup.needsRefresh)
                                #expect(setup.desktop?.approval == (unverified ? "missing" : "valid"))
                                try await self.checkDesktopView(setup, waiting: true)
                                await setup.refresh()
                                expectedMethods += ["computer.status", "computer.status"]
                                #expect(!setup.needsRefresh)
                                try await self.checkDesktopView(setup, waiting: false)
                            } else {
                                try await self.checkDesktopView(setup, name: "onboarding-desktop-saved-idle")
                            }
                            #expect(setup.desktop?.target == "interactive")
                        } else {
                            #expect(setup.desktop?.lastTest == nil)
                        }
                        if scenario == "off" {
                            try await self.checkDesktopView(setup, name: "onboarding-desktop-saved")
                        }
                        if scenario == "repair-error" {
                            await setup.start("repair")
                            let repair = try #require(setup.step)
                            await setup.answer(repair, value: AnyCodable("repair"))
                            #expect(setup.operationFailed)
                            #expect(setup.outcome == "saved")
                            #expect(setup.canTurnOff)
                            try await self.checkDesktopView(setup, recovery: "Repair and test")
                            expectedMethods += ["wizard.start", "wizard.next", "computer.status"]
                        }
                        if scenario == "model-failed" {
                            await setup.start("test")
                            let model = try #require(setup.step)
                            await setup.answer(model)
                            #expect(setup.operationFailed)
                            #expect(setup.canTurnOff)
                            try await self.checkDesktopView(setup, recovery: "Test again")
                            expectedMethods += ["wizard.start", "wizard.next", "computer.status"]
                        }
                        if scenario.hasPrefix("follow-up-") {
                            await setup.start("off")
                            let review = try #require(setup.step)
                            if scenario == "follow-up-cancel" {
                                await setup.cancel()
                                expectedMethods += ["wizard.start", "wizard.cancel", "computer.status"]
                            } else {
                                await setup.answer(review)
                                expectedMethods += ["wizard.start", "wizard.next", "computer.status"]
                                try await self.checkDesktopView(setup, recovery: "Turn off Gateway computer control")
                            }
                            #expect(setup.desktop == nil)
                            #expect(setup.canTurnOff)
                            #expect(setup.outcome == "saved")
                            #expect(setup.operationFailed == (scenario == "follow-up-error"))
                            #expect(setup.turnOffFailed == (scenario == "follow-up-error"))
                            if scenario == "follow-up-error" { #expect(setup.needsRefresh) }
                        }
                        await setup.start("off")
                        let reviewOff = try #require(setup.step)
                        await setup.answer(reviewOff)
                        let confirmation = try #require(setup.step)
                        await setup.answer(confirmation, value: AnyCodable("off"))
                        expectedMethods += ["wizard.start", "wizard.next", "wizard.next"]
                        if scenario == "off-interrupted" {
                            #expect(setup.operationFailed)
                            #expect(setup.outcome == "unknown")
                            #expect(setup.canTurnOff)
                            #expect(setup.needsRefresh)
                            try await self.checkDesktopView(
                                setup,
                                name: "onboarding-desktop-off-interrupted",
                                recovery: "Refresh Computer Control")
                            await setup.refresh()
                            expectedMethods.append("computer.status")
                            #expect(setup.desktop?.approval == "missing")
                            #expect(setup.outcome == "unknown")
                            #expect(setup.canTurnOff)
                            #expect(setup.needsRefresh)
                        } else if scenario == "off-cleared" {
                            #expect(setup.outcome == "cleared")
                            #expect(!setup.canTurnOff)
                            #expect(!setup.operationFailed)
                            try await self.checkDesktopView(setup, recovery: "Local desktop approval cleared.")
                        } else if scenario == "off-incomplete" {
                            try await self.checkDesktopView(
                                setup, name: "onboarding-desktop-off-incomplete", recovery: "Finish clearing approval")
                        } else {
                            let disabled = try #require(setup.step)
                            await setup.answer(disabled)
                            expectedMethods.append("wizard.next")
                        }
                        expectedMethods.append("computer.status")
                    }
                }
                let handled = ["off-interrupted", "off-cleared", "throw-off", "throw-cleared", "throw-confirmed"]
                if !handled.contains(scenario) {
                    #expect(setup.outcome == "off")
                    let uncertain = ["off-stale", "off-manual", "off-incomplete", "off-unavailable", "off-unknown"]
                    #expect(setup.offConfirmed == !uncertain.contains(scenario))
                    if scenario == "newer-off" { #expect(!setup.needsRefresh) }
                    #expect(setup.operationFailed == (scenario == "off-incomplete"))
                    #expect(setup.canTurnOff == (scenario == "off-incomplete"))
                }
                if ["off-stale", "off-unavailable", "off-interrupted"].contains(scenario) {
                    #expect(setup.needsRefresh)
                    await setup.refresh()
                    expectedMethods.append("computer.status")
                    #expect(setup.outcome == "saved")
                    #expect(setup.canTurnOff)
                    #expect(!setup.operationFailed)
                    #expect(!setup.needsRefresh)
                }
                if scenario == "off" {
                    try await self.checkDesktopView(setup, name: "onboarding-desktop-off")
                }
            }
            view.completeDesktopSetup(setup)
        }
        try await TestWait.observed("verified AI finishes onboarding") { view.finishState.didFinish }
        // A primary model opens its agent chat; a utility-only model cannot run the
        // agent, so OpenClaw help opens instead.
        let expected: OnboardingDashboardHandoff = utility ? .custodianOnboarding :
            (scenario == "returning" ? .chat : .welcome)
        #expect(handoffs == [expected])
        #expect(!view.finish())
        #expect(handoffs == [expected])
        // Completion retires the activation receipt; reopening chat never re-activates.
        #expect(OnboardingSystemAgentResumeStore.pendingState(for: "local", defaults: defaults) == .none)
        #expect(await methods.snapshot().filter { $0 != "health" } == expectedMethods)
        await gateway.shutdown()
    }

    @Test(arguments: [false, true], [false, true])
    func `first run configured model waits for selection and honors activation ownership`(
        receiptDuringActivation: Bool, utility: Bool) async throws
    {
        let suiteName = "OnboardingFirstRunEffectiveModelTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let selectedModel = "fixture/demo-model"
        let targetField = utility ? ",\"modelTarget\":\"utility\"" : ""
        let configuredField = utility
            ? #""utilityModel":"\#(selectedModel)","setupModel":"\#(selectedModel)","setupComplete":false"#
            : #""configuredModel":"\#(selectedModel)","setupComplete":true"#
        let methods = OnboardingMethodRecorder()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex > 0,
                      let id = GatewayWebSocketTestSupport.requestID(from: message),
                      let method = onboardingRequestMethod(from: message)
                else { return }
                await methods.record(method)
                if respondToOnboardingHealth(task: task, id: id, method: method) { return }
                switch method {
                case "agents.list":
                    task.emitReceiveSuccess(.data(configuredAgentsResponse(
                        id: id, modelRef: selectedModel, utility: utility)))
                case "openclaw.setup.detect":
                    task.emitReceiveSuccess(.data(Data("""
                    {"type":"res","id":"\(id)","ok":true,"payload":{
                      "candidates":[{"kind":"existing-model","label":"Current model",
                        "detail":"Configured route","modelRef":"\(selectedModel)",
                        "recommended":false,"credentials":true\(targetField)}],
                      "manualProviders":[],"prepareOptions":[],
                      "workspace":"/tmp/openclaw-workspace",
                      \(configuredField)}}
                    """.utf8)))
                case "openclaw.setup.activate":
                    if receiptDuringActivation {
                        let callbackDefaults = try #require(UserDefaults(suiteName: suiteName))
                        // A late ownerless marker cannot be completed by this click's owned activation.
                        OnboardingSystemAgentResumeStore.markPending(
                            routeIdentity: "local",
                            activationTimeoutMs: 0,
                            defaults: callbackDefaults,
                            now: Date(timeIntervalSinceNow: -10))
                    }
                    task.emitReceiveSuccess(.data(Data("""
                    {"type":"res","id":"\(id)","ok":true,"payload":{
                      "ok":true,"modelRef":"\(selectedModel)","latencyMs":42\(targetField)}}
                    """.utf8)))
                default:
                    break
                }
            }, receiveHook: { task, receiveIndex in
                if receiveIndex == 0 {
                    return .data(GatewayWebSocketTestSupport.connectChallengeData())
                }
                return .data(GatewayWebSocketTestSupport.connectOkData(
                    id: task.snapshotConnectRequestID() ?? "connect",
                    capabilities: ["openclaw-setup-model-ref"]))
            })
        })
        let url = try #require(URL(string: "ws://localhost:18789"))
        let gateway = GatewayConnection(
            configProvider: { (url: url, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        let appState = AppState(preview: true)
        appState.connectionMode = .local
        var handoffs: [OnboardingDashboardHandoff] = []
        let view = OnboardingView(
            state: appState,
            aiSetupGateway: gateway,
            systemAgentDefaults: defaults,
            aiSetupRouteIdentityProvider: { "local" },
            dashboardHandoffOpener: { handoffs.append($0) })

        let initialProbe = try #require(view.onboardingDidAppear())
        await initialProbe.value
        #expect(!view.aiSetup.connected)
        #expect(!view.finishState.didFinish)
        #expect(handoffs.isEmpty)
        #expect(await methods.snapshot().filter { $0 != "health" } == ["agents.list"])

        view.currentPage = try #require(view.pageOrder.firstIndex(of: view.aiPageIndex))
        view.prepareSystemAgentHandoff()
        let choiceProbe = try #require(view.probeConfiguredGatewayForDashboard(
            intent: .startSetup, knownVisible: true, knownAISetupPage: true))
        await choiceProbe.value
        for _ in 0..<200 {
            if view.aiSetup.phase == .ready { break }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        try #require(view.aiSetup.phase == .ready)
        #expect(!view.aiSetup.connected)
        #expect(!view.finishState.didFinish)
        #expect(handoffs.isEmpty)
        #expect(OnboardingSystemAgentResumeStore.pendingState(for: "local", defaults: defaults) == .none)
        #expect(await methods.snapshot().filter { $0 != "health" } == [
            "agents.list", "agents.list", "openclaw.setup.detect",
        ])

        view.aiSetup.userSelect(kind: "existing-model")
        for _ in 0..<200 {
            if view.aiSetup.connected ||
                (view.aiSetup.phase == .ready && view.aiSetup.selectedKind == "existing-model")
            {
                break
            }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        if receiptDuringActivation {
            #expect(!view.aiSetup.connected)
            #expect(!view.finishState.didFinish)
            #expect(handoffs.isEmpty)
            #expect(OnboardingSystemAgentResumeStore.pendingState(
                for: "local", defaults: defaults) == .activationExpired)
            #expect(OnboardingSystemAgentResumeStore.activationOwner(for: "local", defaults: defaults) == nil)
        } else {
            #expect(view.aiSetup.connected)
            // The live test completes onboarding; no final page asks to confirm it.
            try await TestWait.observed("verified AI finishes onboarding") { view.finishState.didFinish }
            #expect(handoffs == [utility ? .custodianOnboarding : .dashboard])
            #expect(!view.finish())
            #expect(handoffs.count == 1)
            #expect(OnboardingSystemAgentResumeStore.pendingState(for: "local", defaults: defaults) == .none)
        }
        #expect(await methods.snapshot().filter { $0 != "health" } == [
            "agents.list", "agents.list", "openclaw.setup.detect", "openclaw.setup.activate",
        ])
        await gateway.shutdown()
    }

    @Test func `relaunch with pending inference resumes OpenClaw`() async throws {
        let suiteName = "OnboardingPendingInferenceResumeTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let methods = OnboardingMethodRecorder()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex > 0,
                      let id = GatewayWebSocketTestSupport.requestID(from: message)
                else { return }
                let method = onboardingRequestMethod(from: message)
                if let method {
                    await methods.record(method)
                }
                if respondToOnboardingHealth(task: task, id: id, method: method) { return }
                switch method {
                case "openclaw.setup.verify":
                    task.emitReceiveSuccess(.data(verifiedInferenceResponse(id: id)))
                default:
                    break
                }
            })
        })
        let url = try #require(URL(string: "ws://example.invalid"))
        let gateway = GatewayConnection(
            configProvider: { (url: url, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        let appState = AppState(preview: true)
        appState.connectionMode = .remote
        appState.remoteTransport = .direct
        appState.remoteUrl = "ws://example.invalid"
        var handoffs: [OnboardingDashboardHandoff] = []
        let view = OnboardingView(
            state: appState,
            aiSetupGateway: gateway,
            systemAgentDefaults: defaults,
            aiSetupRouteIdentityProvider: { "remote:direct:example.invalid" },
            dashboardHandoffOpener: { handoffs.append($0) })

        let task = view.resumePendingSystemAgent(modelRef: "openai/gpt-5.5")
        await task.value

        #expect(view.aiSetup.connected)
        #expect(view.aiSetup.selectedKind == "existing-model")
        try await TestWait.observed("resumed inference finishes onboarding") { view.finishState.didFinish }
        #expect(handoffs == [.dashboard])
        #expect(!view.finish())

        let repeatedResume = view.resumePendingSystemAgent(modelRef: "openai/gpt-5.5")
        await repeatedResume.value

        #expect(view.aiSetup.connected)
        #expect(view.aiSetup.selectedKind == "existing-model")
        #expect(handoffs == [.dashboard])
        #expect(await methods.snapshot() == [
            "health",
            "openclaw.setup.verify",
        ])
    }

    @Test func `pending verification retry schedules deadline and stays read only`() async throws {
        let suiteName = "OnboardingPendingVerificationRetryTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let methods = OnboardingMethodRecorder()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex > 0,
                      let id = GatewayWebSocketTestSupport.requestID(from: message),
                      let method = onboardingRequestMethod(from: message)
                else { return }
                await methods.record(method)
                if respondToOnboardingHealth(task: task, id: id, method: method) { return }
                switch method {
                case "openclaw.setup.verify":
                    let priorVerifications = await methods.snapshot().filter {
                        $0 == "openclaw.setup.verify"
                    }.count
                    let response = priorVerifications == 1
                        ? transientVerificationErrorResponse(id: id)
                        : verifiedInferenceResponse(id: id)
                    task.emitReceiveSuccess(.data(response))
                default:
                    break
                }
            })
        })
        let url = try #require(URL(string: "ws://example.invalid"))
        let gateway = GatewayConnection(
            configProvider: { (url: url, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        let appState = AppState(preview: true)
        appState.connectionMode = .local
        OnboardingSystemAgentResumeStore.markPending(
            routeIdentity: "local",
            defaults: defaults)
        let view = OnboardingView(
            state: appState,
            aiSetupGateway: gateway,
            systemAgentDefaults: defaults,
            aiSetupRouteIdentityProvider: { "local" })

        await view.resumePendingSystemAgent(modelRef: "openai/gpt-5.5").value

        var scheduledDeadlines: [(deadline: Date, routeIdentity: String)] = []
        view.aiSetup.onPendingActivationDeadline = { deadline, routeIdentity in
            scheduledDeadlines.append((deadline, routeIdentity))
        }
        view.aiSetup.retryFromScratch()
        // Verification publishes its receipt before the retry continuation schedules recovery.
        for _ in 0..<200 {
            if !scheduledDeadlines.isEmpty {
                break
            }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }

        #expect(!view.aiSetup.connected)
        #expect(view.aiSetup.waitingForPendingActivationDeadline)
        #expect(scheduledDeadlines.count == 1)
        #expect(scheduledDeadlines.first?.routeIdentity == "local")
        if case let .verified(deadline) = OnboardingSystemAgentResumeStore.pendingState(
            for: "local",
            defaults: defaults)
        {
            #expect(scheduledDeadlines.first?.deadline == deadline)
        } else {
            Issue.record("expected verified activation lease")
        }
        view.aiSetup.retryFromScratch()
        #expect(scheduledDeadlines.count == 1)
        #expect(await methods.snapshot() == [
            "health",
            "openclaw.setup.verify",
            "health",
            "openclaw.setup.verify",
        ])
    }

    @Test func `superseded resume cannot finish a replacement route handoff`() async throws {
        let suiteName = "OnboardingSupersededResumeTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let gate = OnboardingRequestGate()
        let methods = OnboardingMethodRecorder()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex > 0,
                      let id = GatewayWebSocketTestSupport.requestID(from: message),
                      let method = onboardingRequestMethod(from: message)
                else { return }
                await methods.record(method)
                if respondToOnboardingHealth(task: task, id: id, method: method) { return }
                guard method == "openclaw.setup.verify" else { return }
                await gate.wait()
                task.emitReceiveSuccess(.data(verifiedInferenceResponse(id: id)))
            })
        })
        let url = try #require(URL(string: "ws://example.invalid"))
        let gateway = GatewayConnection(
            configProvider: { (url: url, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        let appState = AppState(preview: true)
        appState.connectionMode = .remote
        appState.remoteTransport = .direct
        appState.remoteUrl = "ws://example.invalid"
        var dashboardOpenCount = 0
        let view = OnboardingView(
            state: appState,
            aiSetupGateway: gateway,
            systemAgentDefaults: defaults,
            aiSetupRouteIdentityProvider: { "remote:direct:example.invalid" },
            dashboardHandoffOpener: { _ in dashboardOpenCount += 1 })

        let staleResume = view.resumePendingSystemAgent(modelRef: "openai/gpt-5.5")
        for _ in 0..<200 {
            if await methods.snapshot() == ["health", "openclaw.setup.verify"] {
                break
            }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        view.resetGatewayBoundAIState()
        // Simulate a newer route reaching connected state without handing off.
        // The stale wrapper must not infer success from this state.
        view.aiSetup.onConnected = nil
        view.aiSetup.resumeConfiguredInference(modelRef: "openai/gpt-5.5")
        view.aiSetup.acceptVerifiedPendingInference(modelRef: "openai/gpt-5.5")
        await gate.release()
        await staleResume.value

        #expect(view.aiSetup.connected)
        #expect(!view.finishState.didFinish)
        #expect(dashboardOpenCount == 0)
        #expect(await methods.snapshot() == ["health", "openclaw.setup.verify"])
    }

    @Test(arguments: ["primary", "utility-only", "utility-with-primary", "utility-unknown-with-primary"])
    func `cold launch verifies the exact activation role`(configuration: String) async throws {
        let utility = configuration != "primary"
        let pendingUtility = configuration == "utility-unknown-with-primary"
        let suiteName = "OnboardingColdPendingHandoffTests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let methods = OnboardingMethodRecorder()
        let session = GatewayTestWebSocketSession(taskFactory: {
            GatewayTestWebSocketTask(sendHook: { task, message, sendIndex in
                guard sendIndex > 0,
                      let id = GatewayWebSocketTestSupport.requestID(from: message),
                      let method = onboardingRequestMethod(from: message)
                else { return }
                await methods.record(method)
                if respondToOnboardingHealth(task: task, id: id, method: method) { return }
                switch method {
                case "agents.list":
                    task.emitReceiveSuccess(.data(configuredAgentsResponse(
                        id: id,
                        modelRef: verifiedInferenceModelRef,
                        utility: utility,
                        primaryModel: configuration.hasSuffix("with-primary") ? "fixture/primary" : nil)))
                case "openclaw.setup.verify":
                    let requestData: Data? = switch message {
                    case let .data(data): data
                    case let .string(text): text.data(using: .utf8)
                    @unknown default: nil
                    }
                    let request = try JSONSerialization.jsonObject(with: #require(requestData)) as? [String: Any]
                    let params = request?["params"] as? [String: Any]
                    #expect(params?["modelTarget"] as? String == (utility ? "utility" : nil))
                    task.emitReceiveSuccess(.data(verifiedInferenceResponse(id: id, utility: utility)))
                default:
                    break
                }
            })
        })
        let url = try #require(URL(string: "ws://localhost:18789"))
        let gateway = GatewayConnection(
            configProvider: { (url: url, token: nil, password: nil) },
            sessionBox: WebSocketSessionBox(session: session))
        let appState = AppState(preview: true)
        appState.connectionMode = .local
        let routeIdentity = OnboardingSystemAgentResumeStore.selectedRouteIdentity(state: appState)
        let route = try #require(await gateway.captureRoute())
        appState.onboardingSeen = false
        let activationOwner = try OnboardingSystemAgentResumeStore.ActivationOwner(
            id: "completed-before-relaunch",
            routeFingerprint: #require(route.activationOwnershipFingerprint))
        OnboardingSystemAgentResumeStore.markPending(
            routeIdentity: routeIdentity,
            activationOwner: activationOwner,
            modelTarget: utility ? .utility : nil,
            utilityModel: utility && !pendingUtility ? verifiedInferenceModelRef : nil,
            defaults: defaults)
        if !pendingUtility {
            OnboardingSystemAgentResumeStore.markCompleted(
                ifOwnedBy: routeIdentity,
                activationOwner: activationOwner,
                defaults: defaults)
        }
        var handoffs: [OnboardingDashboardHandoff] = []
        let view = OnboardingView(
            state: appState,
            aiSetupGateway: gateway,
            systemAgentDefaults: defaults,
            aiSetupRouteIdentityProvider: { routeIdentity },
            dashboardHandoffOpener: { handoffs.append($0) })
        let aiSetup = view.aiSetup

        let initialProbe = try #require(view.onboardingDidAppear())
        await initialProbe.value
        for _ in 0..<200 {
            if aiSetup.connected || (pendingUtility && aiSetup.waitingForPendingActivationDeadline) {
                break
            }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }

        if pendingUtility {
            #expect(!aiSetup.connected)
            #expect(aiSetup.detectError == nil)
            #expect(aiSetup.waitingForPendingActivationDeadline)
            #expect(!view.finishState.didFinish)
            #expect(handoffs.isEmpty)
            switch OnboardingSystemAgentResumeStore.pendingState(
                for: routeIdentity, defaults: defaults)
            {
            case .verified:
                break
            default:
                Issue.record("Expected utility verification to preserve the pending activation lease")
            }
            let receipt = OnboardingSystemAgentResumeStore.activationModel(
                for: routeIdentity, activationOwner: activationOwner, defaults: defaults)
            #expect(receipt?.modelTarget == .utility)
            #expect(receipt?.utilityModel == nil)
        } else {
            // A relaunch-completed activation finishes on its own and keeps its role destination.
            let expected: OnboardingDashboardHandoff = utility ? .custodianOnboarding : .chat
            #expect(aiSetup.phase == .connected(expected))
            try await TestWait.observed("cold-launch verification finishes onboarding") { view.finishState.didFinish }
            #expect(handoffs == [utility ? .custodianOnboarding : .welcome])
            #expect(OnboardingSystemAgentResumeStore.pendingState(
                for: routeIdentity,
                defaults: defaults) == .none)
        }
        #expect(await methods.snapshot() == [
            "agents.list",
            "health",
            "openclaw.setup.verify",
        ])
        view.configuredGatewayProbe.cancelPendingActivationRecheck()
        aiSetup.resetForGatewayChange(clearPendingHandoff: false)
        await gateway.shutdown()
    }
}
