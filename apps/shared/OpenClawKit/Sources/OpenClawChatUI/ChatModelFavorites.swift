import Foundation
import OpenClawKit
import OpenClawProtocol

public enum ChatModelFavorites {
    static let keyPrefix = "ui.modelFavorites:"
    public typealias Request = @Sendable (OpenClawChatGatewayRequest) async throws -> Data
    public typealias Change = @Sendable ([String]) -> [String]

    private enum Stored {
        case noProfile
        case entries([String]?)
    }

    public static func read(agentID: String, using request: Request) async throws -> [String]? {
        switch try await self.stored(agentID: agentID, using: request) {
        case .noProfile: nil
        case let .entries(entries): self.modelIDs(entries ?? [])
        }
    }

    public static func update(
        agentID: String,
        using request: Request,
        change: Change) async throws -> [String]?
    {
        struct Reply: Decodable { let status: String }
        let key = self.keyPrefix + agentID
        for attempt in 0...1 {
            guard case let .entries(stored) = try await self.stored(agentID: agentID, using: request)
            else { return nil }
            let current = self.modelIDs(stored ?? [])
            let next = change(current)
            guard next != current else { return current }
            let data = try await request(.init(
                method: "users.prefs.set",
                params: [
                    "entries": .init([key: next.isEmpty ? AnyCodable(NSNull()) : AnyCodable(next)]),
                    "expectedEntries": .init([key: stored.map { AnyCodable($0) } ?? AnyCodable(NSNull())]),
                ],
                defaultTimeoutMs: 8000))
            switch try JSONDecoder().decode(Reply.self, from: data).status {
            case "ok": return next
            case "no_durable_identity": return nil
            case "conflict" where attempt == 0: continue
            default: throw CocoaError(.fileWriteUnknown)
            }
        }
        throw CocoaError(.fileWriteUnknown)
    }

    private static func stored(agentID: String, using request: Request) async throws -> Stored {
        struct Reply: Decodable {
            let status: String
            let entries: [String: [String]]?
        }
        let key = self.keyPrefix + agentID
        let data = try await request(.init(
            method: "users.prefs.get", params: ["keys": .init([key])], defaultTimeoutMs: 8000))
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        if reply.status == "no_durable_identity" { return .noProfile }
        guard reply.status == "ok", let entries = reply.entries else { throw CocoaError(.coderReadCorrupt) }
        return .entries(entries[key])
    }

    private static func modelIDs(_ entries: [String]) -> [String] {
        var seen = Set<String>()
        return entries.map { entry in
            guard entry.hasPrefix("["), let parts = try? JSONSerialization.jsonObject(with: Data(entry.utf8)) as? [Any],
                  let id = parts.first as? String else { return entry }
            return id
        }.filter { seen.insert($0).inserted }
    }
}

extension OpenClawChatTransport {
    public func loadModelFavorites(agentID _: String?) async throws -> [String]? {
        nil
    }

    public func updateModelFavorites(
        agentID _: String?,
        change _: @escaping ChatModelFavorites.Change) async throws -> [String]?
    {
        nil
    }
}

extension OpenClawChatViewModel {
    func loadModelFavorites() async {
        let agentID = self.currentSessionSnapshot().deliveryAgentID
        let revision = self.modelFavoritesRevision
        guard self.modelFavoriteWrites == 0 else { return }
        do {
            let saved = try await self.transport.loadModelFavorites(agentID: agentID)
            guard self.showsFavorites(of: agentID), revision == self.modelFavoritesRevision else { return }
            self.modelFavoritesAgentID = .some(agentID)
            self.modelFavoritesAreShared = saved != nil
            let next = self.visibleFavorites(saved ?? [])
            if self.modelPickerFavorites != next { self.modelPickerFavorites = next }
        } catch {
            chatUILogger.error("model favorites read failed \(error.localizedDescription, privacy: .public)")
        }
    }

    private func visibleFavorites(_ profile: [String]) -> [String] {
        let shared = Set(profile)
        return profile + self.modelPickerStore.favorites.filter { !shared.contains($0) }
    }

    func handlePreferenceEvent(_ event: OpenClawChatTransportEvent) -> Task<Void, Never>? {
        guard case .modelFavoritesChanged = event else { return nil }
        return Task { [weak self] in await self?.loadModelFavorites() }
    }

    func loadModelFavoritesIfNeeded() {
        guard self.modelFavoritesAgentID != .some(self.currentSessionSnapshot().deliveryAgentID) else { return }
        Task { await self.loadModelFavorites() }
    }

    public func toggleModelPinned(_ selectionID: String) {
        guard self.modelFavoritesAreShared else {
            self.modelFavoritesRevision &+= 1
            self.modelPickerStore.toggleFavorite(selectionID)
            self.modelPickerFavorites = self.modelPickerStore.favorites
            return
        }
        let agentID = self.currentSessionSnapshot().deliveryAgentID
        let adds = !self.modelPickerFavorites.contains(selectionID)
        let previous = self.modelFavoriteWrite
        self.modelPickerFavorites = Self.favorites(self.modelPickerFavorites, setting: selectionID, to: adds)
        self.modelFavoritesRevision &+= 1
        self.modelFavoriteWrites += 1
        self.modelFavoriteWrite = Task {
            await previous?.value
            let saved: [String]? = if self.showsFavorites(of: agentID) {
                try? await self.transport.updateModelFavorites(agentID: agentID) {
                    Self.favorites($0, setting: selectionID, to: adds)
                }
            } else {
                nil
            }
            self.modelFavoritesRevision &+= 1
            self.modelFavoriteWrites -= 1
            guard self.showsFavorites(of: agentID) else {
                if !self.isTransportDetached { self.loadModelFavoritesIfNeeded() }
                return
            }
            if let saved {
                if !adds { self.modelPickerStore.removeFavorite(selectionID) }
                if self.modelFavoriteWrites == 0 { self.modelPickerFavorites = self.visibleFavorites(saved) }
                return
            }
            self.modelPickerFavorites = Self.favorites(self.modelPickerFavorites, setting: selectionID, to: !adds)
            self.reportSettingsChangeFailure(String(localized: "Couldn’t save favorites")) { [weak self] in
                guard let self, self.showsFavorites(of: agentID),
                      self.modelPickerFavorites.contains(selectionID) != adds else { return }
                self.toggleModelPinned(selectionID)
            }
        }
    }

    private func showsFavorites(of agentID: String?) -> Bool {
        !self.isTransportDetached && self.currentSessionSnapshot().deliveryAgentID == agentID
    }

    private nonisolated static func favorites(_ list: [String], setting id: String, to favorite: Bool) -> [String] {
        if favorite { return list.contains(id) ? list : list + [id] }
        return list.filter { $0 != id }
    }
}
