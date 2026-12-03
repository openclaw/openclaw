import SwiftUI
import UIKit

/// The step from a chat to the place the swipe-up shortcut opens in the same column (Sessions, Main chat,
/// Chat info, New chat). A still picture of the chat covers the screen while the destination is built
/// beneath it, so the column is never empty, however long that first build takes. Once the destination is
/// drawn, the picture lifts a little and fades out while the destination rises into place: a short
/// crossfade with no bounce. With Reduce Motion it is only the crossfade.
@MainActor @Observable
final class ChatEndPullHandoff {
    private(set) var lift: CGFloat = 0
    @ObservationIgnored private var isRunning = false
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var cover: UIView?
    @ObservationIgnored private var pendingReveal: (@MainActor () -> Void)?

    /// The chat moves up with the finger as it leaves; the destination comes up from below.
    static let exitLift: CGFloat = -8
    static let entryRise: CGFloat = 14
    static let crossfade: TimeInterval = 0.22

    /// `waitsForArrival` holds the crossfade until the destination calls `destinationArrived()`. A pushed
    /// page joins the window a few run loop turns after the push; anything else is drawn on the next one.
    func open(reduceMotion: Bool, waitsForArrival: Bool = false, _ open: @escaping @MainActor () -> Void) {
        guard !self.isRunning else { return }
        // Using the swipe once retires the preview in Settings > Chat.
        ChatEndPullShortcut.dismissPreview()
        self.isRunning = true
        self.generation += 1
        let generation = self.generation
        self.cover = Self.coverScreen()
        self.settle {
            open()
            self.lift = reduceMotion ? 0 : Self.entryRise
        }
        let reveal: @MainActor @Sendable () -> Void = { [weak self] in
            self?.reveal(generation: generation, reduceMotion: reduceMotion)
        }
        if waitsForArrival {
            self.pendingReveal = reveal
        } else {
            DispatchQueue.main.async { MainActor.assumeIsolated { reveal() } }
        }
        // If the destination never reports in (it was replaced mid-way), still show it.
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard let self, self.isRunning, self.generation == generation else { return }
            self.reveal(generation: generation, reduceMotion: reduceMotion)
        }
    }

    /// Called once the destination has been laid out in the window.
    func destinationArrived() {
        guard let reveal = self.pendingReveal else { return }
        self.pendingReveal = nil
        reveal()
    }

    private func reveal(generation: Int, reduceMotion: Bool) {
        guard self.generation == generation, self.isRunning else { return }
        self.pendingReveal = nil
        let cover = self.cover
        self.cover = nil
        if let layer = cover?.layer {
            // Core Animation directly: it runs on the render server and ignores UIKit's animation switch.
            let ease = CAMediaTimingFunction(name: .easeOut)
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 1
            fade.toValue = 0
            fade.duration = Self.crossfade
            fade.timingFunction = ease
            layer.opacity = 0
            layer.add(fade, forKey: "chatEndPullFade")
            if !reduceMotion {
                let move = CABasicAnimation(keyPath: "transform.translation.y")
                move.fromValue = 0
                move.toValue = Self.exitLift
                move.duration = Self.crossfade
                move.timingFunction = ease
                layer.setValue(Self.exitLift, forKeyPath: "transform.translation.y")
                layer.add(move, forKey: "chatEndPullLift")
            }
        }
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(Self.crossfade + 0.05))
            cover?.removeFromSuperview()
            if let self, self.generation == generation { self.isRunning = false }
        }
        withAnimation(.spring(duration: 0.28, bounce: 0)) {
            self.lift = 0
        }
    }

    /// A still picture of the app's window, laid over it.
    private static func coverScreen() -> UIView? {
        let window = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first { $0.isKeyWindow }
        guard let window, let picture = window.snapshotView(afterScreenUpdates: false) else { return nil }
        picture.frame = window.bounds
        picture.isUserInteractionEnabled = false
        picture.accessibilityElementsHidden = true
        window.addSubview(picture)
        return picture
    }

    private func settle(_ change: () -> Void) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction, change)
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

/// Tells the handoff when a pushed destination has been laid out in the window.
private struct ChatEndPullArrivalSignal: UIViewRepresentable {
    let arrived: @MainActor () -> Void

    func makeUIView(context _: Context) -> SignalView {
        let view = SignalView()
        view.arrived = self.arrived
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_: SignalView, context _: Context) {}

    final class SignalView: UIView {
        var arrived: (@MainActor () -> Void)?

        override func layoutSubviews() {
            super.layoutSubviews()
            guard self.window != nil, let arrived = self.arrived else { return }
            self.arrived = nil
            // After this pass is committed, so the page is on screen before the picture fades.
            DispatchQueue.main.async { MainActor.assumeIsolated { arrived() } }
        }
    }
}

private struct ChatEndPullArrival: ViewModifier {
    @Environment(ChatEndPullHandoff.self) private var handoff: ChatEndPullHandoff?

    func body(content: Content) -> some View {
        content.background {
            ChatEndPullArrivalSignal { [weak handoff] in handoff?.destinationArrived() }
                .accessibilityHidden(true)
        }
    }
}

extension View {
    func chatEndPullHandoffLift() -> some View {
        self.modifier(ChatEndPullHandoffLift())
    }

    /// For a destination the handoff waits for: reports once it is laid out in the window.
    func chatEndPullArrival() -> some View {
        self.modifier(ChatEndPullArrival())
    }
}
