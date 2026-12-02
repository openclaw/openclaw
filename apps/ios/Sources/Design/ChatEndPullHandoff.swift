import SwiftUI

/// The step from a chat to a place the swipe-up shortcut opens in the same column (Sessions, Main chat,
/// Chat info). The chat lifts a little and fades, then the destination rises into place and fades in,
/// about a quarter second in all, with no bounce. With Reduce Motion both halves are a plain fade.
/// Switch connection opens a sheet, which already rises from the bottom, so it does not come through here.
@MainActor @Observable
final class ChatEndPullHandoff {
    private(set) var lift: CGFloat = 0
    private(set) var opacity: Double = 1
    @ObservationIgnored private var isRunning = false
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var pendingOpen: (@MainActor () -> Void)?

    /// The chat moves up with the finger as it leaves; the destination comes up from below.
    static let exitLift: CGFloat = -8
    static let entryRise: CGFloat = 14

    func open(reduceMotion: Bool, _ open: @escaping @MainActor () -> Void) {
        guard !self.isRunning else { return }
        self.isRunning = true
        self.generation += 1
        let generation = self.generation
        self.pendingOpen = open
        // The finger was already moving up, so the chat leaves at speed instead of easing in.
        withAnimation(.easeOut(duration: 0.1)) {
            self.opacity = 0
            if !reduceMotion { self.lift = Self.exitLift }
        } completion: {
            guard self.generation == generation, let open = self.pendingOpen else { return }
            self.pendingOpen = nil
            // The swap happens while nothing shows, so the destination's own transitions stay out of it.
            self.settle {
                open()
                self.lift = reduceMotion ? 0 : Self.entryRise
            }
            // The rise starts from the lowered pose only once that pose has been drawn.
            DispatchQueue.main.async {
                guard self.generation == generation else { return }
                withAnimation(reduceMotion ? .easeOut(duration: 0.16) : .spring(duration: 0.2, bounce: 0)) {
                    self.lift = 0
                    self.opacity = 1
                } completion: {
                    if self.generation == generation { self.isRunning = false }
                }
            }
        }
        // If a completion never arrives (the view was rebuilt mid-way), still open and show the column.
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(700))
            guard let self, self.isRunning, self.generation == generation else { return }
            self.generation += 1
            let open = self.pendingOpen
            self.pendingOpen = nil
            self.settle {
                open?()
                self.lift = 0
                self.opacity = 1
            }
            self.isRunning = false
        }
    }

    private func settle(_ change: () -> Void) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction, change)
    }
}

/// Fades the sidebar's detail column, bars included, with the handoff. Only this modifier reads the
/// handoff's opacity, so its frames do not re-run the root view.
struct ChatEndPullHandoffFade: ViewModifier {
    let handoff: ChatEndPullHandoff

    func body(content: Content) -> some View {
        content.opacity(self.handoff.opacity)
    }
}

/// Moves a screen inside the detail column's navigation stack with the handoff. It sits on each screen
/// the handoff can show (the column's root and the chat's info page), because an offset on the stack
/// itself does not move what the stack draws.
struct ChatEndPullHandoffLift: ViewModifier {
    @Environment(ChatEndPullHandoff.self) private var handoff: ChatEndPullHandoff?

    func body(content: Content) -> some View {
        content.offset(y: self.handoff?.lift ?? 0)
    }
}

extension View {
    func chatEndPullHandoffLift() -> some View {
        self.modifier(ChatEndPullHandoffLift())
    }
}
