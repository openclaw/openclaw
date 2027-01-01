import Foundation
import Observation

struct IOSPluginPage: Identifiable, Equatable {
    struct ID: Codable, Hashable {
        let plugin: String
        let navigation: String
    }

    let id: ID
    let pageID: String
    let label: String
    let params: [String: String]

    var queryItems: [URLQueryItem] {
        [URLQueryItem(name: "plugin", value: self.id.plugin), URLQueryItem(name: "id", value: self.pageID)] +
            self.params.keys.sorted().map { URLQueryItem(name: "p." + $0, value: self.params[$0]) }
    }

    static func decode(_ body: Any?) -> [Self]? {
        guard let rows = body as? [[String: Any]], rows.count <= 100 else { return nil }
        var seen = Set<ID>()
        return rows.compactMap { row in
            guard let plugin = row["pluginId"] as? String,
                  let navigation = row["navigationId"] as? String,
                  let page = row["pageId"] as? String,
                  let label = row["label"] as? String,
                  [plugin, navigation, page, label].allSatisfy({
                      $0.utf8.count <= 256 && !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                          $0.rangeOfCharacter(from: .controlCharacters) == nil
                  }),
                  let params = row["params"] as? [String: String], params.count <= 16,
                  params.allSatisfy({ $0.key.utf8.count <= 64 && $0.value.utf8.count <= 512 })
            else { return nil }
            let id = ID(plugin: plugin, navigation: navigation)
            guard seen.insert(id).inserted else { return nil }
            return Self(id: id, pageID: page, label: label, params: params)
        }
    }
}

@MainActor
@Observable
final class IOSPluginPages {
    struct Scope: Hashable {
        let gateway: String
        let profile: String
        let generation: UInt64

        var storageKey: String {
            "sidebar.pluginPages.\(self.gateway.utf8.count):\(self.gateway):\(self.profile)"
        }
    }

    private var scope: Scope?
    private var pages: [IOSPluginPage] = []

    func snapshot(for scope: Scope) -> [IOSPluginPage]? {
        self.scope == scope ? self.pages : nil
    }

    func publish(_ pages: [IOSPluginPage], for scope: Scope) {
        self.scope = scope
        self.pages = pages
    }

    func invalidate() {
        self.scope = nil
        self.pages = []
    }

    static func pins(from data: Data) -> [IOSPluginPage.ID] {
        (try? JSONDecoder().decode([IOSPluginPage.ID].self, from: data)) ?? []
    }

    static func toggling(_ id: IOSPluginPage.ID, in data: Data) -> Data {
        var pins = self.pins(from: data)
        if pins.contains(id) {
            pins.removeAll { $0 == id }
        } else {
            pins.append(id)
        }
        return (try? JSONEncoder().encode(pins)) ?? data
    }
}
