import KeyboardShortcuts

extension KeyboardShortcuts.Name {
    private static let quickChatName = AppProfile.current.name.map { "toggleQuickChat-\($0)" } ?? "toggleQuickChat"
    static let toggleQuickChat = Self(quickChatName, initial: .init(.space, modifiers: [.option]))

    @MainActor
    static var hasStoredQuickChatShortcut: Bool {
        KeyboardShortcuts.storedNames.contains { $0.rawValue == self.quickChatName }
    }
}
