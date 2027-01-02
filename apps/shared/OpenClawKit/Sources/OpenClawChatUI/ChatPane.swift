import SwiftUI

/// The pane a host shows the chat in, beside a sidebar that opens and closes.
@Observable
public final class OpenClawChatPane {
    /// The sidebar takes `sidebarWidth` from the pane's leading edge.
    public var isInset: Bool
    /// Zero while the host does not slide the chat.
    public var sidebarWidth: CGFloat = 0
    /// Matches the host's slide.
    public var animation: Animation?
    /// Panels that float over the chat or open beside it. The host resizes the chat until they are gone, because
    /// a slide would carry them along.
    @ObservationIgnored var floatingPanels = 0
    /// Lets the host end a slide that is under way when a panel opens.
    @ObservationIgnored public var onFloatingPanel: (() -> Void)?
    /// The host ended the latest slide early, so what follows it is already in place.
    public var isSlideCut = false

    /// Chats in the pane that show their messages. Other pages, and the placeholder of a chat whose history is
    /// still loading, have no marks for the host to slide by.
    @ObservationIgnored var chats = 0

    /// Whether the host can slide what the pane shows now.
    public var canSlide: Bool {
        self.chats > 0 && self.floatingPanels == 0
    }

    public init(isInset: Bool) {
        self.isInset = isInset
    }
}

extension EnvironmentValues {
    @Entry public var openClawChatPane: OpenClawChatPane?
}

#if os(iOS)
import UIKit

/// Marks the parts of the chat that a host's slide treats differently from the page.
public final class OpenClawChatPaneAnchor: UIView {
    public enum Part {
        /// Spans the messages' column, whose margins depend on the pane's width.
        case column
        /// A row on the column's trailing edge: the person's own message.
        case ownMessage
        /// A row in the middle of the column.
        case centeredRow
        /// Something that floats in the middle of the pane, outside the messages.
        case centered
        /// The floating header or the composer, which stays in place and stretches from its leading edge.
        case bar
    }

    public let part: Part

    init(part: Part) {
        self.part = part
        super.init(frame: .zero)
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) {
        fatalError("init(coder:) is not supported")
    }
}

struct ChatPaneAnchor: UIViewRepresentable {
    let part: OpenClawChatPaneAnchor.Part

    func makeUIView(context _: Context) -> OpenClawChatPaneAnchor {
        let anchor = OpenClawChatPaneAnchor(part: self.part)
        anchor.isUserInteractionEnabled = false
        anchor.accessibilityElementsHidden = true
        return anchor
    }

    func updateUIView(_: OpenClawChatPaneAnchor, context _: Context) {}
}

struct ChatSlidingPage: ViewModifier {
    @Environment(\.openClawChatPane) private var pane
    @State private var registeredPane: OpenClawChatPane?

    func body(content: Content) -> some View {
        content
            .onAppear { self.syncRegistration() }
            .onChange(of: self.pane.map(ObjectIdentifier.init)) { _, _ in self.syncRegistration() }
            .onDisappear {
                self.registeredPane?.chats -= 1
                self.registeredPane = nil
            }
    }

    private func syncRegistration() {
        guard self.registeredPane !== self.pane else { return }
        self.registeredPane?.chats -= 1
        self.registeredPane = self.pane
        self.registeredPane?.chats += 1
    }
}

struct ChatFloatingPanel: ViewModifier {
    @Environment(\.openClawChatPane) private var pane
    @State private var registeredPane: OpenClawChatPane?

    func body(content: Content) -> some View {
        content
            .onAppear { self.syncRegistration() }
            .onChange(of: self.pane.map(ObjectIdentifier.init)) { _, _ in self.syncRegistration() }
            .onDisappear {
                self.registeredPane?.floatingPanels -= 1
                self.registeredPane = nil
            }
    }

    private func syncRegistration() {
        guard self.registeredPane !== self.pane else { return }
        self.registeredPane?.floatingPanels -= 1
        self.registeredPane = self.pane
        self.registeredPane?.floatingPanels += 1
        self.registeredPane?.onFloatingPanel?()
    }
}

extension View {
    /// Keeps the host from sliding the chat while this panel is on screen.
    public func chatPanePanel() -> some View {
        self.modifier(ChatFloatingPanel())
    }

    /// Starts something in the middle of the pane from where it was when the chat slides.
    func chatPaneCentered() -> some View {
        self.modifier(ChatPaneCentered())
    }

    /// Stretches or shrinks the floating header or the composer from its leading edge while the chat slides. The
    /// pane already has its final width, so only these bars lay out per frame.
    func chatPaneBar() -> some View {
        self.modifier(ChatPaneTravel())
            .background { ChatPaneAnchor(part: .bar) }
    }
}

/// The host slides it with the page. A travel laid out here would drift from that slide whenever a frame is late.
private struct ChatPaneCentered: ViewModifier {
    @Environment(\.openClawChatPane) private var pane

    func body(content: Content) -> some View {
        content
            .background { ChatPaneAnchor(part: .centered) }
            // Gives the content and its anchor one view for the host to move.
            .geometryGroup()
            .transaction(value: self.pane?.isInset) { $0.animation = nil }
    }
}

private struct ChatPaneTravel: ViewModifier {
    @Environment(\.openClawChatPane) private var pane

    func body(content: Content) -> some View {
        let inset = self.pane.map { $0.isInset ? $0.sidebarWidth : 0 } ?? 0
        // The content follows the travel; animating its own new place as well would move it twice.
        content
            .transaction(value: self.pane?.isInset) { $0.animation = nil }
            .modifier(Step(
                inset: inset,
                target: inset,
                isCut: self.pane?.isSlideCut == true))
            .animation(self.pane?.animation, value: self.pane?.isInset)
    }

    private struct Step: ViewModifier, Animatable {
        nonisolated var inset: CGFloat
        let target: CGFloat
        let isCut: Bool

        nonisolated var animatableData: CGFloat {
            get { self.inset }
            set { self.inset = newValue }
        }

        func body(content: Content) -> some View {
            let travel = self.isCut ? 0 : self.target - self.inset
            // Glass ignores an offset; padding moves it.
            content.padding(.leading, -travel)
        }
    }
}
#endif
