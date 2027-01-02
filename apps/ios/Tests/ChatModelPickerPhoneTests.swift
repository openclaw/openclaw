import SwiftUI
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatModelPickerPhoneTests {
    private actor CatalogReads {
        nonisolated let first = AsyncTestGate()
        nonisolated let second = AsyncTestGate()
        nonisolated let finishFirst = AsyncTestGate()
        nonisolated let finishSecond = AsyncTestGate()
        private var started = false

        func read() async {
            if self.started {
                self.second.open()
                await self.finishSecond.wait()
            } else {
                self.started = true
                self.first.open()
                await self.finishFirst.wait()
            }
        }
    }

    private struct OpeningTransport: OpenClawChatTransport {
        var catalog: CatalogReads?
        var history: CatalogReads?
        var olderChat = false
        var historyModel: String?
        let checking = AsyncTestGate()
        let release = AsyncTestGate()
        let listing = AsyncTestGate()
        let publish = AsyncTestGate()

        func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
            await self.history?.read()
            if self.olderChat {
                let history = #"""
                {"sessionKey":"agent:main:older","messages":[],"sessionInfo":{
                  "key":"agent:main:older","model":"nova","modelProvider":"fixture"}}
                """#
                return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(history.utf8))
            }
            if let historyModel {
                let history = #"""
                {"sessionKey":"\#(sessionKey)","messages":[],"sessionInfo":{
                  "key":"\#(sessionKey)","model":"\#(historyModel)","modelProvider":"fixture"}}
                """#
                return try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: Data(history.utf8))
            }
            return .init(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: nil)
        }

        func setSessionModel(sessionKey _: String, model _: String?) async throws {}

        func requestHealth(timeoutMs _: Int) async throws -> Bool {
            self.checking.open()
            await self.release.wait()
            return true
        }

        func loadModelCatalog(
            sessionKey _: String,
            agentID _: String?) async throws -> OpenClawChatModelCatalogSnapshot
        {
            await self.catalog?.read()
            let locked = OpenClawChatModelChoice(
                modelID: "atlas",
                name: "Atlas",
                provider: "fixture",
                available: false,
                unavailableReason: "missing-auth",
                contextWindow: nil)
            return .init(
                choices: [locked, .init(modelID: "nova", name: "Nova", provider: "fixture", contextWindow: nil)],
                availabilityIsSessionScoped: true)
        }

        func listSessions(
            limit _: Int?,
            search _: String?,
            archived _: Bool) async throws -> OpenClawChatSessionsListResponse
        {
            self.listing.open()
            await self.publish.wait()
            let row = OpenClawChatSessionEntry(key: "agent:main:notes", modelProvider: "fixture", model: "nova")
            return .init(
                ts: nil,
                path: nil,
                count: 1,
                defaults: .init(modelProvider: "fixture", model: "atlas", contextTokens: nil),
                sessions: [row])
        }

        func sendMessage(
            sessionKey _: String,
            message _: String,
            thinking _: String,
            idempotencyKey _: String,
            attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
        {
            throw CancellationError()
        }

        func events() -> AsyncStream<OpenClawChatTransportEvent> {
            AsyncStream { $0.finish() }
        }
    }

    @Test
    func `a restored chat hides the placeholder model until loading starts`() throws {
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: OpeningTransport())
        defer { model.detachTransport() }
        let message = try JSONDecoder().decode(
            OpenClawChatMessage.self,
            from: Data(#"{"role":"assistant","content":[{"type":"text","text":"Ready"}]}"#.utf8))
        model.showRestoredTranscript([message])
        #expect(model.isWaitingForComposerModelName)
    }

    @Test(arguments: [OpenClawChatTransportEvent.modelSelectionChanged, .chatMetadataChanged(), .seqGap], [false, true])
    func `a replacement catalog keeps the model pending after startup`(
        _ event: OpenClawChatTransportEvent,
        _ firstCompleted: Bool) async
    {
        let catalog = CatalogReads()
        let transport = OpeningTransport(catalog: catalog)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.load()
        await transport.checking.wait()
        await catalog.first.wait()
        if firstCompleted {
            catalog.finishFirst.open()
            await model.presentationModelCatalogRequest?.task.value
            #expect(model.hasReceivedModelCatalog)
        }
        let replacement = model.handleTransportEvent(event)
        if case .seqGap = event {
            transport.release.open()
            transport.publish.open()
        }
        await catalog.second.wait()
        catalog.finishFirst.open()
        transport.release.open()
        transport.publish.open()
        await model.bootstrapTask?.value
        #expect(!model.isLoading)
        #expect(model.isWaitingForComposerModelName)
        catalog.finishSecond.open()
        await replacement?.value
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test func `a gap during the opening history leaves the model read to recovery`() async {
        let history = CatalogReads()
        let transport = OpeningTransport(history: history)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.load()
        await history.first.wait()
        let recovery = model.handleTransportEvent(.seqGap)
        history.finishFirst.open()
        await transport.checking.wait()
        #expect(model.presentationModelCatalogRequest == nil)
        #expect(!model.hasReceivedModelCatalog)
        history.finishSecond.open()
        transport.release.open()
        transport.publish.open()
        await recovery?.value
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test func `relaunch keeps the saved model visible while the chat connects`() async throws {
        let history = CatalogReads()
        let catalog = CatalogReads()
        let transport = OpeningTransport(catalog: catalog, history: history)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.modelCatalogCacheScopeOverride = UUID().uuidString
        let key = try #require(model.modelCatalogCacheKey)
        ChatModelCatalogCache.store(
            [.init(modelID: "nova", name: "Nova", provider: "fixture", contextWindow: nil)],
            key: key)
        model.sessions = [.init(key: model.sessionKey, modelProvider: "fixture", model: "nova")]
        model.load()
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
        await history.first.wait()
        history.finishFirst.open()
        await catalog.first.wait()
        #expect(!model.isWaitingForComposerModelName)
        transport.release.open()
        await transport.listing.wait()
        transport.publish.open()
        while !model.hasCurrentSessionMetadata {
            await Task.yield()
        }
        #expect(!model.hasReceivedModelCatalog)
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
        catalog.finishFirst.open()
        await model.bootstrapTask?.value
        #expect(model.composerInlineModelLabel == "Nova")
        #expect(model.composerModelAvailabilityMessage == nil)
    }

    @Test(arguments: [false, true])
    func `reloading a connected chat keeps the model the Gateway confirmed`(_ hasSavedCatalog: Bool) async throws {
        let history = CatalogReads()
        let catalog = CatalogReads()
        let transport = OpeningTransport(catalog: catalog, history: history)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.modelCatalogCacheScopeOverride = UUID().uuidString
        if hasSavedCatalog {
            let key = try #require(model.modelCatalogCacheKey)
            ChatModelCatalogCache.store(
                [.init(modelID: "nova", name: "Nova", provider: "fixture", contextWindow: nil)],
                key: key)
            model.sessions = [.init(key: model.sessionKey, modelProvider: "fixture", model: "nova")]
        }
        history.finishFirst.open()
        transport.release.open()
        transport.publish.open()
        model.load()
        await catalog.first.wait()
        while !model.hasCurrentSessionMetadata {
            await Task.yield()
        }
        #expect(!model.hasReceivedModelCatalog)
        #expect(model.isWaitingForComposerModelName == !hasSavedCatalog)
        model.refresh()
        #expect(!model.hasCurrentSessionMetadata)
        #expect(model.isWaitingForComposerModelName == !hasSavedCatalog)
        await history.second.wait()
        catalog.finishFirst.open()
        while !model.hasReceivedModelCatalog {
            await Task.yield()
        }
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
        catalog.finishSecond.open()
        history.finishSecond.open()
        await model.bootstrapTask?.value
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test func `the first connection keeps the saved model until a change arrives`() throws {
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: OpeningTransport())
        defer { model.detachTransport() }
        model.modelCatalogCacheScopeOverride = UUID().uuidString
        let key = try #require(model.modelCatalogCacheKey)
        ChatModelCatalogCache.store(
            [.init(modelID: "nova", name: "Nova", provider: "fixture", contextWindow: nil)],
            key: key)
        model.sessions = [.init(key: model.sessionKey, modelProvider: "fixture", model: "nova")]
        model.load()
        #expect(!model.composerModelChoicesLocked)
        for _ in 0..<2 {
            model.handleTransportEvent(.reconnected)
            #expect(!model.isWaitingForComposerModelName)
            #expect(model.composerInlineModelLabel == "Nova")
            #expect(!model.canSelectModel("fixture/nova"))
            #expect(model.composerModelChoicesLocked)
        }
        model.handleTransportEvent(.modelSelectionChanged)
        #expect(model.isWaitingForComposerModelName)
        model.handleTransportEvent(.reconnected)
        #expect(model.isWaitingForComposerModelName)
    }

    @Test func `the opening history replaces a saved model name before the list arrives`() async throws {
        let history = CatalogReads()
        let catalog = CatalogReads()
        let transport = OpeningTransport(catalog: catalog, history: history, historyModel: "nova")
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.modelCatalogCacheScopeOverride = UUID().uuidString
        let key = try #require(model.modelCatalogCacheKey)
        ChatModelCatalogCache.store(
            [
                .init(modelID: "atlas", name: "Atlas", provider: "fixture", contextWindow: nil),
                .init(modelID: "nova", name: "Nova", provider: "fixture", contextWindow: nil),
            ],
            key: key)
        model.sessions = [.init(key: model.sessionKey, modelProvider: "fixture", model: "atlas")]
        model.load()
        await history.first.wait()
        #expect(model.composerInlineModelLabel == "Atlas")
        history.finishFirst.open()
        await catalog.first.wait()
        await transport.checking.wait()
        #expect(!model.hasReceivedModelCatalog)
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
        transport.release.open()
        transport.publish.open()
        catalog.finishFirst.open()
        await model.bootstrapTask?.value
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test func `a model picked while the chat opens survives the history read before it`() async throws {
        let history = CatalogReads()
        let transport = OpeningTransport(history: history, historyModel: "atlas")
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.modelCatalogCacheScopeOverride = UUID().uuidString
        let key = try #require(model.modelCatalogCacheKey)
        ChatModelCatalogCache.store(
            [
                .init(modelID: "atlas", name: "Atlas", provider: "fixture", contextWindow: nil),
                .init(modelID: "nova", name: "Nova", provider: "fixture", contextWindow: nil),
            ],
            key: key)
        model.sessions = [.init(key: model.sessionKey, modelProvider: "fixture", model: "atlas")]
        model.load()
        await history.first.wait()
        #expect(model.composerInlineModelLabel == "Atlas")
        model.selectModel("fixture/nova")
        #expect(model.isUpdatingSessionSettings)
        await model.waitForPendingSessionSettings(for: model.currentModelPatchTarget())
        #expect(model.composerInlineModelLabel == "Nova")
        history.finishFirst.open()
        await transport.checking.wait()
        await model.presentationModelCatalogRequest?.task.value
        #expect(model.activeSessionEntry()?.model == "nova")
        #expect(model.composerInlineModelLabel == "Nova")
        transport.release.open()
        transport.publish.open()
        await model.bootstrapTask?.value
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test func `an earlier chat finishing recovery does not cancel the new chat's model read`() async {
        let history = CatalogReads()
        let transport = OpeningTransport(history: history)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.pendingTransportRecoveryID = UUID()
        model.load()
        await history.first.wait()
        model.pendingTransportRecoveryID = nil
        history.finishFirst.open()
        transport.release.open()
        transport.publish.open()
        await model.bootstrapTask?.value
        #expect(model.hasReceivedModelCatalog)
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test(arguments: [false, true])
    func `an older chat keeps its model outside the first page`(_ hasCachedRow: Bool) async {
        let transport = OpeningTransport(olderChat: true)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:older", transport: transport)
        defer { model.detachTransport() }
        if hasCachedRow {
            model.sessions = [.init(key: model.sessionKey, modelProvider: "fixture", model: "atlas")]
        }
        transport.release.open()
        transport.publish.open()
        model.load()
        await model.bootstrapTask?.value
        await model.presentationModelCatalogRequest?.task.value
        #expect(model.currentSessionEntry() == nil)
        #expect(model.activeSessionEntry()?.model == "nova")
        #expect(model.composerInlineModelLabel == "Nova")
        #expect(model.composerModelAvailabilityMessage == nil)
        model.input = "Hello"
        #expect(model.canSend)
    }

    @Test(arguments: [false, true])
    func `live history confirms the model before health finishes`(_ hasCachedRow: Bool) async {
        let transport = OpeningTransport(olderChat: true)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:older", transport: transport)
        defer { model.detachTransport() }
        if hasCachedRow {
            model.sessions = [.init(key: model.sessionKey, modelProvider: "fixture", model: "atlas")]
        }
        model.hasAppliedLiveSessions = true
        model.load()
        await transport.checking.wait()
        await model.presentationModelCatalogRequest?.task.value
        #expect(model.isLoading)
        #expect(!model.hasCurrentSessionMetadata)
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
        #expect(model.composerModelAvailabilityMessage == nil)
        model.invalidateSessionMetadataReadiness()
        #expect(model.isWaitingForComposerModelName)
        transport.release.open()
        transport.publish.open()
        await model.bootstrapTask?.value
    }

    @Test func `a replacement retires the original opening read`() async throws {
        let catalog = CatalogReads()
        let transport = OpeningTransport(catalog: catalog)
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: transport)
        defer { model.detachTransport() }
        model.load()
        await transport.checking.wait()
        await catalog.first.wait()
        let first = try #require(model.presentationModelCatalogRequest?.task)
        let replacement = model.handleTransportEvent(.chatMetadataChanged())
        await catalog.second.wait()
        catalog.finishSecond.open()
        await replacement?.value
        #expect(first.isCancelled)
        if !first.isCancelled { catalog.finishFirst.open() }
        transport.release.open()
        transport.publish.open()
        await model.bootstrapTask?.value
        #expect(!model.isLoading)
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test func `chat starts the model read before health finishes`() async {
        let transport = OpeningTransport()
        let model = OpenClawChatViewModel(sessionKey: "agent:main:main", transport: transport)
        defer { model.detachTransport() }
        let old = OpenClawChatSessionEntry(key: "agent:main:notes", modelProvider: "fixture", model: "atlas")
        model.sessions = [old]
        model.hasAppliedLiveSessions = true
        model.switchSession(to: old.key)
        await transport.checking.wait()
        let started = model.presentationModelCatalogRequest != nil || model.hasReceivedModelCatalog
        transport.release.open()
        await transport.listing.wait()
        await model.presentationModelCatalogRequest?.task.value
        #expect(started)
        #expect(model.hasReceivedModelCatalog)
        #expect(model.isWaitingForComposerModelName)
        #expect(model.composerModelAvailabilityMessage == nil)
        transport.publish.open()
        await model.bootstrapTask?.value
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "Nova")
    }

    @Test func `omitting a provisional model name keeps cached names and settled fallbacks`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appScreenshots)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        // The fixture starts healthy; do not race this explicit catalog load with reconnect recovery.
        model.healthOK = true
        model.isLoading = true
        await model.fetchSessions(limit: 1)
        #expect(model.composerInlineModelLabel == "GPT-5.6 Sol")
        #expect(model.isWaitingForComposerModelName)

        model.modelChoices = try await transport.listModels(agentID: "main")
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "GPT-5.6")

        await model.fetchModels()
        var unlisted = try #require(model.currentSessionEntry())
        unlisted.model = "unlisted"
        model.sessions = [unlisted]
        model.syncSelectedModel()
        #expect(!model.isWaitingForComposerModelName)
        #expect(model.composerInlineModelLabel == "unlisted")

        let routed = OpenClawChatModelChoice(
            modelID: "anthropic/claude-opus-4-1", name: "My Review Model", provider: "router",
            manualSelectionAllowed: false, contextWindow: nil)
        model.modelChoices = [routed]
        unlisted.modelProvider = "claude-cli"
        for (id, name) in [
            ("claude-opus-4-1", "My Review Model"),
            ("claude-opus-4-5", "Claude Opus 4.5"), ("gpt-4.1-mini", "GPT-4.1 Mini"),
            ("gemini-2.5-pro", "Gemini 2.5 Pro"), ("gpt-oss-20b", "gpt-oss-20b"),
            ("claude-sonnet-4-20250514", "claude-sonnet-4-20250514"), ("my-model-v2", "my-model-v2"),
        ] {
            unlisted.model = id
            model.sessions = [unlisted]
            model.syncSelectedModel()
            #expect(model.composerInlineModelLabel == name)
        }
        model.modelChoices.append(.init(
            modelID: "claude-opus-4-1", name: "claude-opus-4-1", provider: "anthropic", contextWindow: nil))
        #expect(model.modelPickerCatalog().search("My Review").map(\.provider) == ["anthropic"])
    }

    @Test func `a new chat uses the picked catalog row when another provider has its ID`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appScreenshots)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        try #require(model.startNewChatDraft())
        await model.bootstrapTask?.value
        await model.loadComposerCapabilities()

        let direct = OpenClawChatModelChoice(
            modelID: "atlas-v2",
            name: "Atlas 2",
            provider: "studio",
            contextWindow: nil)
        let routed = OpenClawChatModelChoice(
            modelID: direct.selectionID, name: "Studio · atlas-v2", provider: "router", contextWindow: nil)
        model.modelChoices = [routed, direct]
        model.selectModel(direct.selectionID)
        await model.waitForPendingSessionSettings(for: model.currentModelPatchTarget())

        #expect(model.newChatDraft?.settings.model.flatMap(\.self) == direct.selectionID)
        #expect(model.canonicalModelSelectionID == direct.selectionID)
        #expect(model.composerInlineModelLabel == direct.name)
    }

    @Test func `Anthropic groups CLI before API without changing selection or favorite order`() {
        let api = OpenClawChatModelChoice(modelID: "same", name: "Same", provider: "anthropic", contextWindow: nil)
        let cli = OpenClawChatModelChoice(modelID: "same", name: "Same", provider: "claude-cli", contextWindow: nil)
        let next = OpenClawChatModelChoice(modelID: "next", name: "Next", provider: "claude-cli", contextWindow: nil)
        let catalog = ChatModelPickerStore.catalog(
            choices: [api, cli, next],
            favorites: [api.selectionID, cli.selectionID],
            recents: [],
            defaultProvider: "claude-cli")
        #expect(catalog.providers.map(\.id) == ["anthropic"])
        #expect(catalog.providers.first?.isDefaultProvider == true)
        let scope = ChatModelScope.provider("anthropic")
        let models = catalog.models(in: scope)
        #expect(models == [cli, next, api])
        let tabs = ChatModelRouteLabels(models: models, scope: scope)
        #expect(models.indices.map { tabs.header(at: $0) } == ["Claude CLI", nil, "Anthropic API"])
        #expect(tabs.name(at: 1) == "Claude CLI")
        #expect(tabs.name(at: 2) == "Anthropic API")
        #expect(tabs.caption(at: 0) == nil)
        let favorites = catalog.models(in: .favorites)
        #expect(favorites == [api, cli])
        let stars = ChatModelRouteLabels(models: favorites, scope: .favorites)
        #expect(stars.header(at: 0) == nil)
        #expect(stars.caption(at: 0) == "Anthropic API")
        #expect(stars.caption(at: 1) == "Claude CLI")
        let filtered = ChatModelRouteLabels(models: [cli, next], scope: scope)
        #expect(filtered.header(at: 0) == nil)
        #expect(filtered.caption(at: 0) == nil)
    }

    @Test func `provider tab announces sign-in only for a session-scoped unavailable provider`() throws {
        let locked = OpenClawChatModelChoice(
            modelID: "locked",
            name: "Locked",
            provider: "xai",
            available: false,
            unavailableReason: "missing-auth",
            contextWindow: nil)
        let catalog = ChatModelPickerStore.catalog(choices: [locked], favorites: [], recents: [])
        let tab = try #require(catalog.providers.first)
        #expect(tab.pickerLabel(sessionScoped: true) == tab.displayName + ", " + String(localized: "Sign-in needed"))
        #expect(tab.pickerLabel(sessionScoped: false) == tab.displayName)
    }

    @Test func `picker opens on favorites or the provider in use`() {
        let opus = OpenClawChatModelChoice(modelID: "opus", name: "Opus", provider: "anthropic", contextWindow: nil)
        let astra = OpenClawChatModelChoice(modelID: "astra", name: "Astra", provider: "openai", contextWindow: nil)
        func catalog(_ favorites: [String]) -> ChatModelPickerCatalog {
            ChatModelPickerStore.catalog(choices: [opus, astra], favorites: favorites, recents: [])
        }
        #expect(catalog([opus.selectionID]).openingScope(current: astra) == .favorites)
        #expect(catalog([]).openingScope(current: astra) == .provider("openai"))
        #expect(catalog(["gone/model"]).openingScope(current: astra) == .provider("openai"))
        #expect(catalog([]).openingScope(current: nil) == .provider("anthropic"))
    }

    @Test func `speed is offered only when the selected model has more than one`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appScreenshots)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        try #require(model.startNewChatDraft())
        await model.bootstrapTask?.value
        await model.loadComposerCapabilities()

        let cases: [(provider: String, supports: Bool?, tiers: [String]?, speeds: [String])] = [
            ("openai", false, nil, ["off"]),
            ("openai", true, ["priority"], ["off", "on"]),
            ("openai", true, ["priority", "ultrafast"], ["off", "on", "ultrafast"]),
            ("openai", nil, nil, ["off", "on"]),
            ("studio", nil, nil, ["off"]),
        ]
        model.modelChoices = cases.enumerated().map { index, item in
            OpenClawChatModelChoice(
                modelID: "m\(index)",
                name: "M",
                provider: item.provider,
                contextWindow: nil,
                supportsFastMode: item.supports,
                serviceTiers: item.tiers)
        }
        for (index, item) in cases.enumerated() {
            model.selectModel("\(item.provider)/m\(index)")
            await model.waitForPendingSessionSettings(for: model.currentModelPatchTarget())
            #expect(model.composerSpeedOptions == item.speeds)
            #expect(model.composerOffersSpeedChoices == (item.speeds.count > 1))
        }
    }

    @Test func `provider marks resolve through the Control UI aliases and ship in the app`() {
        #expect(ChatProviderMarks.iconName(for: "anthropic") == "claude")
        #expect(ChatProviderMarks.iconName(for: "OpenAI") == "codex")
        #expect(ChatProviderMarks.iconName(for: "acp-kimi") == "kimi")
        #expect(ChatProviderMarks.assetName(for: "clawrouter") == "ProviderIcon-clawrouter")
        #expect(ChatProviderMarks.assetName(for: "z-ai") == "ProviderIcon-zai")
        // No shipped mark: the picker draws a neutral glyph instead.
        #expect(ChatProviderMarks.iconName(for: "azure-openai") == nil)
        #expect(ChatProviderMarks.assetName(for: "azure-openai") == nil)
    }

    @Test func `composer mark identifies selected route`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appScreenshots)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        try #require(model.startNewChatDraft())
        await model.bootstrapTask?.value
        await model.loadComposerCapabilities()

        let direct = OpenClawChatModelChoice(
            modelID: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "anthropic", contextWindow: nil)
        let routed = OpenClawChatModelChoice(
            modelID: direct.selectionID, name: direct.name, provider: "clawrouter", contextWindow: nil)
        let unbranded = OpenClawChatModelChoice(
            modelID: direct.selectionID, name: direct.name, provider: "custom", contextWindow: nil)
        model.modelChoices = [routed, direct, unbranded]

        let cases: [(OpenClawChatModelChoice, String?)] = [
            (routed, "ProviderIcon-clawrouter"), (direct, "ProviderIcon-claude"), (unbranded, nil),
        ]
        for (choice, asset) in cases {
            model.selectModel(choice.selectionID)
            await model.waitForPendingSessionSettings(for: model.currentModelPatchTarget())
            #expect(model.composerInlineModelMarkAsset == asset)
            #expect(model.composerInlineModelLabel == direct.name)
        }
    }

    @Test func `effort preview follows reordered levels until removed`() {
        let low = OpenClawChatThinkingLevelOption(id: "low", label: "Low")
        let medium = OpenClawChatThinkingLevelOption(id: "medium", label: "Medium")
        let high = OpenClawChatThinkingLevelOption(id: "high", label: "High")
        var preview = ChatEffortPreview(levelID: high.id)
        #expect(preview.index(in: [low, medium, high]) == 2)

        let reordered = [low, high, medium]
        preview.reconcile(with: reordered)
        #expect(preview.index(in: reordered) == 1)
        preview.reconcile(with: [low, high])
        #expect(preview.index(in: [low, high]) == 1)

        #expect(preview.index(in: [low, medium]) == nil)
        preview.reconcile(with: [low, medium])
        #expect(preview.index(in: reordered) == nil)
    }

    @Test func `effort release commits the last available preview rather than the old stop`() {
        let low = OpenClawChatThinkingLevelOption(id: "low", label: "Low")
        let medium = OpenClawChatThinkingLevelOption(id: "medium", label: "Medium")
        let high = OpenClawChatThinkingLevelOption(id: "high", label: "High")
        let reordered = [low, high, medium]
        var preview = ChatEffortPreview(levelID: high.id)

        preview.reconcile(with: reordered)
        let released = preview.finish(.release, in: reordered)
        #expect(released.map { reordered[$0].id } == high.id)
        #expect(preview.levelID == nil)

        preview.levelID = high.id
        preview.reconcile(with: reordered)
        preview.levelID = medium.id
        let moved = preview.finish(.release, in: reordered)
        #expect(moved == 2)

        preview.levelID = high.id
        preview.reconcile(with: [low, medium])
        let removed = preview.finish(.release, in: reordered)
        #expect(removed == nil)
        let adjusted = preview.finish(.adjustment(0), in: reordered)
        #expect(adjusted == 0)
    }

    @Test func `effort preview ends when the drag track disappears`() {
        let low = OpenClawChatThinkingLevelOption(id: "low", label: "Low")
        let high = OpenClawChatThinkingLevelOption(id: "high", label: "High")
        var preview = ChatEffortPreview(levelID: high.id)

        #expect(preview.index(in: [high]) == nil)
        preview.reconcile(with: [high])
        #expect(preview.index(in: [low, high]) == nil)
    }

    @Test func `a saved effort the model lacks shows the level it uses`() throws {
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: OpeningTransport())
        defer { model.detachTransport() }
        func shown(_ levels: [String], effective: String) throws -> String {
            let row = levels.map { #"{"id":"\#($0)","label":"\#($0)"}"# }.joined(separator: ",")
            let session = """
            {"key":"agent:main:notes","thinkingLevel":"xhigh","thinkingDefault":"medium",\(effective)"thinkingLevels":[\(row)]}
            """
            model.sessions = try [JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(session.utf8))]
            model.syncThinkingLevelOptions()
            return model.phoneEffortLevel
        }

        #expect(try shown(["off", "low", "medium", "high"], effective: #""effectiveThinkingLevel":"high","#) == "High")
        #expect(model.phoneEffortIndex(in: model.phoneEffortOptions) == 3)
        #expect(model.effectiveThinkingLevelForSend("xhigh") == "high")
        model.updateCurrentSessionModel(
            modelID: "other", modelProvider: "test", sessionKey: "agent:main:notes", agentID: nil, syncSelection: false)
        #expect(model.sessions.first?.effectiveThinkingLevel == nil)
        #expect(try shown(["off", "high", "xhigh"], effective: "") == "Extra high")
        #expect(model.phoneEffortIndex(in: model.phoneEffortOptions) == 2)
        #expect(model.effectiveThinkingLevelForSend("xhigh") == "xhigh")
        #expect(try shown(["off", "low", "medium", "high", "ultra"], effective: "") == "High")
        #expect(model.effectiveThinkingLevelForSend("xhigh") == "high")
        #expect(try shown(["off", "ultra"], effective: "") == "Off")
        #expect(model.effectiveThinkingLevelForSend("xhigh") == "off")
    }

    @Test func `effort levels the Gateway only guessed become one Default stop`() throws {
        let model = OpenClawChatViewModel(sessionKey: "agent:main:notes", transport: OpeningTransport())
        defer { model.detachTransport() }
        func levels(_ row: String, saved: String = "null", inherits: String = "medium") throws -> [String] {
            let session = """
            {"key":"agent:main:notes","thinkingLevel":\(saved),"thinkingDefault":"\(inherits)","thinkingLevels":[\(row)]}
            """
            model.sessions = try [JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(session.utf8))]
            model.syncThinkingLevelOptions()
            return model.phoneEffortOptions.map(\.displayLabel)
        }
        let guessed = ["off", "medium", "high"]
            .map { #"{"id":"\#($0)","label":"\#($0)","fallback":true}"# }.joined(separator: ",")
        let ultra = #"{"id":"ultra","label":"ultra"}"#

        #expect(try levels(guessed + "," + ultra) == ["Default", "Ultra"])
        #expect(model.phoneEffortIndex(in: model.phoneEffortOptions) == 0)
        #expect(model.phoneEffortLevel == "Default")
        #expect(try levels(guessed) == ["Default"])
        #expect(try levels(#"{"id":"medium","label":"medium"},"# + ultra) == ["Medium", "Ultra"])
        #expect(model.phoneEffortLevel == "Medium")
        let low = #"{"id":"minimal","label":"minimal","fallback":true},{"id":"low","label":"low"},"#
        #expect(try levels(low + ultra, inherits: "low") == ["Low", "Ultra"])
        #expect(model.phoneEffortLevel == "Low")
        let mixed = low + #"{"id":"medium","label":"medium","fallback":true},"# + ultra
        #expect(try levels(mixed) == ["Default", "Low", "Ultra"])
        #expect(model.phoneEffortIndex(in: model.phoneEffortOptions) == 0)
        #expect(model.phoneEffortLevel == "Default")
        #expect(try levels(mixed, saved: #""low""#) == ["Default", "Low", "Ultra"])
        #expect(model.phoneEffortLevel == "Low")
        #expect(try levels(guessed + "," + ultra, saved: #""high""#) == ["Default", "High", "Ultra"])
        #expect(model.phoneEffortLevel == "High")
        #expect(try levels(guessed + "," + ultra) == ["Default", "Ultra"])
        #expect(model.phoneEffortLevel == "Default")

        model.hasAppliedLiveSessions = true
        #expect(try levels(guessed + "," + ultra, inherits: "ultra") == ["Ultra"])
        #expect(model.phoneEffortLevel == "Ultra")
        model.prefersExplicitThinkingLevel = true
        model.preferredThinkingLevel = "ultra"
        #expect(try levels(guessed + "," + ultra) == ["Default", "Ultra"])
        #expect(model.phoneEffortLevel == "Ultra")
        model.preferredThinkingLevel = "high"
        #expect(try levels(guessed + "," + ultra) == ["Default", "High", "Ultra"])
        #expect(model.phoneEffortLevel == "High")
        model.performSelectThinkingLevel(OpenClawChatViewModel.inheritedThinkingSelectionID)
        #expect(!model.prefersExplicitThinkingLevel)
        #expect(model.phoneEffortLevel == "Default")
        model.hasAppliedLiveSessions = false

        model.prefersExplicitThinkingLevel = true
        model.preferredThinkingLevel = "high"
        #expect(try levels(guessed) == ["Default", "High"])
        #expect(model.phoneEffortIndex(in: model.phoneEffortOptions) == 1)
    }

    @Test func `effort levels read as the Control UI writes them`() {
        let labels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "adaptive", "turbo"]
            .map { OpenClawChatThinkingLevelOption(id: $0, label: $0).displayLabel }
        #expect(labels == [
            "Off", "Minimal", "Low", "Medium", "High", "Extra high", "Max", "Ultra", "Adaptive", "Turbo",
        ])
    }
}
