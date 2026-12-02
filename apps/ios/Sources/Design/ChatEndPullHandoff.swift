import SwiftUI

/// The step from a chat to a place the swipe-up shortcut opens in place (Sessions, Main chat). The chat
/// lifts a little and fades, then the destination rises into place and fades in, about a quarter second
/// in all, with no bounce. With Reduce Motion both halves are a plain fade. Chat info and Switch connection
/// open a sheet, which already rises from the bottom, so they do not come through here.
@MainActor @Observable
final class ChatEndPullHandoff {
    private(set) var lift: CGFloat = 0
    private(set) var opacity: Double = 1
    @ObservationIgnored private var isRunning = false

    /// The chat moves up with the finger as it leaves; the destination comes up from below.
    static let exitLift: CGFloat = -8
    static let entryRise: CGFloat = 14

    func open(reduceMotion: Bool, _ open: @escaping @MainActor () -> Void) {
        guard !self.isRunning else { return }
        self.isRunning = true
        withAnimation(.easeIn(duration: 0.09)) {
            self.opacity = 0
            if !reduceMotion { self.lift = Self.exitLift }
        } completion: {
            // The swap happens while nothing shows, so the destination's own transitions stay out of it.
            var swap = Transaction()
            swap.disablesAnimations = true
            withTransaction(swap) {
                open()
                self.lift = reduceMotion ? 0 : Self.entryRise
            }
            withAnimation(reduceMotion ? .easeOut(duration: 0.16) : .spring(duration: 0.2, bounce: 0)) {
                self.lift = 0
                self.opacity = 1
            } completion: {
                self.isRunning = false
            }
        }
    }
}

/// Moves and fades the sidebar's detail column with the handoff. Only this modifier reads it,
/// so the frames of the handoff do not re-run the root view.
struct ChatEndPullHandoffEffect: ViewModifier {
    let handoff: ChatEndPullHandoff

    func body(content: Content) -> some View {
        content
            .offset(y: self.handoff.lift)
            .opacity(self.handoff.opacity)
    }
}
