import Foundation

@MainActor
@Observable
final class SidebarFamilyExpansion {
    private static let key = "sidebar.expandedFamilies"
    private let defaults: UserDefaults
    private var expanded: [String: Set<String>]

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let stored = defaults.dictionary(forKey: Self.key) as? [String: [String]] ?? [:]
        self.expanded = stored.mapValues(Set.init)
    }

    static func scope(gatewayID: String?, profileID: String?) -> String {
        let gateway = gatewayID.flatMap(GatewayStableIdentifier.storageComponent) ?? ""
        let profile = profileID.flatMap(GatewayStableIdentifier.storageComponent) ?? ""
        return "\(gateway).\(profile)"
    }

    func parents(in scope: String) -> Set<String> {
        self.expanded[scope] ?? []
    }

    func toggle(_ parent: String, in scope: String) {
        var parents = self.parents(in: scope)
        if !parents.insert(parent).inserted { parents.remove(parent) }
        self.expanded[scope] = parents.isEmpty ? nil : parents
        self.defaults.set(self.expanded.mapValues { $0.sorted() }, forKey: Self.key)
    }
}
