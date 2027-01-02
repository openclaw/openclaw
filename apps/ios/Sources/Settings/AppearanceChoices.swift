import Foundation
import Observation
import OpenClawKit

/// The themes and accents a person can choose, and saving their choice on the Gateway so the Control UI changes with
/// it. The app draws a choice while it saves, but what counts as chosen always comes from `ControlUIAppearance`, which
/// follows what the Gateway has saved.
@MainActor
@Observable
final class AppearanceChoices {
    struct Theme: Identifiable {
        let id: String
        let name: String
        /// The theme without any accent of the person's own; nil until an imported or plugin theme's colors arrive.
        var appearance: OpenClawAppearance?
        var definition: Data?
        var isLoading = false
    }

    enum Access {
        case full
        case readOnly
        case offline
        case outdatedGateway
        case unreadable
    }

    enum Change: Hashable {
        case theme(String)
        /// `#rrggbb`, or nil for the theme's own accent.
        case accent(String?)

        var isTheme: Bool {
            switch self {
            case .theme: true
            case .accent: false
            }
        }
    }

    enum Status {
        case selected
        case saving
    }

    /// The Control UI's presets (`ui/src/pages/config/view-appearance.tsx`).
    static let accentPresets: [(name: LocalizedStringResource, hex: String)] = [
        ("Red", "#ff5c5c"),
        ("Coral", "#ff8066"),
        ("Amber", "#f5b942"),
        ("Mint", "#52c99a"),
        ("Teal", "#35b9b0"),
        ("Blue", "#5b9cf6"),
        ("Violet", "#a78bfa"),
        ("Pink", "#f472b6"),
        ("Slate", "#8795a8"),
    ]

    private var catalog: [Theme] = []
    /// Nil until the first load ends.
    private(set) var access: Access?
    /// Stays available for this visit, so trying a preset does not lose the person's own color.
    private(set) var customAccent: String?
    private var pending: Change?
    private var unsaved: Change?
    /// Shared by every visit to the screen, because a save outlives the visit it started in.
    private static var saves = 0
    private static var saveTask: Task<Void, Never>?

    private struct ThemeList: Decodable {
        struct Current: Decodable {
            let scope: String
        }

        struct Entry: Decodable {
            let id: String
            let name: String
            let source: String
        }

        let current: Current
        let themes: [Entry]
    }

    var themes: [Theme] {
        let active = self.selection
        guard !self.catalog.isEmpty else {
            return [Self.activeTheme(active, name: active.displayName)]
        }
        guard let index = self.catalog.firstIndex(where: { $0.id == active.themeID }),
              active.definition != nil, self.catalog[index].definition != active.definition else { return self.catalog }
        var result = self.catalog
        result[index] = Self.activeTheme(active, name: self.catalog[index].name)
        return result
    }

    private static func activeTheme(_ selection: ControlUIAppearanceSelection, name: String) -> Theme {
        let id = selection.themeID
        if OpenClawThemePalette.builtins[id] != nil {
            return Theme(id: id, name: name, appearance: self.appearance(id))
        }
        guard let data = selection.definition,
              let tokens = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              OpenClawThemePalette.custom(definition: tokens) != nil else { return Theme(id: id, name: name) }
        return Theme(id: id, name: name, appearance: self.appearance(id, definition: data), definition: data)
    }

    var selection: ControlUIAppearanceSelection {
        ControlUIAppearance.shared.selection
    }

    /// What the app is drawing: the choice being saved, or else the chosen one.
    var shown: ControlUIAppearanceSelection {
        ControlUIAppearance.shared.preview ?? self.selection
    }

    func sample(for theme: Theme) -> OpenClawAppearance? {
        guard var sample = theme.appearance else { return nil }
        let useThemeFonts = ControlUIAppearance.shared.useThemeFonts
        if theme.id == self.shown.themeID {
            var selection = self.shown
            selection.definition = theme.definition
            return selection.appearance(useThemeFonts: useThemeFonts)
        }
        if !useThemeFonts { sample.typography = .native }
        return sample
    }

    /// The shown theme's own colors, which the app is not drawing while another accent is chosen.
    var shownPalette: OpenClawThemePalette {
        self.themes.first { $0.id == self.shown.themeID }?.appearance?.palette ?? .native
    }

    /// The last choice that did not save. A Gateway that answers too late may still have saved it.
    var failed: Change? {
        self.unsaved.flatMap { self.isSelected($0) ? nil : $0 }
    }

    func isSelected(_ change: Change) -> Bool {
        switch change {
        case let .theme(id): self.selection.themeID == id
        case let .accent(hex): self.selection.accent == hex
        }
    }

    func status(of change: Change) -> Status? {
        if self.pending == change { return .saving }
        return self.isSelected(change) ? .selected : nil
    }

    func rememberCustomAccent() {
        guard let accent = self.shown.accent, !Self.accentPresets.contains(where: { $0.hex == accent })
        else { return }
        self.customAccent = accent
    }

