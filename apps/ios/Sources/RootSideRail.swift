import SwiftUI

struct RootSideRail: View {
    static let controlWidth: CGFloat = 44
    static let edgeInset: CGFloat = 26
    static let stripWidth: CGFloat = 84
    /// From the menu button's top: that button, New Chat and up to two more from the page.
    static let headerControlsHeight: CGFloat = 254
    /// The same, with Side Chat, Share and the chat menu in one group.
    static let sharedChatControlsHeight: CGFloat = 274
    static let pageHeight: CGFloat = 46
    static let maximumSlots = 4
    static let bottomPadding: CGFloat = 8
    static let sidebarHeaderInset: CGFloat = 18
    static let coveredCardOverlap: CGFloat = 8

    @AppStorage(RootTabs.pinnedSidebarPagesStorageKey) private var pinnedPagesStorage: String = ""
    @Environment(NodeAppModel.self) private var appModel

    let presentation: RootSidebarPresentation
    let selectedDestination: RootTabs.SidebarDestination
    let isDrawerLayout: Bool
    let showsPages: Bool
    let animation: Animation?
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let openSearch: () -> Void

    var body: some View {
        let isPresented = self.presentation.isPresented
        let slots = Self.room(
            in: self.presentation,
            offersShare: self.appModel.chatPresentation.viewModel?.gatewayHasMultiplePeople == true).slots
        ZStack(alignment: .bottom) {
            if isPresented {
                if self.isDrawerLayout || slots >= 2 {
                    RootSidebarFooter(
                        axis: .vertical,
                        offersNewChat: !self.showsPages,
                        isSettingsSelected: self.selectedDestination == .settings,
                        selectDestination: self.selectDestination,
                        openSearch: self.openSearch)
                        .transition(.opacity)
                }
            } else if self.showsPages, slots > 0 {
                self.pageSwitcher(Self.pages(
                    pinned: RootTabs.visiblePinnedSidebarPages(
                        from: self.pinnedPagesStorage,
                        isDesktopAvailable: self.appModel.isDesktopObserveAvailable),
                    slots: slots))
                    .transition(.opacity)
            }
        }
        .frame(width: Self.controlWidth)
        .frame(maxHeight: .infinity, alignment: .bottom)
        .padding(.bottom, Self.bottomPadding)
        .animation(self.animation, value: isPresented)
    }

    /// iOS insets the whole window for a trailing bar, but only the navigation content for a leading one.
    static func leadingStripInset(edge: HorizontalEdge?, safeAreaLeading: CGFloat) -> CGFloat {
        edge == .leading ? max(0, self.stripWidth - safeAreaLeading) : 0
    }

    static func room(
        in presentation: RootSidebarPresentation,
        offersShare: Bool) -> (slots: Int, foldsActions: Bool)
    {
        self.room(
            menuButtonTop: presentation.menuButtonTop,
            contentBottom: presentation.contentBottom,
            offersShare: offersShare)
    }

    /// Slots left at the bottom for Chat, pinned pages and Search. When a keyboard or Live Activity leaves fewer
    /// than two, the chat's buttons fold into its menu. Every page gets the same answer, so the slots never move.
    static func room(
        menuButtonTop: CGFloat?,
        contentBottom: CGFloat?,
        offersShare: Bool) -> (slots: Int, foldsActions: Bool)
    {
        guard let menuButtonTop, let contentBottom else { return (0, false) }
        func slots(below controlsHeight: CGFloat) -> Int {
            let height = contentBottom - self.bottomPadding - menuButtonTop - controlsHeight
            return max(0, min(self.maximumSlots, Int(height / self.pageHeight)))
        }
        let slotsBesideActions = slots(below: offersShare ? self.sharedChatControlsHeight : self.headerControlsHeight)
        return slotsBesideActions >= 2
            ? (slotsBesideActions, false)
            : (slots(below: self.headerControlsHeight), true)
    }

