import Foundation
import OpenClawKit
import UIKit

/// The Control UI theme the person chose (`themes.get`) and their typeface overrides (`ui.fontUi`,
/// `ui.fontChat`). iOS follows it; there is no separate iOS theme. The last selection is remembered so the
/// app opens in it before the Gateway answers.
struct ControlUIAppearanceSelection: Codable, Equatable {
    var themeID: String
    /// The theme definition JSON for imported and plugin themes; built-in palettes ship with the app.
    var definition: Data?
    var fontUI: String?
    var fontChat: String?

    static let storageKey = "appearance.controlUITheme"

    var appearance: OpenClawAppearance {
        let definition = self.definition.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        return OpenClawAppearance.resolve(
            themeID: self.themeID,
            definition: definition,
            fontUI: self.fontUI,
            fontChat: self.fontChat)
    }

    /// Reads `themes.get` and `users.prefs.get` results. Returns nil when the theme result is unreadable.
    static func decode(theme: Data, preferences: Data?) -> ControlUIAppearanceSelection? {
        guard let json = try? JSONSerialization.jsonObject(with: theme) as? [String: Any],
              let current = json["current"] as? [String: Any],
              let themeID = current["id"] as? String
        else { return nil }
        let definition = (json["definition"] as? [String: Any])
            .flatMap { try? JSONSerialization.data(withJSONObject: $0) }
        let preferenceJSON = preferences.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let entries = preferenceJSON?["status"] as? String == "ok" ? preferenceJSON?["entries"] as? [String: Any] : nil
        return ControlUIAppearanceSelection(
            themeID: themeID,
            definition: definition,
            fontUI: entries?["ui.fontUi"] as? String,
            fontChat: entries?["ui.fontChat"] as? String)
    }

    /// Preference keys whose change can alter the appearance.
    static func affects(preferenceKey key: String) -> Bool {
        ["ui.theme", "ui.fontUi", "ui.fontChat"].contains(key) || key.hasPrefix("ui.themeDefinition.")
    }
}

@MainActor
enum ControlUIAppearance {
    #if DEBUG
    /// `--openclaw-control-ui-theme <id>` shows a built-in theme without a Gateway, for screenshots and tests.
    static var launchArgumentThemeID: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--openclaw-control-ui-theme"),
              arguments.indices.contains(index + 1)
        else { return nil }
        return arguments[index + 1]
    }
    #endif

    static func restore(userDefaults: UserDefaults = .standard) {
        #if DEBUG
        if let themeID = self.launchArgumentThemeID {
            self.apply(ControlUIAppearanceSelection(themeID: themeID), userDefaults: nil)
            return
        }
        #endif
        guard let data = userDefaults.data(forKey: ControlUIAppearanceSelection.storageKey),
              let selection = try? JSONDecoder().decode(ControlUIAppearanceSelection.self, from: data)
        else { return }
        self.apply(selection, userDefaults: nil)
    }

    /// Applies a selection to the whole app and remembers it; nil `userDefaults` applies without saving.
    static func apply(_ selection: ControlUIAppearanceSelection, userDefaults: UserDefaults? = .standard) {
        #if DEBUG
        if self.launchArgumentThemeID != nil, userDefaults != nil { return }
        #endif
        if let userDefaults, let data = try? JSONEncoder().encode(selection) {
            userDefaults.set(data, forKey: ControlUIAppearanceSelection.storageKey)
        }
        let store = OpenClawAppearanceStore.shared
        let previousTypography = store.typography
        let appearance = selection.appearance
        guard store.apply(appearance), appearance.typography != previousTypography else { return }
        OpenClawType.refreshUIKitAppearance(in: UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows))
    }
}