    func load(from appModel: NodeAppModel) async {
        let gateway = appModel.operatorSession
        guard appModel.isOperatorGatewayConnected, let route = await gateway.currentRoute() else {
            self.access = .offline
            return
        }
        guard await gateway.supportsServerMethod("themes.set", ifCurrentRoute: route) != false else {
            self.access = .outdatedGateway
            return
        }
        let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: route) ?? []
        let list: ThemeList
        do {
            list = try await gateway.request(
                method: "themes.list", params: [:], ifCurrentRoute: route, as: ThemeList.self)
        } catch {
            if !Task.isCancelled { self.access = .unreadable }
            return
        }
        guard !Task.isCancelled else { return }
        self.catalog = list.themes.map { entry in
            let builtin = entry.source == "builtin"
            return Theme(
                id: entry.id,
                name: entry.name,
                appearance: builtin ? Self.appearance(entry.id) : nil,
                isLoading: !builtin)
        }
        // Without a profile there is nobody to save the choice for.
        let canWrite = !scopes.isDisjoint(with: ["operator.write", "operator.admin"])
        self.access = canWrite && list.current.scope == "profile" ? .full : .readOnly
        for entry in list.themes where entry.source != "builtin" {
            let data = try? await gateway.request(
                method: "themes.get", params: ["id": AnyCodable(entry.id)], ifCurrentRoute: route)
            guard !Task.isCancelled else { return }
            guard let index = self.catalog.firstIndex(where: { $0.id == entry.id }) else { continue }
            self.catalog[index].isLoading = false
            guard let data else { continue }
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            guard let tokens = json?["definition"] as? [String: Any],
                  OpenClawThemePalette.custom(definition: tokens) != nil,
                  let definition = try? JSONSerialization.data(withJSONObject: tokens, options: .sortedKeys)
            else {
                self.catalog[index].appearance = nil
                self.catalog[index].definition = nil
                continue
            }
            self.catalog[index].appearance = Self.appearance(entry.id, definition: definition)
            self.catalog[index].definition = definition
        }
    }

    /// Draws the choice right away and saves in the order of the taps. The mark moves once the Gateway has the
    /// choice; if it refuses, the app goes back to the one it has.
    @discardableResult
    func save(_ change: Change, to appModel: NodeAppModel) -> Task<Void, Never> {
        self.unsaved = nil
        if self.isCurrentTheme(change) { return Self.saveTask ?? Task {} }
        self.pending = change
        Self.saves += 1
        let save = Self.saves
        self.preview(change)
        let previous = Self.saveTask
        let task = Task {
            // The Gateway connected at the tap gets the choice, or nobody does.
            let gateway = appModel.operatorSession
            let route = await gateway.currentRoute()
            await previous?.value
            let saved = await Self.write(change, to: gateway, route: route)
            await appModel.refreshControlUIAppearance()
            if !saved {
                self.unsaved = change
            } else if change.isTheme == self.unsaved?.isTheme {
                self.unsaved = nil
            }
            guard save == Self.saves else { return }
            self.pending = nil
            ControlUIAppearance.shared.preview = nil
        }
        Self.saveTask = task
        return task
    }

    /// Saving the theme already in use would clear the accent and typefaces chosen over it.
    private func isCurrentTheme(_ change: Change) -> Bool {
        guard case let .theme(id) = change else { return false }
        if case let .theme(pendingID) = self.pending { return pendingID == id }
        return self.shown.themeID == id
    }

    private func preview(_ change: Change) {
        var preview = self.shown
        switch change {
        case let .theme(id):
            // Without its colors there is nothing to draw yet.
            guard let theme = self.themes.first(where: { $0.id == id }), theme.appearance != nil else { return }
            preview = ControlUIAppearanceSelection(
                themeID: id, themeName: theme.name, definition: theme.definition)
        case let .accent(hex):
            preview.accent = hex
        }
        ControlUIAppearance.shared.preview = preview
    }

    private static func write(
        _ change: Change,
        to gateway: GatewayNodeSession,
        route: GatewayNodeSessionRoute?) async -> Bool
    {
        guard let route else { return false }
        do {
            switch change {
            case let .theme(id):
                // A new theme starts from its own accent and typefaces, as in the Control UI.
                let appearance: [String: AnyCodable] = [
                    "accent": AnyCodable("theme"),
                    "fontUi": AnyCodable(NSNull()),
                    "fontChat": AnyCodable(NSNull()),
                ]
                _ = try await gateway.request(
                    method: "themes.set",
                    params: ["id": AnyCodable(id), "appearance": AnyCodable(appearance)],
                    ifCurrentRoute: route)
                return true
            case let .accent(hex):
                struct Result: Decodable { let status: String }
                let result = try await gateway.request(
                    method: "users.prefs.set",
                    params: ["entries": AnyCodable(["ui.accent": AnyCodable(hex ?? "theme")])],
                    ifCurrentRoute: route,
                    as: Result.self)
                return result.status == "ok"
            }
        } catch {
            return false
        }
    }

    private static func appearance(_ themeID: String, definition: Data? = nil) -> OpenClawAppearance {
        ControlUIAppearanceSelection(themeID: themeID, definition: definition).appearance()
    }
}
