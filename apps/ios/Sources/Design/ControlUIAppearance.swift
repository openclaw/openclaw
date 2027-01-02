import Foundation
import Observation
import OpenClawKit
import UIKit

/// The Control UI theme the person chose (`themes.get`), their accent (`ui.accent`) and their typeface overrides
/// (`ui.fontUi`, `ui.fontChat`). iOS follows it; there is no separate iOS theme. The last selection is remembered
/// with its Gateway so the app opens in it before that Gateway answers.
struct ControlUIAppearanceSelection: Codable, Equatable {
    var themeID = "claw"
    var themeName: String?
    /// The theme definition JSON for imported and plugin themes; built-in palettes ship with the app.
    var definition: Data?
    /// `#rrggbb`, or nil for the theme's own accent.
    var accent: String?
    var fontUI: String?
    var fontChat: String?

    /// A selection remembered by an earlier version has no name.
    var displayName: String {
        self.themeName ?? self.themeID.capitalized
    }

    func appearance(useThemeFonts: Bool = true) -> OpenClawAppearance {
        let definition = self.definition.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        return OpenClawAppearance.resolve(
            themeID: self.themeID,
            definition: definition,
            accent: self.accent,
            fontUI: self.fontUI,
            fontChat: self.fontChat,
            useThemeFonts: useThemeFonts)
    }

    /// Reads `themes.get` and `users.prefs.get` results. Without a theme result the `current` theme stays; an
    /// unreadable one returns nil. The accent follows the Control UI's order: the person's, then `gatewayAccent`,
    /// then the theme's.
    static func decode(
        theme: Data?,
        preferences: Data?,
        gatewayAccent: String? = nil,
        current: ControlUIAppearanceSelection = .init()) -> ControlUIAppearanceSelection?
    {
        var selection = current
        if let theme {
            guard let json = try? JSONSerialization.jsonObject(with: theme) as? [String: Any],
                  let themeID = (json["current"] as? [String: Any])?["id"] as? String
            else { return nil }
            selection.themeID = themeID
            selection.themeName = (json["theme"] as? [String: Any])?["name"] as? String
            selection.definition = (json["definition"] as? [String: Any])
                .flatMap { try? JSONSerialization.data(withJSONObject: $0, options: .sortedKeys) }
        }
        let preferenceJSON = preferences.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let entries = preferenceJSON?["status"] as? String == "ok" ? preferenceJSON?["entries"] as? [String: Any] : nil
        selection.accent = switch preferences.flatMap({ try? GatewayUserPreferences.decodeProfileAccent($0) }) {
        case let .color(hex): hex
        case .theme: nil
        case .inherited, nil: gatewayAccent
        }
        selection.fontUI = entries?["ui.fontUi"] as? String
        selection.fontChat = entries?["ui.fontChat"] as? String
        return selection
    }

    /// Preference keys whose change can alter the appearance.
    static func affects(preferenceKey key: String) -> Bool {
        ["ui.theme", "ui.accent", "ui.fontUi", "ui.fontChat"].contains(key) || key.hasPrefix("ui.themeDefinition.")
    }
}

@MainActor
@Observable
final class ControlUIAppearance {
    static let shared = ControlUIAppearance()

    private struct Saved: Codable, Equatable {
        let gatewayID: String
        let selection: ControlUIAppearanceSelection
    }

    private static let storageKey = "appearance.controlUITheme"
    private static let themeFontsKey = "appearance.useThemeFonts"

    var useThemeFonts: Bool {
        didSet {
            UserDefaults.standard.set(self.useThemeFonts, forKey: Self.themeFontsKey)
            self.draw()
        }
    }

    /// The person's choice, as their Gateway last reported it.
    private(set) var selection = ControlUIAppearanceSelection()
    /// A choice still being saved. The app draws it over `selection`, and never remembers it.
    var preview: ControlUIAppearanceSelection? {
        didSet { self.draw() }
    }

    /// The Gateway `selection` came from.
    @ObservationIgnored private var gatewayID: String?
    /// What is both stored and on screen; nil while a new Gateway has not answered.
    @ObservationIgnored private var applied: Saved?

    private init() {
        self.useThemeFonts = UserDefaults.standard.object(forKey: Self.themeFontsKey) as? Bool ?? true
    }

    #if DEBUG
    /// `--openclaw-control-ui-theme <id>`, with an optional `--openclaw-control-ui-accent <#rrggbb>`, shows a
    /// built-in theme without a Gateway, for screenshots and tests.
    private static let launchArgumentSelection: ControlUIAppearanceSelection? = {
        let arguments = ProcessInfo.processInfo.arguments
        func value(_ name: String) -> String? {
            guard let index = arguments.firstIndex(of: name), arguments.indices.contains(index + 1) else { return nil }
            return arguments[index + 1]
        }
        return value("--openclaw-control-ui-theme").map {
            ControlUIAppearanceSelection(themeID: $0, accent: value("--openclaw-control-ui-accent"))
        }
    }()
    #endif

    /// Runs before `OpenClawType.installUIKitAppearance()`, which sets the restored faces on UIKit controls.
    func restore(userDefaults: UserDefaults = .standard) {
        #if DEBUG
        if let selection = Self.launchArgumentSelection {
            self.show(selection, refreshesUIKit: false)
            return
        }
        #endif
        guard let data = userDefaults.data(forKey: Self.storageKey),
              let saved = try? JSONDecoder().decode(Saved.self, from: data)
        else { return }
        self.gatewayID = saved.gatewayID
        self.applied = saved
        self.show(saved.selection, refreshesUIKit: false)
    }

    /// Another Gateway starts from the app's own look, not the previous Gateway's theme.
    func prepare(for gatewayID: String) {
        guard !GatewayStableIdentifier.matches(self.gatewayID, gatewayID) else { return }
        #if DEBUG
        if Self.launchArgumentSelection != nil { return }
        #endif
        self.gatewayID = gatewayID
        self.applied = nil
        self.preview = nil
        self.show(ControlUIAppearanceSelection())
    }

    /// Applies a Gateway's selection to the whole app and remembers it.
    func apply(
        _ selection: ControlUIAppearanceSelection,
        from gatewayID: String,
        userDefaults: UserDefaults = .standard)
    {
        #if DEBUG
        if Self.launchArgumentSelection != nil { return }
        #endif
        let next = Saved(gatewayID: gatewayID, selection: selection)
        guard next != self.applied else { return }
        self.gatewayID = gatewayID
        self.applied = next
        if let data = try? JSONEncoder().encode(next) {
            userDefaults.set(data, forKey: Self.storageKey)
        }
        self.show(selection)
    }

    private func show(_ selection: ControlUIAppearanceSelection, refreshesUIKit: Bool = true) {
        self.selection = selection
        self.draw(refreshesUIKit: refreshesUIKit)
    }

    private func draw(refreshesUIKit: Bool = true) {
        let store = OpenClawAppearanceStore.shared
        let previousTypography = store.typography
        let appearance = (self.preview ?? self.selection).appearance(useThemeFonts: self.useThemeFonts)
        guard store.apply(appearance), refreshesUIKit, appearance.typography != previousTypography else { return }
        OpenClawType.refreshUIKitAppearance(in: UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows))
    }
}
