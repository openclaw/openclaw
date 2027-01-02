import AppKit
import OpenClawChatUI
import OpenClawProtocol
import SwiftUI
import Testing
@testable import OpenClaw

@Suite(.testWaitLimit)
@MainActor
struct QuickChatPresentationTests {
    func checkConnectionStatusSurvivesModelCatalogFailure() async throws {
        for (gate, message) in [
            (QuickChatConnectionGate.unconfigured, "Not configured"),
            (.paused, "OpenClaw is paused"),
            (.disconnected, "Gateway disconnected"),
            (.available, "Couldn't load model settings."),
        ] {
            let model = QuickChatModel(
                sessionKeyProvider: { "agent:main:main" },
                agentsProvider: { throw URLError(.notConnectedToInternet) },
                agentIdentityProvider: { _ in .placeholder },
                permissionStatusProvider: { _ in [:] },
                connectionGateProvider: { gate },
                modelControlsProvider: { _ in throw URLError(.notConnectedToInternet) },
                modelCatalogEventsProvider: { AsyncStream { $0.finish() } })
            let controller = QuickChatController(
                enableUI: true, model: model, monitoringEnabled: false,
                hotkeyRegistrar: { _ in }, hotkeyRemover: {})
            defer { controller.stop() }
            controller.present()
            try await TestWait.state("failed model controls") { model.modelControlStatusMessage != nil }
            let panel = try #require(AppKitTestSupport.application.windows.first {
                ($0.contentView as? NSHostingView<QuickChatView>)?.rootView.model === model
            })
            var renderedMessages = Set<String>()
            var stableSince = ContinuousClock.now
            try await TestWait.state("settled Quick Chat status") {
                let elements = try await AppKitTestSupport.accessibilityElements(in: panel)
                let labels = Set(elements.compactMap {
                    let value: Any? = $0.accessibilityValue?()
                    return (value as? String) ?? AppKitTestSupport.accessibilityName(of: $0)
                })
                let nextMessages = labels.intersection([
                    "Not configured", "OpenClaw is paused", "Gateway disconnected", "Couldn't load model settings.",
                ])
                if nextMessages != renderedMessages {
                    renderedMessages = nextMessages
                    stableSince = .now
                }
                // An outgoing status can remain accessible during SwiftUI's transition.
                return !renderedMessages.isEmpty && stableSince.duration(to: .now) >= .milliseconds(350)
            }
            #expect(renderedMessages == [message])
        }
    }

    func checkConversationDisclosurePreservesOneComposerAndItsDraft() async throws {
        let application = AppKitTestSupport.application
        let suiteName = "ai.openclaw.quickchat-proof.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let transport = QuickChatPresentationTransport()
        let options = ["off", "low", "medium", "high"].map {
            OpenClawChatThinkingLevelOption(id: $0, label: $0.capitalized)
        }
        let choice = OpenClawChatModelChoice(
            modelID: "gpt-5.5", name: "GPT-5.5", provider: "openai",
            available: true, manualSelectionAllowed: true, contextWindow: 128_000,
            reasoning: true, thinkingLevels: options)
        let model = QuickChatModel(
            sessionKeyProvider: { "agent:main:main" },
            agentsProvider: {
                AgentsListResult(
                    defaultid: "main", mainkey: "main", scope: AnyCodable("per-agent"),
                    agents: [AgentSummary(id: "main", name: "Claw")])
            },
            agentIdentityProvider: { _ in .init(id: "main", name: "Claw", emoji: "🦞") },
            sendProvider: { _, _, _, _, key, _ in
                await transport.accept(key: key)
                return "ok"
            },
            permissionStatusProvider: { capabilities in
                Dictionary(uniqueKeysWithValues: capabilities.map { ($0, true) })
            },
            permissionGrantProvider: { capabilities in
                Dictionary(uniqueKeysWithValues: capabilities.map { ($0, true) })
            },
            connectionGateProvider: { .available },
            frontmostAppNameProvider: { "Notes" },
            modelControlsProvider: { _ in
                QuickChatModelControlSnapshot(
                    models: [choice], currentModelSelectionID: "openai/gpt-5.5",
                    currentThinkingLevel: "high", thinkingOptions: options, defaultProvider: "openai")
            },
            modelCatalogEventsProvider: { AsyncStream { $0.finish() } },
            settingsPatchProvider: { _, _ in nil })
        let controller = QuickChatController(
            enableUI: true, model: model, monitoringEnabled: false,
            hotkeyRegistrar: { _ in }, hotkeyRemover: {}, chatOpener: { _, _ in },
            recentSessionsProvider: {
                [.init(
                    id: "agent:main:notes", key: "agent:main:notes", kind: .direct,
                    displayName: "Release notes", updatedAt: Date(), sessionId: nil,
                    thinkingLevel: nil, verboseLevel: nil,
                    tokens: .init(total: 0, contextTokens: 0))]
            },
            replyViewModelFactory: {
                OpenClawChatViewModel(
                    sessionKey: $0.sessionKey, transport: transport, activeAgentId: $0.agentID,
                    modelPickerStore: ChatModelPickerStore(defaults: defaults))
            })
        defer { controller.stop() }
        controller.present()
        try await TestWait.state("ready model controls") { model.canUseModelControls && !model.isLoadingModelControls }
        let panel = try #require(application.windows.first {
            ($0.contentView as? NSHostingView<QuickChatView>)?.rootView.model === model
        })
        panel.appearance = NSAppearance(named:
            ProcessInfo.processInfo.environment["OPENCLAW_TEST_QUICKCHAT_APPEARANCE"] == "dark" ? .darkAqua : .aqua)
        let content = try #require(panel.contentView)
        try await self.captureQuickChat(content, name: "collapsed")
        #expect(self.composerCount(in: content) == 1)

        model.text = "Clean up the confirmed test sessions."
        let accepted = await model.send()
        #expect(accepted)
        controller.handleSendAcceptedForTesting(openChat: false)
        let reply = try #require(controller.replyBinding.viewModel)
        try await TestWait.observed("reply history and context") {
            reply.messages.count == 2 && !reply.isLoading &&
                reply.contextUsage != nil && reply.progressCard?.steps?.count == 2
        }
        #expect(reply.contextUsage?.percentUsed == 46)
        #expect(reply.progressCard?.steps?.count == 2)
        #expect(reply.modelCatalogMessage == nil)
        let contextControl = try await AppKitTestSupport.waitForAccessibilityElement(
            in: panel, description: "the context usage control")
        { elements in
            elements.first { AppKitTestSupport.accessibilityName(of: $0) == "Context usage" }
        }
        let contextValue: Any? = contextControl.accessibilityValue?()
        #expect(contextValue as? String == "46 percent of the context window used")
        try await self.waitForDisclosure(in: panel, expanded: true)
        let scroll = try #require(self.overflowingTranscript(in: content))
        let document = try #require(scroll.documentView)
        let visible = scroll.documentVisibleRect
        let below = document.isFlipped ? document.bounds.maxY - visible.maxY : visible.minY - document.bounds.minY
        #expect(below <= 1, "Quick Chat must open at the end of the latest reply")
        model.text = "Can you show me what changed?"
        try await self.captureQuickChat(content, name: "expanded")
        #expect(self.composerCount(in: content) == 1, "Expanded Quick Chat must keep a single composer")
        #expect(reply.sessionKey == "agent:main:main")
        await transport.beginThinking()
        try await TestWait.observed("streaming reply") { reply.streamingAssistantText != nil }
        let streamingText = try #require(reply.streamingAssistantText)
        _ = try await AppKitTestSupport.waitForAccessibilityElement(
            in: panel, description: "the live reply before collapsing")
        { elements in
            elements
                .first { element in
                    let value: Any? = element.accessibilityValue?()
                    return (value as? String)?.contains("I am checking the remaining conversations.") == true
                }
        }
        let releaseHistory = AsyncTestGate()
        defer { releaseHistory.open() }
        await transport.holdHistory(until: releaseHistory)
        controller.toggleReply()
        try await self.waitForDisclosure(in: panel, expanded: false)
        #expect(controller.replyBinding.viewModel === reply)
        #expect(model.text == "Can you show me what changed?")
        try await self.captureQuickChat(content, name: "collapsed-with-draft")
        #expect(self.composerCount(in: content) == 1)
        controller.toggleReply()
        try await self.waitForDisclosure(in: panel, expanded: true)
        #expect(controller.replyBinding.viewModel === reply)
        #expect(model.text == "Can you show me what changed?")
        #expect(
            reply.streamingAssistantText == streamingText,
            "Reopening must retain the live reply while history is unavailable")
        #expect(!reply.isLoading, "Reopening must not restart history bootstrap")
        releaseHistory.open()

        try await self.captureQuickChat(content, name: "thinking")
        #expect(model.text == "Can you show me what changed?")

        let sendEvents = AsyncStream.makeStream(of: QuickChatPresentationSendEvent.self)
        let acknowledgeSend = AsyncTestGate()
        defer { acknowledgeSend.open() }
        await transport.holdNextSend(entered: sendEvents.continuation, acknowledgement: acknowledgeSend)
        let pendingSend = Task {
            defer { sendEvents.continuation.finish() }
            let accepted = await model.send()
            sendEvents.continuation.yield(.completed(accepted))
            return accepted
        }
        let followupAccepted: Bool
        do {
            var iterator = sendEvents.stream.makeAsyncIterator()
            let event = await iterator.next()
            if event != .entered {
                FileHandle.standardError.write(Data("""
                [quickchat-proof] follow-up rejected before provider: visible=\(controller.isVisible) activePresentation=\(model.activePresentationID != nil) canSend=\(model.canSend) routeEmpty=\(model.sessionKey.isEmpty) draftEmpty=\(model.text.isEmpty) sendState=\(model.sendState)

                """.utf8))
            }
            try #require(event == .entered, "The follow-up send must enter its provider before disclosure changes")
            controller.toggleReply()
            try await self.waitForDisclosure(in: panel, expanded: false)
            acknowledgeSend.open()
            followupAccepted = await pendingSend.value
        } catch {
            acknowledgeSend.open()
            _ = await pendingSend.value
            throw error
        }
        #expect(followupAccepted)
        controller.handleSendAcceptedForTesting(openChat: false)
        try await self.waitForDisclosure(in: panel, expanded: false)
        model.text = "Keep this next draft."

        let history = try await AppKitTestSupport.waitForAccessibilityElement(
            in: panel, description: "the recent conversations button")
        { elements in
            elements.first { $0.accessibilityLabel?() == "Continue a recent conversation" }
        }
        try await AppKitTestSupport.openMenu(history, in: panel) { menu in
            let index = try #require(menu.items.firstIndex { $0.title.hasPrefix("Release notes") })
            menu.performActionForItem(at: index)
        }
        try await TestWait.observed("selected notes session") { model.sessionKey == "agent:main:notes" }
        #expect(controller.replyBinding.route == nil)
        #expect(controller.replyBinding.viewModel == nil, "Hidden replies cannot retain another conversation's context")
        #expect(model.text.isEmpty)
    }

    private func waitForDisclosure(
        in panel: NSWindow,
        expanded: Bool,
        sourceLocation: SourceLocation = #_sourceLocation) async throws
    {
        _ = try await AppKitTestSupport.waitForAccessibilityElement(
            in: panel, description: expanded ? "the expanded conversation" : "the collapsed composer")
        { elements in
            elements.first {
                $0.accessibilityLabel?() == (expanded ? "Collapse conversation" : "Expand conversation")
            }
        }
        // SwiftUI retains outgoing views until their transition finishes.
        var frame = panel.frame
        var stableSince = ContinuousClock.now
        try await TestWait.state("settled conversation disclosure", sourceLocation: sourceLocation) {
            if panel.frame != frame {
                frame = panel.frame
                stableSince = .now
            }
            let hasExpectedSize = expanded ? frame.height > 400 : frame.height < 200
            return hasExpectedSize && stableSince.duration(to: .now) >= .milliseconds(350)
        }
    }

    private func overflowingTranscript(in view: NSView) -> NSScrollView? {
        if let scroll = view as? NSScrollView, let document = scroll.documentView,
           document.bounds.height > scroll.contentSize.height
        {
            return scroll
        }
        return view.subviews.lazy.compactMap { self.overflowingTranscript(in: $0) }.first
    }

    private func composerCount(in view: NSView) -> Int {
        (view is NSTextView ? 1 : 0) + view.subviews.reduce(0) { $0 + self.composerCount(in: $1) }
    }

    private func captureQuickChat(_ view: NSView, name: String) async throws {
        guard let directory = ProcessInfo.processInfo.environment["OPENCLAW_TEST_QUICKCHAT_CAPTURE_DIR"] else {
            return
        }
        if ProcessInfo.processInfo.environment["OPENCLAW_TEST_QUICKCHAT_EXTERNAL_CAPTURE"] == "1" {
            let output = URL(fileURLWithPath: directory, isDirectory: true)
            try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
            try await AppKitTestSupport.recordCompositedWindow(
                #require(view.window), name: "quickchat-\(name)", directory: output)
            return
        }
        // Capture after the panel's presentation and content-size animation settle.
        try await Task.sleep(for: .milliseconds(350))
        view.layoutSubtreeIfNeeded()
        let image = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: image)
        let output = URL(fileURLWithPath: directory, isDirectory: true)
        try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
        try #require(image.representation(using: .png, properties: [:]))
            .write(to: output.appendingPathComponent("\(name).png"))
    }

    func checkShortcutPresentsAnEditorWithoutRequiringForegroundOwnership() async throws {
        // Force Smart Dashes on so the editor assertions below cannot pass
        // vacuously on a machine that has them switched off system-wide; a
        // new NSTextView takes its initial value from this key.
        let dashSubstitutionKey = "NSAutomaticDashSubstitutionEnabled"
        let previousDashSubstitution = UserDefaults.standard.object(forKey: dashSubstitutionKey)
        UserDefaults.standard.set(true, forKey: dashSubstitutionKey)
        defer {
            if let previousDashSubstitution {
                UserDefaults.standard.set(previousDashSubstitution, forKey: dashSubstitutionKey)
            } else {
                UserDefaults.standard.removeObject(forKey: dashSubstitutionKey)
            }
        }
        let application = AppKitTestSupport.application
        #expect(AppKitTestSupport.hasAccessoryActivationPolicy)
        var shortcut: (() -> Void)?
        let model = QuickChatModel(
            sessionKeyProvider: { "agent:main:main" },
            agentsProvider: {
                AgentsListResult(
                    defaultid: "main", mainkey: "main", scope: AnyCodable("per-agent"),
                    agents: [AgentSummary(id: "main", name: "Fixture")])
            },
            agentIdentityProvider: { _ in .placeholder },
            permissionStatusProvider: { _ in [:] },
            connectionGateProvider: { .available },
            modelControlsProvider: { _ in .testFixture })
        let controller = QuickChatController(
            enableUI: true,
            model: model,
            monitoringEnabled: false,
            hotkeyRegistrar: { shortcut = $0 },
            hotkeyRemover: { shortcut = nil },
            allowsHotkeyRegistrationInTests: true)
        defer { controller.stop() }
        controller.start()
        controller.setEnabled(true)
        application.deactivate()
        // A hosted runner can keep this process active when no other app takes activation.
        // The shortcut must present either way, so only report which state it was proven in.
        let yieldedActivation = try await self.poll { !application.isActive }
        print("Quick Chat shortcut precondition: appActive=\(application.isActive), yielded=\(yieldedActivation)")
        let registeredShortcut = try #require(shortcut)
        registeredShortcut()

        try await TestWait
            .observed("visible Quick Chat controls") { controller.isVisible && !model.isLoadingModelControls }
        let panel = try #require(application.windows.first {
            ($0.contentView as? NSHostingView<QuickChatView>)?.rootView.model === model
        })
        #expect(panel.isVisible)
        #expect(!panel.hidesOnDeactivate)
        try await TestWait.state("Quick Chat editor focus") { panel.firstResponder is NSTextView }
        let editor = try #require(panel.firstResponder as? NSTextView)
        // Typed commands must stay literal: no smart dashes (`--` to an em
        // dash, `...` to an ellipsis) or curly quotes in the composer.
        #expect(editor.isAutomaticDashSubstitutionEnabled == false)
        #expect(editor.isAutomaticQuoteSubstitutionEnabled == false)
        print(
            "Quick Chat presented: visible=\(panel.isVisible), active=\(application.isActive), key=\(panel.isKeyWindow), editorReady=\(panel.firstResponder is NSTextView)")

        let content = try #require(panel.contentView)
        content.layoutSubtreeIfNeeded()
        let image = try #require(content.bitmapImageRepForCachingDisplay(in: content.bounds))
        content.cacheDisplay(in: content.bounds, to: image)
        let output = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
            .appendingPathComponent("quick-chat-proof", isDirectory: true)
        try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
        try #require(image.representation(using: .png, properties: [:]))
            .write(to: output.appendingPathComponent("presented.png"))

        controller.dismiss()
        let reopenedShortcut = try #require(shortcut)
        reopenedShortcut()
        try await TestWait.observed("reopened Quick Chat") { controller.isVisible }
        #expect(panel.isVisible)
        print("Quick Chat reopened: visible=\(panel.isVisible)")
        controller.setEnabled(false)
        #expect(!controller.isVisible)
        #expect(shortcut == nil)
        print("Quick Chat disabled: visible=\(controller.isVisible), shortcutRegistered=\(shortcut != nil)")
    }

    private func poll(_ condition: () -> Bool) async throws -> Bool {
        let deadline = ContinuousClock.now + .seconds(5)
        while !condition(), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        return condition()
    }
}