    /// Search always takes the last slot, even when it is the only one.
    static func pages(pinned: [RootTabs.SidebarDestination], slots: Int) -> [RootTabs.SidebarDestination] {
        Array(([.chat] + pinned).prefix(max(0, slots - 1)))
    }

    private func pageSwitcher(_ pages: [RootTabs.SidebarDestination]) -> some View {
        VStack(spacing: 0) {
            ForEach(pages) { self.pageButton($0) }
            self.searchButton
        }
        .glassEffect(.regular.interactive(), in: Capsule())
        .accessibilityElement(children: .contain)
    }

    private var searchButton: some View {
        Button(action: self.openSearch) {
            RootSidebarIcon(systemName: "magnifyingglass")
                .foregroundStyle(OpenClawSidebarPalette.muted)
                .frame(width: Self.controlWidth, height: Self.pageHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(String(localized: "Search"))
        .accessibilityIdentifier("RootTabs.Rail.search")
    }

    private func pageButton(_ destination: RootTabs.SidebarDestination) -> some View {
        let isSelected = destination == self.selectedDestination ||
            (destination == .chat && self.selectedDestination.settingsSheetPath != nil)
        return Button {
            self.selectDestination(destination)
        } label: {
            RootSidebarIcon(
                systemName: destination.systemImage,
                pointSize: RootSidebarIcon.pagePointSize(for: destination))
                .symbolVariant(isSelected ? .fill : .none)
                .foregroundStyle(isSelected ? OpenClawSidebarPalette.textStrong : OpenClawSidebarPalette.muted)
                .frame(width: Self.controlWidth, height: Self.pageHeight)
                .background {
                    if isSelected { Circle().fill(OpenClawSidebarPalette.selection).padding(3) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: destination.sidebarTitle))
        .accessibilityIdentifier("RootTabs.Rail.\(destination.rawValue)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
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
    @Environment(NodeAppModel.self) private var appModel

    var axis: Axis = .horizontal
    var offersNewChat = true
    let isSettingsSelected: Bool
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let openSearch: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: 8) {
            if self.axis == .vertical {
                VStack(spacing: 10) {
                    if self.offersNewChat {
                        OpenClawSideRailNewChatButton(action: self.startNewChat)
                    }
                    self.settingsButton
                    self.searchButton
                }
            } else {
                HStack(spacing: 8) {
                    self.settingsButton
                    self.searchButton
                    Spacer(minLength: 0)
                    self.newChatButton.frame(minWidth: 44)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var settingsButton: some View {
        self.iconButton(systemName: "gearshape", label: String(localized: "Settings")) {
            self.selectDestination(.settings)
        }
        .background(
            self.isSettingsSelected ? OpenClawSidebarPalette.selection : Color.clear,
            in: RoundedRectangle(cornerRadius: OpenClawProMetric.controlRadius, style: .continuous))
        .accessibilityIdentifier("RootTabs.Sidebar.Destination.settings")
        .accessibilityAddTraits(self.isSettingsSelected ? .isSelected : [])
    }

    private var searchButton: some View {
        self.iconButton(
            systemName: "magnifyingglass",
            label: String(localized: "Search"),
            action: self.openSearch)
            .accessibilityIdentifier("RootTabs.Sidebar.Search")
    }

    private var newChatButton: some View {
        Button(action: self.startNewChat) {
            self.newChatLabel
                .frame(minHeight: 44)
                .foregroundStyle(OpenClawSidebarPalette.textStrong)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .disabled(!self.appModel.canStartNewChat)
        .accessibilityLabel(String(localized: "New Chat"))
    }

    private func startNewChat() {
        self.appModel.requestNewChat()
        self.selectDestination(.chat)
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

    private func iconButton(
        systemName: String,
        label: String,
        action: @escaping () -> Void) -> some View
    {
        Button(action: action) {
            RootSidebarIcon(systemName: systemName)
                .rootSidebarGlassCircle()
        }
        .buttonStyle(.plain)
        .foregroundStyle(OpenClawSidebarPalette.text)
        .accessibilityLabel(label)
    }
}
