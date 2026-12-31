import SwiftUI

extension View {
    func loadOnce(
        id: some Equatable,
        isLoaded: @escaping @MainActor () -> Bool,
        reset: @escaping @MainActor () -> Void,
        load: @escaping @MainActor () async -> Void) -> some View
    {
        self.modifier(LoadOnce(id: id, isLoaded: isLoaded, reset: reset, load: load))
    }
}

private struct LoadOnce<ID: Equatable>: ViewModifier {
    let id: ID
    let isLoaded: @MainActor () -> Bool
    let reset: @MainActor () -> Void
    let load: @MainActor () async -> Void
    @State private var startedID: ID?

    func body(content: Content) -> some View {
        content.task(id: self.id) {
            guard self.startedID != self.id || !self.isLoaded() else { return }
            if self.startedID != self.id { self.reset() }
            self.startedID = self.id
            await self.load()
        }
    }
}
