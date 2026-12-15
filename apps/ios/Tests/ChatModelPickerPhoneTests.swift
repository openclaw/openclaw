import SwiftUI
import Testing
@testable import OpenClaw
@testable import OpenClawChatUI

@MainActor
struct ChatModelPickerPhoneTests {
    @Test func `omitting a provisional model name keeps cached names and settled fallbacks`() async throws {
        let transport = LocalFixtureChatTransport(fixture: .appScreenshots)
        let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
        // The fixture starts healthy; do not race this explicit catalog load with reconnect recovery.
        model.healthOK = true
        model.isLoading = true
        await model.fetchSessions(limit: 1)
        #expect(model.composerInlineModelLabel == "gpt-5.6-sol")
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

    @Test func `effort levels read as the Control UI writes them`() {
        let labels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "adaptive", "turbo"]
            .map { OpenClawChatThinkingLevelOption(id: $0, label: $0).displayLabel }
        #expect(labels == [
            "Off", "Minimal", "Low", "Medium", "High", "Extra high", "Maximum", "Ultra", "Adaptive", "Turbo",
        ])
    }
}
