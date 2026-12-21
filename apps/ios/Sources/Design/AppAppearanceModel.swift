import Foundation
import Observation
import OpenClawChatUI
import OpenClawKit
import SwiftUI

@MainActor
@Observable
final class AppAppearanceModel {
    enum Key: String, Codable, CaseIterable { case family = "ui.theme", mode = "ui.themeMode", accent = "ui.accent" }
    struct Scope: Codable, Equatable {
        let gatewayID: String
        let profileID: String

        static func == (lhs: Self, rhs: Self) -> Bool {
            GatewayStableIdentifier.matches(lhs.gatewayID, rhs.gatewayID) &&
                lhs.profileID.utf8.elementsEqual(rhs.profileID.utf8)
        }
    }

    struct Pending: Codable, Equatable {
        let scope: Scope
        let key: Key
        let value: String?
        let id: UUID
    }

    private(set) var preference: AppAppearancePreference
    private(set) var family: AppThemeFamily
    /// Profile wire value: nil inherits the Gateway default, while “theme” suppresses it.
    private(set) var accentPreference: String?
    var gatewayAccentHex: String?
    private(set) var editScope: Scope?
    private(set) var pending: [Pending]
    private var localOnly: Set<Key>
    private(set) var revisions: [Key: UInt64] = [:]
    private let defaults: UserDefaults

    init(userDefaults: UserDefaults = .standard) {
        self.defaults = userDefaults
        let savedMode = userDefaults.string(forKey: AppAppearancePreference.storageKey)
            .flatMap(AppAppearancePreference.init(rawValue:))
        self.preference = AppAppearancePreference.launchArgumentPreference ?? savedMode ?? .system
        self.family = userDefaults.string(forKey: "appearance.themeFamily")
            .flatMap(AppThemeFamily.init(rawValue:)) ?? .claw
        self.accentPreference = Self.normalizedAccentPreference(userDefaults.string(forKey: "appearance.accentHex"))
        self.pending = userDefaults.data(forKey: "appearance.pendingPreferences")
            .flatMap { try? PropertyListDecoder().decode([Pending].self, from: $0) } ?? []
        self
            .localOnly = Set((userDefaults.stringArray(forKey: "appearance.localOnlyKeys") ?? [])
                .compactMap(Key.init(rawValue:)))
        // Preserve the device-only appearance chosen before profile synchronization existed.
        if !userDefaults.bool(forKey: "appearance.syncInitialized") {
            if savedMode != nil { self.localOnly.insert(.mode) }
            userDefaults.set(true, forKey: "appearance.syncInitialized")
            self.persistSyncState()
        }
        if AppAppearancePreference.launchArgumentPreference != nil {
            self.select(self.preference)
        }
    }

    var appearance: OpenClawNativeAppearance? {
        // The default uses the current native surface and control colors, not the Android palette.
        guard self.family != .claw || self.effectiveAccentHex != nil else { return nil }
        return OpenClawNativeAppearance(
            themeID: self.family.rawValue,
            light: self.palette(dark: false),
            dark: self.palette(dark: true))
    }

    private var effectiveAccentHex: String? {
        GatewayUserPreferences.gatewayAccentHex(preference: self.accentPreference, seamColor: self.gatewayAccentHex)
    }

    func palette(dark: Bool) -> OpenClawNativePalette {
        let palette = self.family.palette(dark: dark, accentHex: self.effectiveAccentHex)
        guard self.family == .claw else { return palette }
        // An accent choice is not a request to change the default canvas, text or surface hierarchy.
        let accents: Set<OpenClawNativePalette.Token> = [.accent, .accentSoft, .accentBorder, .primary, .primaryText]
        return OpenClawNativePalette(colors: palette.colors.filter { accents.contains($0.key) })
    }

    func select(_ preference: AppAppearancePreference, userDefaults: UserDefaults? = nil) {
        self.edit(.mode, value: preference.rawValue, defaults: userDefaults)
    }

    func selectFamily(_ family: AppThemeFamily) {
        self.edit(.family, value: family.rawValue)
    }

    func selectAccent(_ preference: String?) {
        self.edit(.accent, value: Self.normalizedAccentPreference(preference))
    }

    private static func normalizedAccentPreference(_ value: String?) -> String? {
        value == "theme" ? value : GatewayUserPreferences.normalizedAccentHex(value)
    }

    private func edit(_ key: Key, value: String?, defaults: UserDefaults? = nil) {
        if let scope = self.editScope {
            self.pending.removeAll { $0.scope == scope && $0.key == key }
            self.pending.append(Pending(scope: scope, key: key, value: value, id: UUID()))
            self.localOnly.remove(key)
        } else {
            // Profile-less/read-only edits stay local; they never retire another profile's queue.
            self.localOnly.insert(key)
        }
        self.revisions[key, default: 0] &+= 1
        self.apply(key, value: value, defaults: defaults ?? self.defaults)
        self.persistSyncState()
    }

    func prepareSync(scope: Scope?) {
        self.editScope = scope
        guard let scope else { return }
        for entry in self.pending where entry.scope == scope && !self.localOnly.contains(entry.key) {
            self.apply(entry.key, value: entry.value, defaults: self.defaults)
        }
    }

    func connectionChanged(gatewayID: String?, connected: Bool) {
        if connected || !GatewayStableIdentifier.matches(self.editScope?.gatewayID, gatewayID) {
            self.editScope = nil
            self.gatewayAccentHex = nil
        }
    }

    func complete(_ entry: Pending) {
        guard self.pending.contains(entry) else { return }
        // A read that started before this acknowledgement may still hold the previous server value.
        self.revisions[entry.key, default: 0] &+= 1
        if !self.localOnly.contains(entry.key), self.editScope == entry.scope {
            self.apply(entry.key, value: entry.value, defaults: self.defaults)
        }
        self.pending.removeAll { $0.id == entry.id }
        self.persistSyncState()
    }

    func applyRemote(_ values: [Key: String?], revisions: [Key: UInt64], protected: Set<Key>) {
        for key in Key.allCases where !self.localOnly.contains(key) && !protected.contains(key) &&
            self.revisions[key, default: 0] == revisions[key, default: 0]
        {
            self.apply(key, value: values[key].flatMap(\.self), defaults: self.defaults)
        }
    }

    private func apply(_ key: Key, value: String?, defaults: UserDefaults) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            switch key {
            case .mode:
                self.preference = value.flatMap(AppAppearancePreference.init(rawValue:)) ?? .system
                defaults.set(self.preference.rawValue, forKey: AppAppearancePreference.storageKey)
            case .family:
                self.family = value.flatMap(AppThemeFamily.init(rawValue:)) ?? .claw
                defaults.set(self.family.rawValue, forKey: "appearance.themeFamily")
            case .accent:
                self.accentPreference = Self.normalizedAccentPreference(value)
                defaults.set(self.accentPreference, forKey: "appearance.accentHex")
            }
        }
    }

    private func persistSyncState() {
        self.defaults.set(try? PropertyListEncoder().encode(self.pending), forKey: "appearance.pendingPreferences")
        self.defaults.set(self.localOnly.map(\.rawValue).sorted(), forKey: "appearance.localOnlyKeys")
    }
}
