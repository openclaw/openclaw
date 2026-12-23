import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

private actor FavoritesProfile {
    enum Mode { case profile, noProfile, failing }

    private(set) var saved: [String]?
    private(set) var writes = 0
    private var mode: Mode
    private var competing: [String]?

    init(_ saved: [String]? = nil, mode: Mode = .profile) {
        self.saved = saved
        self.mode = mode
    }

    func set(mode: Mode) {
        self.mode = mode
    }

    func changeElsewhereBeforeNextWrite(to list: [String]) {
        self.competing = list
    }

    func respond(to request: OpenClawChatGatewayRequest) throws -> Data {
        let key = "ui.modelFavorites:main"
        guard self.mode != .failing else { throw URLError(.networkConnectionLost) }
        guard self.mode == .profile else { return Data(#"{"status":"no_durable_identity"}"#.utf8) }
        if request.method == "users.prefs.get" {
            let entries = self.saved.map { [key: $0] } ?? [:]
            return try JSONSerialization.data(withJSONObject: ["status": "ok", "entries": entries])
        }
        if let competing { (self.saved, self.competing) = (competing, nil) }
        struct Params: Decodable {
            let entries: [String: [String]?]
            let expectedEntries: [String: [String]?]
        }
        let params = try JSONDecoder().decode(Params.self, from: JSONEncoder().encode(request.params))
        guard params.expectedEntries[key] == .some(self.saved) else { return Data(#"{"status":"conflict"}"#.utf8) }
        self.saved = params.entries[key].flatMap(\.self)
        self.writes += 1
        return Data(#"{"status":"ok"}"#.utf8)
    }
}

private struct FavoritesTransport: OpenClawChatTransport {
    let profile: FavoritesProfile

    func loadModelFavorites(agentID: String?) async throws -> [String]? {
        try await ChatModelFavorites.read(agentID: agentID ?? "main") { try await self.profile.respond(to: $0) }
    }

    func updateModelFavorites(
        agentID: String?,
        change: @escaping ChatModelFavorites.Change) async throws -> [String]?
    {
        try await ChatModelFavorites.update(
            agentID: agentID ?? "main",
            using: { try await self.profile.respond(to: $0) },
            change: change)
    }

    func requestHistory(sessionKey: String) async throws -> OpenClawChatHistoryPayload {
        .init(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: nil)
    }

    func sendMessage(
        sessionKey _: String,
        message _: String,
        thinking _: String,
        idempotencyKey: String,
        attachments _: [OpenClawChatAttachmentPayload]) async throws -> OpenClawChatSendResponse
    {
        .init(runId: idempotencyKey, status: "started")
    }

    func requestHealth(timeoutMs _: Int) async throws -> Bool {
        true
    }

    func events() -> AsyncStream<OpenClawChatTransportEvent> {
        AsyncStream { $0.finish() }
    }
}

@MainActor
struct ChatModelFavoritesTests {
    @Test func `favorites come from the profile and changes are saved there`() async throws {
        let profile = FavoritesProfile([#"["anthropic/opus","openclaw"]"#, "openai/astra"])
        let (model, _) = try Self.model(profile)
        await model.loadModelFavorites()
        #expect(model.modelPickerFavorites == ["anthropic/opus", "openai/astra"])

        await profile.changeElsewhereBeforeNextWrite(to: ["openai/astra", "xai/grok"])
        model.toggleModelPinned("openai/sol")
        #expect(model.modelPickerFavorites.contains("openai/sol"))
        await model.modelFavoriteWrite?.value
        #expect(model.modelPickerFavorites == ["openai/astra", "xai/grok", "openai/sol"])
        #expect(await profile.saved == model.modelPickerFavorites)
    }

    @Test func `device favorites remain local until an explicit change to that model`() async throws {
        let profile = FavoritesProfile(["openai/astra"])
        let local = ["private/offline", "openai/astra"]
        let (model, store) = try Self.model(profile, onDevice: local)
        await model.loadModelFavorites()
        await model.loadModelFavorites()
        #expect(model.modelPickerFavorites == ["openai/astra", "private/offline"])
        #expect(await profile.saved == ["openai/astra"])
        #expect(await profile.writes == 0)
        #expect(store.favorites == local)

        model.toggleModelPinned("openai/sol")
        await model.modelFavoriteWrite?.value
        #expect(await profile.saved == ["openai/astra", "openai/sol"])
        #expect(store.favorites == local)
        model.toggleModelPinned("openai/astra")
        model.toggleModelPinned("openai/sol")
        await model.modelFavoriteWrite?.value
        await model.loadModelFavorites()
        #expect(model.modelPickerFavorites == ["private/offline"])
        #expect(store.favorites == ["private/offline"])
        #expect(await profile.saved == nil)

        await profile.set(mode: .noProfile)
        await model.loadModelFavorites()
        #expect(model.modelPickerFavorites == ["private/offline"])
        model.toggleModelPinned("private/offline")
        #expect(model.modelPickerFavorites.isEmpty)
        #expect(store.favorites.isEmpty)
    }

    @Test func `a failed read keeps the list and a failed save puts the star back`() async throws {
        let profile = FavoritesProfile(["openai/astra"])
        let (model, _) = try Self.model(profile)
        await model.loadModelFavorites()
        await profile.set(mode: .failing)
        await model.loadModelFavorites()
        #expect(model.modelPickerFavorites == ["openai/astra"])

        model.toggleModelPinned("openai/astra")
        #expect(model.modelPickerFavorites.isEmpty)
        await model.modelFavoriteWrite?.value
        #expect(model.modelPickerFavorites == ["openai/astra"])
        #expect(model.settingsChangeFailure != nil)
    }

    @Test func `without a profile favorites stay on this device`() async throws {
        let profile = FavoritesProfile(mode: .noProfile)
        let (model, store) = try Self.model(profile, onDevice: ["openai/astra"])
        await model.loadModelFavorites()
        model.toggleModelPinned("anthropic/opus")
        #expect(model.modelPickerFavorites == ["openai/astra", "anthropic/opus"])
        #expect(store.favorites == model.modelPickerFavorites)
        #expect(await profile.writes == 0)
    }

    private static func model(
        _ profile: FavoritesProfile,
        onDevice: [String] = []) throws -> (OpenClawChatViewModel, ChatModelPickerStore)
    {
        let defaults = try #require(UserDefaults(suiteName: "ChatModelFavoritesTests.\(UUID().uuidString)"))
        let store = ChatModelPickerStore(defaults: defaults)
        onDevice.forEach(store.toggleFavorite)
        let model = OpenClawChatViewModel(
            sessionKey: "main", transport: FavoritesTransport(profile: profile), modelPickerStore: store)
        return (model, store)
    }
}
