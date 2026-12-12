import Foundation
import Testing
@testable import OpenClawChatUI

private struct CatalogProjectionTransport: OpenClawChatTransport {
    var catalog = OpenClawChatModelCatalogSnapshot(choices: [], availabilityIsSessionScoped: false)

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        .init(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: nil)
    }

    func sendMessage(
        sessionKey: String, message: String, thinking: String, idempotencyKey: String,
        attachments: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        .init(runId: idempotencyKey, status: "started")
    }

    func requestHealth(timeoutMs: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }

    func loadModelCatalog(sessionKey _: String, agentID _: String?) async throws -> OpenClawChatModelCatalogSnapshot {
        self.catalog
    }
}

@MainActor
struct ChatCatalogProjectionTests {
    private func viewModel(_ row: String) throws -> OpenClawChatViewModel {
        let model = OpenClawChatViewModel(sessionKey: "main", transport: CatalogProjectionTransport())
        model.modelChoices = try OpenClawChatGatewayPayloadCodec.decodeModelChoices(
            Data("{\"models\":[\(row)]}".utf8))
        model.sessionDefaults = .init(modelProvider: "fixture", model: "choice", contextTokens: nil)
        return model
    }

    @Test func `Fast applicability comes from published row rather than an always enabled control`() throws {
        let model = try self
            .viewModel(#"{"id":"choice","name":"Choice","provider":"fixture","supportsFastMode":false}"#)
        #expect(!model.selectedModelSupportsFastMode)
    }

    @Test(arguments: [false, true])
    func `manual policy keeps current pinned model controls but removes choices`(supportsFastMode: Bool) throws {
        let model = try self.viewModel(
            """
            {"id":"choice","name":"Choice","provider":"fixture","manualSelectionAllowed":false,
             "supportsFastMode":\(supportsFastMode),"thinkingLevels":[{"id":"high","label":"Deep"}]}
            """)
        model.sessionDefaults = .init(modelProvider: "fixture", model: "other", contextTokens: nil)
        model.sessions = try [JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"main","model":"choice","modelProvider":"fixture"}"#.utf8))]
        model.modelChoices += try OpenClawChatGatewayPayloadCodec.decodeModelChoices(Data(
            #"{"models":[{"id":"allowed","name":"Allowed","provider":"fixture","manualSelectionAllowed":true}]}"#
                .utf8))
        model.syncSelectedModel()
        model.syncThinkingLevelOptions()
        #expect(model.modelChoices.count == 2)
        #expect(model.selectedModelSupportsFastMode == supportsFastMode)
        #expect(model.thinkingLevelOptions == [.init(id: "high", label: "Deep")])
        #expect(!model.canSelectModel("fixture/choice"))
        #expect(model.canSelectModel("fixture/allowed"))
        #expect(model.canSelectModel(OpenClawChatViewModel.defaultModelSelectionID))
        #expect(model.modelPickerSections.providers.flatMap(\.models).map(\.selectionID) == ["fixture/allowed"])
    }

    @Test func `catalog thinking labels and default reach the picker together`() throws {
        let model = try self
            .viewModel(
                #"{"id":"choice","name":"Choice","provider":"fixture","thinkingLevels":[{"id":"low","label":"Quick"},{"id":"high","label":"Deep"}],"thinkingDefault":"high"}"#)
        model.syncThinkingLevelOptions()
        #expect(model.thinkingLevelOptions == [.init(id: "low", label: "Quick"), .init(id: "high", label: "Deep")])
        #expect(model.thinkingLevel == "high")
    }

    @Test func `absent catalog capabilities do not invent thinking or Fast choices`() throws {
        let model = try self.viewModel(#"{"id":"choice","name":"Choice","provider":"fixture"}"#)
        model.syncThinkingLevelOptions()
        #expect(!model.selectedModelSupportsFastMode)
        #expect(!model.showsThinkingPicker)
        #expect(model.effectiveThinkingLevelForSend("high") == "high")
    }

    @Test func `effort control is offered only when the model has levels or speed options`() throws {
        let plain = try self.viewModel(#"{"id":"choice","name":"Choice","provider":"fixture"}"#)
        plain.syncThinkingLevelOptions()
        #expect(!plain.composerOffersEffortChoices)
        let levels = try self.viewModel(
            #"{"id":"choice","name":"Choice","provider":"fixture","thinkingLevels":[{"id":"low","label":"low"},{"id":"high","label":"high"}]}"#)
        levels.syncThinkingLevelOptions()
        #expect(levels.composerOffersEffortChoices)
        let speedOnly = try self
            .viewModel(#"{"id":"choice","name":"Choice","provider":"fixture","supportsFastMode":true}"#)
        speedOnly.syncThinkingLevelOptions()
        #expect(!speedOnly.showsThinkingPicker)
        #expect(speedOnly.composerOffersEffortChoices)
        #expect(speedOnly.composerSpeedOptions == ["off", "on"])
    }

    @Test func `effort controls stay open while a reply runs`() throws {
        let model = try self.viewModel(#"{"id":"choice","name":"Choice","provider":"fixture"}"#)
        #expect(model.composerPhoneEffortLockReason == nil)
        model.pendingRuns.insert("r")
        #expect(model.pendingRunCount == 1)
        #expect(model.composerPhoneEffortLockReason == nil)
        #expect(!model.composerModelChoicesLocked)
    }

    @Test func `unknown availability stays selectable without refusal guidance`() throws {
        let model = try self.viewModel(#"{"id":"choice","name":"Choice","provider":"fixture"}"#)
        model.modelAvailabilityIsSessionScoped = true
        let choice = try #require(model.modelChoices.first)
        #expect(choice.available == nil)
        #expect(model.canSelectModel(choice.selectionID))
        #expect(model.modelUnavailableDescription(choice) == nil)
        #expect(model.selectedModelUnavailableReason == nil)
    }

    @Test(arguments: ["", #","supportsFastMode":false"#])
    func `saved speed keeps Effort reachable without offering unsupported choices`(capability: String) throws {
        let model = try self.viewModel(
            #"{"id":"choice","name":"Choice","provider":"fixture","effectiveFastMode":true\#(capability)}"#)
        #expect(model.fastModeIsEnabled)
        #expect(!model.composerOffersEffortChoices)
        model.sessions = try [JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"main","model":"choice","modelProvider":"fixture","fastMode":false}"#.utf8))]
        #expect(!model.fastModeIsEnabled)
        #expect(model.showsFastModeControls)
        #expect(model.composerOffersEffortChoices)
        #expect(model.composerSpeedOptions.isEmpty)
        #expect(!model.selectedModelSupportsFastMode)
    }

    @Test func `partial session thinking profile never borrows catalog levels`() throws {
        let model = try self
            .viewModel(
                #"{"id":"choice","name":"Choice","provider":"fixture","thinkingLevels":[{"id":"high","label":"Deep"}],"thinkingDefault":"high"}"#)
        model.sessions = try [JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"main","model":"choice","modelProvider":"fixture","thinkingDefault":"low"}"#.utf8))]
        model.syncThinkingLevelOptions()
        #expect(model.thinkingLevel == "low")
        #expect(model.thinkingLevelOptions.isEmpty)
        #expect(!model.showsThinkingPicker)
        #expect(model.sessions.first?.thinkingLevel == nil)
    }

    @Test func `catalog profile cannot cross a different session route`() throws {
        let model = try self
            .viewModel(
                #"{"id":"choice","name":"Choice","provider":"fixture","thinkingLevels":[{"id":"high","label":"Deep"}],"agentRuntime":{"id":"remote","source":"model"}}"#)
        model.sessions = try [JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"main","model":"choice","modelProvider":"fixture","agentRuntime":{"id":"local","source":"session"}}"#
                .utf8))]
        model.syncThinkingLevelOptions()
        #expect(!model.showsThinkingPicker)
        #expect(model.thinkingLevelOptions.isEmpty)
    }

    @Test func `input and route badges preserve published metadata`() throws {
        let model = try self
            .viewModel(
                #"{"id":"choice","name":"Choice","provider":"fixture","input":["text","image","document"],"agentRuntime":{"id":"remote","source":"model"}}"#)
        let choice = try #require(model.modelChoices.first)
        #expect(choice.input == ["text", "image", "document"])
        #expect(choice.agentRuntime?.id == "remote")
        #expect(choice.capabilityDescription == "Images · Documents · remote")
    }

    @Test func `direct catalog request carries session identity and configured details`() {
        let request = OpenClawChatGatewayRequests.modelsList(agentID: "reviewer", sessionKey: "agent:reviewer:work")
        #expect(request.method == "models.list")
        #expect(request.params["agentId"]?.value as? String == "reviewer")
        #expect(request.params["sessionKey"]?.value as? String == "agent:reviewer:work")
        #expect(request.params["view"]?.value as? String == "configured")
        #expect(request.params["includeDetails"]?.value as? Bool == true)
    }

    @Test func `failed catalog refresh preserves supplied rows without a picker warning`() async throws {
        let catalog = try OpenClawChatGatewayPayloadCodec.decodeModelCatalog(Data(
            #"{"models":[{"id":"choice","name":"Choice","provider":"fixture"}],"refreshFailed":true}"#.utf8))
        #expect(catalog.refreshFailed)
        #expect(catalog.choices.map(\.selectionID) == ["fixture/choice"])
        let model = OpenClawChatViewModel(sessionKey: "main", transport: CatalogProjectionTransport(catalog: catalog))
        await model.fetchModels()
        #expect(model.modelCatalogMessage == nil)
    }

    @Test(arguments: [false, true])
    func `restricted catalog controls default selection without replacing historical models`(
        hasDefault: Bool) async throws
    {
        let catalog = try OpenClawChatGatewayPayloadCodec.decodeModelCatalog(Data(
            """
            {"models":[{"id":"allowed","name":"Allowed","provider":"fixture"}],
             "modelSelectionPolicy":{"restricted":true,"defaultModel":\(hasDefault ? "\"fixture/allowed\"" : "null")}}
            """.utf8))
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: CatalogProjectionTransport(catalog: catalog))
        model.sessionDefaults = .init(modelProvider: "fixture", model: "historical", contextTokens: nil)
        model.sessions = try [JSONDecoder().decode(OpenClawChatSessionEntry.self, from: Data(
            #"{"key":"main","model":"historical","modelProvider":"fixture"}"#.utf8))]

        await model.fetchModels()

        #expect(model.modelSelectionID == OpenClawChatViewModel.defaultModelSelectionID)
        #expect(model.canonicalModelSelectionID == OpenClawChatViewModel.defaultModelSelectionID)
        #expect(model.composerInlineModelLabel == (hasDefault ? "Allowed" : "Default"))
        #expect(model.selectedModelChoice(for: model.sessions.first)?
            .selectionID == (hasDefault ? "fixture/allowed" : nil))
        #expect(model.sessions.first?.model == "historical")
        #expect(model.sessions.first?.modelProvider == "fixture")
        #expect(model.canSelectModel("fixture/allowed"))
        #expect(!model.canSelectModel("fixture/historical"))
        #expect(!model.canSelectModel("fixture/absent"))
        #expect(model.canSelectDefaultModel == hasDefault)
        #expect(model.canSelectModel(OpenClawChatViewModel.defaultModelSelectionID) == hasDefault)
        #expect(model.defaultModelLabel == (hasDefault ? "Default: fixture/allowed" : "Default"))
        let choice = try #require(model.modelChoices.first)
        #expect(model.isDefaultModel(choice) == hasDefault)
        #expect(model.modelPickerSections.providers.flatMap(\.models).map(\.selectionID) == ["fixture/allowed"])
    }

    @Test func `background thinking uses its own model profile`() throws {
        let model = try self
            .viewModel(
                #"{"id":"choice","name":"Choice","provider":"fixture","thinkingLevels":[{"id":"off","label":"off"}]}"#)
        model.modelChoices += try OpenClawChatGatewayPayloadCodec.decodeModelChoices(Data(
            #"{"models":[{"id":"background","name":"Background","provider":"fixture","thinkingLevels":[{"id":"high","label":"high"}]}]}"#
                .utf8))
        model.sessions = try JSONDecoder().decode([OpenClawChatSessionEntry].self, from: Data(
            #"[{"key":"main","model":"choice","modelProvider":"fixture"},{"key":"other","model":"background","modelProvider":"fixture","thinkingLevel":"high"}]"#
                .utf8))
        model.syncSelectedModel()
        #expect(model.effectiveThinkingLevelForSend("high", sessionKey: "other") == "high")
    }

    @Test(arguments: [
        ("Claude Opus 5.5", "Claude Opus 5.5"),
        ("Anthropic Claude Opus 5.5", "Claude Opus 5.5"),
        ("Claude Opus 5.5 (Anthropic)", "Claude Opus 5.5"),
        ("anthropic/claude-opus-5-5", "claude-opus-5-5"),
        ("", "claude-opus-5-5"),
    ])
    func `composer model label reads the catalog name without the provider`(name: String, expected: String) throws {
        let model = try self.viewModel(
            #"{"id":"claude-opus-5-5","name":"\#(name)","provider":"anthropic"}"#)
        model.sessionDefaults = .init(modelProvider: "anthropic", model: "claude-opus-5-5", contextTokens: nil)
        #expect(model.composerInlineModelLabel == expected)
    }
}
