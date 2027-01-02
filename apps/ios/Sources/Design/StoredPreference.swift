import Foundation
import Observation
import SwiftUI

/// Reads one `UserDefaults` value and redraws its view only when that value changes.
/// `AppStorage` redraws on every defaults notification, including the ones UIKit and TextKit
/// post the first time a launch lays out text or a list.
@MainActor
@propertyWrapper
struct StoredPreference<Value: Equatable>: DynamicProperty {
    private let entry: StoredPreferences.Entry<Value>

    init(wrappedValue: Value, _ key: String) {
        self.entry = StoredPreferences.shared.entry(key, default: wrappedValue)
    }

    init(_ key: String) where Value: ExpressibleByNilLiteral {
        self.init(wrappedValue: nil, key)
    }

    var wrappedValue: Value {
        get { self.entry.value }
        nonmutating set { self.entry.set(newValue) }
    }
}

@MainActor
final class StoredPreferences {
    static let shared = StoredPreferences(.standard)

    @MainActor
    @Observable
    final class Entry<Value: Equatable> {
        fileprivate(set) var value: Value
        @ObservationIgnored private let read: () -> Value
        @ObservationIgnored private let write: (Value) -> Void

        fileprivate init(_ defaults: UserDefaults, key: String, default fallback: Value) {
            self.read = {
                guard let stored = defaults.object(forKey: key) else { return fallback }
                if let value = stored as? Value { return value }
                return defaults.bool(forKey: key) as? Value ?? fallback
            }
            self.write = { value in
                if case Optional<Any>.none = value as Any? {
                    defaults.removeObject(forKey: key)
                } else {
                    defaults.set(value, forKey: key)
                }
            }
            self.value = self.read()
        }

        fileprivate func set(_ value: Value) {
            self.write(value)
            self.refresh()
        }

        fileprivate func refresh() {
            let current = self.read()
            if current != self.value { self.value = current }
        }
    }

    private let defaults: UserDefaults
    private var entries: [String: (entry: AnyObject, refresh: () -> Void)] = [:]

    init(_ defaults: UserDefaults) {
        self.defaults = defaults
        NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification, object: nil, queue: nil)
        { [weak self] _ in
            if Thread.isMainThread {
                MainActor.assumeIsolated { self?.refresh() }
            } else {
                Task { @MainActor in self?.refresh() }
            }
        }
    }

    func entry<Value: Equatable>(_ key: String, default fallback: Value) -> Entry<Value> {
        if let entry = self.entries[key]?.entry as? Entry<Value> {
            entry.refresh()
            return entry
        }
        let entry = Entry(self.defaults, key: key, default: fallback)
        self.entries[key] = (entry, { entry.refresh() })
        return entry
    }

    private func refresh() {
        for entry in self.entries.values {
            entry.refresh()
        }
    }
}
