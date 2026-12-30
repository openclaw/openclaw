import SwiftUI

struct RootSideRail: View {
    static let controlWidth: CGFloat = 44
    static let edgeInset: CGFloat = 26
    static let stripWidth: CGFloat = 84
    static let spacing: CGFloat = 10
    static let bottomPadding: CGFloat = 8
    static let sidebarHeaderInset: CGFloat = 18
    static let coveredCardOverlap: CGFloat = 8

    @Environment(NodeAppModel.self) private var appModel

    let presentation: RootSidebarPresentation
    let selectedDestination: RootTabs.SidebarDestination
    let isPageRootUncovered: Bool
    let animation: Animation?
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let openSearch: () -> Void

    private var showsNewChat: Bool {
        guard self.isPageRootUncovered else { return false }
        guard self.selectedDestination == .chat else { return true }
        guard let model = self.appModel.chatPresentation.viewModel else { return false }
        return !model.isNewChatDraft && !model.messages.isEmpty
    }

    var body: some View {
        let isPresented = self.presentation.isPresented
        let room = Self.room(in: self.presentation)
        VStack(spacing: Self.spacing) {
            if isPresented {
                RootSidebarSettingsButton(
                    isSelected: self.selectedDestination == .settings,
                    selectDestination: self.selectDestination)
                RootSidebarSearchButton(action: self.openSearch)
            }
            if isPresented || (room.showsNewChat && self.showsNewChat) {
                RootSidebarNewChatButton(selectDestination: self.selectDestination, isVertical: true)
                    .accessibilityIdentifier("RootTabs.Rail.newChat")
            }
        }
        .frame(width: Self.controlWidth)
        .padding(.bottom, room.bottomPadding)
        .animation(self.animation, value: isPresented)
    }

    /// iOS insets the whole window for a trailing bar, but only the navigation content for a leading one.
    static func leadingStripInset(edge: HorizontalEdge?, safeAreaLeading: CGFloat) -> CGFloat {
        edge == .leading ? max(0, self.stripWidth - safeAreaLeading) : 0
    }

    struct Room {
        let showsNewChat: Bool
        let foldsActions: Bool
        let bottomPadding: CGFloat
    }

    static func room(in presentation: RootSidebarPresentation) -> Room {
        self.room(menuButtonTop: presentation.menuButtonTop, contentBottom: presentation.contentBottom)
    }

    static func room(menuButtonTop: CGFloat?, contentBottom: CGFloat?) -> Room {
        guard let menuButtonTop, let contentBottom else {
            return Room(showsNewChat: false, foldsActions: false, bottomPadding: self.bottomPadding)
        }
        let toolbarGroupGap: CGFloat = 22
        let available = contentBottom - menuButtonTop - toolbarGroupGap - self.spacing
        let foldsActions = available < 4 * self.controlWidth + self.bottomPadding
        let bottomPadding = self.bottomPadding + (foldsActions ? self.controlWidth / 2 : 0)
        return Room(
            showsNewChat: available >= 3 * self.controlWidth + bottomPadding,
            foldsActions: foldsActions,
            bottomPadding: bottomPadding)
    }
}

/// iOS keeps a bar item's first size, so one that grows later overlaps its neighbors. Reporting each new size
/// makes the bar lay out again.
struct SideRailItemSizeAnchor: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView {
        AnchorView()
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    private final class AnchorView: UIView {
        private var reportedSize: CGSize = .zero

        override func layoutSubviews() {
            super.layoutSubviews()
            guard self.bounds.size != self.reportedSize else { return }
            self.reportedSize = self.bounds.size
            var ancestor = self.superview
            while let view = ancestor {
                view.invalidateIntrinsicContentSize()
                ancestor = view.superview
            }
        }
    }
}

struct RootSidebarFooter: View {
    @Environment(\.openClawHasVerticalToolbar) private var hasVerticalToolbar
    let isSettingsSelected: Bool
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let openSearch: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                if !self.hasVerticalToolbar {
                    RootSidebarSettingsButton(
                        isSelected: self.isSettingsSelected,
                        selectDestination: self.selectDestination)
                }
                RootSidebarSearchButton(action: self.openSearch)
                Spacer(minLength: 0)
                RootSidebarNewChatButton(selectDestination: self.selectDestination, isVertical: false)
                    .frame(minWidth: 44)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct RootSidebarSettingsButton: View {
    let isSelected: Bool
    let selectDestination: (RootTabs.SidebarDestination) -> Void

    var body: some View {
        Button { self.selectDestination(.settings) } label: {
            RootSidebarIcon(systemName: "gearshape").rootSidebarGlassCircle()
        }
        .buttonStyle(.plain)
        .foregroundStyle(OpenClawSidebarPalette.text)
        .accessibilityLabel(String(localized: "Settings"))
        .background(
            self.isSelected ? OpenClawSidebarPalette.selection : Color.clear,
            in: RoundedRectangle(cornerRadius: OpenClawProMetric.controlRadius, style: .continuous))
        .accessibilityIdentifier("RootTabs.Sidebar.Destination.settings")
        .accessibilityAddTraits(self.isSelected ? .isSelected : [])
    }
}

private struct RootSidebarSearchButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: self.action) {
            RootSidebarIcon(systemName: "magnifyingglass").rootSidebarGlassCircle()
        }
        .buttonStyle(.plain)
        .foregroundStyle(OpenClawSidebarPalette.text)
        .accessibilityLabel(String(localized: "Search"))
        .accessibilityIdentifier("RootTabs.Sidebar.Search")
    }
}

private struct RootSidebarNewChatButton: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.openClawHasVerticalToolbar) private var hasVerticalToolbar
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let isVertical: Bool

    var body: some View {
        Button {
            self.appModel.requestNewChat()
            self.selectDestination(.chat)
        } label: {
            if self.isVertical {
                RootSidebarIcon(systemName: "plus.bubble.fill")
                    .frame(width: RootSideRail.controlWidth, height: RootSideRail.controlWidth)
                    .contentShape(Circle())
            } else {
                self.newChatLabel.frame(minHeight: 44).contentShape(Capsule())
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(self.hasVerticalToolbar ? Color(uiColor: .systemBackground) : OpenClawSidebarPalette
            .textStrong)
        .glassEffect(
            self.hasVerticalToolbar ? .regular.tint(.primary).interactive() : .regular.interactive(),
            in: Capsule())
        .disabled(!self.appModel.canStartNewChat)
        .accessibilityLabel(String(localized: "New Chat"))
    }

    private var newChatLabel: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                RootSidebarIcon(systemName: "plus")
                Text(String(localized: "New Chat"))
                    .font(OpenClawType.subheadSemiBold)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .fixedSize(horizontal: true, vertical: false)

            RootSidebarIcon(systemName: "plus").frame(width: 44)
        }
    }
}