private enum QuickChatPresentationSendEvent: Equatable, Sendable {
    case entered
    case completed(Bool)
}

private actor QuickChatPresentationTransport: OpenClawChatTransport {
    nonisolated let stream: AsyncStream<OpenClawChatTransportEvent>
    private let continuation: AsyncStream<OpenClawChatTransportEvent>.Continuation
    private var acceptedKey = ""
    private var heldSend: (
        entered: AsyncStream<QuickChatPresentationSendEvent>.Continuation,
        acknowledgement: AsyncTestGate)?
    private var historyRelease: AsyncTestGate?

    init() {
        (self.stream, self.continuation) = AsyncStream.makeStream()
    }

    func accept(key: String) async {
        self.acceptedKey = key
        if let heldSend = self.heldSend {
            self.heldSend = nil
            heldSend.entered.yield(.entered)
            await heldSend.acknowledgement.wait()
        }
    }

    func holdNextSend(
        entered: AsyncStream<QuickChatPresentationSendEvent>.Continuation,
        acknowledgement: AsyncTestGate)
    {
        self.heldSend = (entered, acknowledgement)
    }

    func holdHistory(until release: AsyncTestGate) {
        self.historyRelease = release
    }

    nonisolated func events() -> AsyncStream<OpenClawChatTransportEvent> {
        self.stream
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func gatewayAdvertisesMethod(_ method: String) async -> Bool? {
        method == "progressCard.get"
    }

    func listModels(agentID _: String?) async throws -> [OpenClawChatModelChoice] {
        [.init(
            modelID: "gpt-5.5", name: "GPT-5.5", provider: "openai",
            available: true, manualSelectionAllowed: true, contextWindow: 128_000,
            reasoning: true,
            thinkingLevels: ["off", "low", "medium", "high"].map { .init(id: $0, label: $0.capitalized) })]
    }

    func loadModelCatalog(
        sessionKey _: String, agentID: String?) async throws -> OpenClawChatModelCatalogSnapshot
    {
        try await .init(choices: self.listModels(agentID: agentID), availabilityIsSessionScoped: true)
    }

    func loadAgents(onUpdate: @escaping OpenClawChatAgentCatalogUpdate) async throws {
        await onUpdate(.init(defaultId: "main", agents: [.init(id: "main", name: "Claw", emoji: "🦞")]))
    }

    func listSessions(
        limit _: Int?, search _: String?, archived _: Bool) async throws -> OpenClawChatSessionsListResponse
    {
        try JSONDecoder().decode(OpenClawChatSessionsListResponse.self, from: Data("""
        {"defaults":{"modelProvider":"openai","model":"gpt-5.5","contextTokens":128000,"modelSelectionTarget":"session"},
         "sessions":[{"key":"agent:main:main","agentId":"main","displayName":"Today",
          "modelProvider":"openai","model":"gpt-5.5","contextTokens":128000,"totalTokens":58400,
          "thinkingLevel":"high"}]}
        """.utf8))
    }

    func listSessions(
        limit: Int?, search: String?, archived: Bool,
        agentID _: String?) async throws -> OpenClawChatSessionsListResponse
    {
        try await self.listSessions(limit: limit, search: search, archived: archived)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        if let historyRelease = self.historyRelease {
            await historyRelease.wait()
        }
        let summary = (1...12).map { "Session \($0) is still active." }.joined(separator: "\n\n")
        let messages = [
            AnyCodable([
                "role": "user", "content": [["type": "text", "text": "Clean up the confirmed test sessions."]],
                "timestamp": 1_789_859_600_000,
                "__openclaw": ["idempotencyKey": self.acceptedKey],
            ]),
            AnyCodable([
                "role": "assistant", "content": [[
                    "type": "text",
                    "text": "I removed both test sessions.\n\n\(summary)",
                ]],
                "timestamp": 1_789_859_605_000,
            ]),
        ]
        return .init(
            sessionKey: sessionKey, sessionId: "synthetic-quickchat", messages: messages,
            thinkingLevel: "high",
            sessionInfo: .init(hasActiveRun: false, activeRunIds: [], key: sessionKey, agentId: "main"))
    }

    func sendMessage(
        sessionKey _: String, message _: String, thinking _: String, idempotencyKey _: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        throw URLError(.unsupportedURL)
    }

    func fetchProgressCard(sessionKey: String, agentID _: String?) async throws -> ProgressCard? {
        .init(
            sessionkey: sessionKey, revision: 1, updatedat: 1_789_859_605_000,
            steps: [
                .init(step: "Identify confirmed test sessions", status: .completed),
                .init(step: "Delete test sessions and verify", status: .completed),
            ])
    }

    func beginThinking() {
        self.continuation.yield(.chat(.init(
            runId: "synthetic-run", sessionKey: "agent:main:main", state: "delta",
            message: AnyCodable([
                "role": "assistant", "content": [[
                    "type": "text",
                    "text": "<think>Reviewing the changes.</think>I am checking the remaining conversations.",
                ]],
            ]), errorMessage: nil)))
    }
}
