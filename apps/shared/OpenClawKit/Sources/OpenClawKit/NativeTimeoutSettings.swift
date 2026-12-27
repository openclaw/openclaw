#if os(iOS) || os(watchOS)
import Foundation
import SwiftUI

public struct NativeTimeoutSettings: View {
    @State private var key = ""
    @State private var milliseconds = ""
    @State private var saved: [String: Int] = [:]
    private let font: Font
    private let defaults: UserDefaults

    public init(font: Font) {
        self.font = font
        self.defaults = NativeTimeouts.localPreferences
    }

    private var name: String {
        self.key.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var duration: Int? {
        guard let value = Int32(self.milliseconds), value > 0 else { return nil }
        return Int(value)
    }

    public var body: some View {
        Form {
            Section {
                TextField("Timeout key", text: self.$key)
                    .font(self.font)
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    #endif
                TextField("Milliseconds", text: self.$milliseconds)
                    .font(self.font)
                    #if os(iOS)
                    .keyboardType(.numberPad)
                    #endif
                Button("Save") { self.save(self.duration) }
                    .font(self.font)
                    .disabled(self.name.isEmpty || self.duration == nil)
                Button("Use default") { self.save(nil) }
                    .font(self.font)
                    .disabled(self.saved[self.name] == nil)
            }
            if !self.saved.isEmpty {
                Section("Overrides") {
                    ForEach(self.saved.keys.sorted(), id: \.self) { name in
                        Button {
                            self.key = name
                            self.milliseconds = self.saved[name].map(String.init) ?? ""
                        } label: {
                            LabeledContent {
                                Text(verbatim: self.saved[name].map(String.init) ?? "")
                                    .font(self.font)
                            } label: {
                                Text(verbatim: name).font(self.font)
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Operation timeouts")
        .onAppear { self.load() }
    }

    private func load() {
        self.saved = self.defaults.dictionary(forKey: "timeouts")?.compactMapValues { $0 as? Int } ?? [:]
    }

    private func save(_ duration: Int?) {
        guard !self.name.isEmpty else { return }
        var values = self.defaults.dictionary(forKey: "timeouts") ?? [:]
        if let duration { values[self.name] = duration } else { values.removeValue(forKey: self.name) }
        self.defaults.set(values, forKey: "timeouts")
        self.load()
        self.key = ""
        self.milliseconds = ""
    }
}
#endif
