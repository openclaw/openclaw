import Foundation

/// WebKit reads these keys from `UserDefaults.standard` and falls back to
/// the system Smart Quotes / Smart Dashes settings when they are absent.
/// Registering `false` keeps typed punctuation literal, matching the native
/// composer; `register(defaults:)` never overrides an explicit
/// Substitutions-menu choice, which WebKit persists as a real value.
enum WebTypingDefaults {
    static let quoteSubstitutionKey = "WebAutomaticQuoteSubstitutionEnabled"
    static let dashSubstitutionKey = "WebAutomaticDashSubstitutionEnabled"

    static func register(defaults: UserDefaults = .standard) {
        defaults.register(defaults: [
            self.quoteSubstitutionKey: false,
            self.dashSubstitutionKey: false,
        ])
    }
}
