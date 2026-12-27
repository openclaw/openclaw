import SwiftUI

struct RootSideRail: View {
    static let controlWidth: CGFloat = 44
    static let edgeInset: CGFloat = 26
    static let stripWidth: CGFloat = 84
    static let headerControlsHeight: CGFloat = 254
    static let pageHeight: CGFloat = 46
    static let maximumPages = 4
    static let sidebarHeaderInset: CGFloat = 18
    static let coveredCardOverlap: CGFloat = 8

    @AppStorage(RootTabs.pinnedSidebarPagesStorageKey) private var pinnedPagesStorage: String = ""
    @Environment(NodeAppModel.self) private var appModel

    let presentation: RootSidebarPresentation
    let selectedDestination: RootTabs.SidebarDestination
    let showsPages: Bool
    let animation: Animation?
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let openSearch: () -> Void

    var body: some View {
        let isPresented = self.presentation.isPresented
        GeometryReader { proxy in
            let pages = Self.pages(
                pinned: RootTabs.visiblePinnedSidebarPages(
                    from: self.pinnedPagesStorage,
                    isDesktopAvailable: self.appModel.isDesktopObserveAvailable),
                menuButtonTop: self.presentation.menuButtonTop,
                bottom: proxy.frame(in: .global).maxY)
            ZStack(alignment: .bottom) {
                if isPresented {
                    RootSidebarFooter(
                        axis: .vertical,
                        isSettingsSelected: self.selectedDestination == .settings,
                        selectDestination: self.selectDestination,
                        openSearch: self.openSearch)
                        .transition(.opacity)
                } else if self.showsPages, !pages.isEmpty {
                    self.pageSwitcher(pages)
                        .transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        }
        .frame(width: Self.controlWidth)
        .padding(.bottom, 8)
        .animation(self.animation, value: isPresented)
    }

    /// iOS insets the whole window for a trailing bar, but only the navigation content for a leading one.
    static func leadingStripInset(edge: HorizontalEdge?, safeAreaLeading: CGFloat) -> CGFloat {
        edge == .leading ? max(0, self.stripWidth - safeAreaLeading) : 0
    }

    static func pages(
        pinned: [RootTabs.SidebarDestination],
        menuButtonTop: CGFloat?,
        bottom: CGFloat) -> [RootTabs.SidebarDestination]
    {
        guard let menuButtonTop else { return [] }
        let room = Int((bottom - menuButtonTop - self.headerControlsHeight) / self.pageHeight)
        let pages = Array(([.chat] + pinned).prefix(max(0, min(self.maximumPages, room))))
        return pages.count > 1 ? pages : []
    }

    private func pageSwitcher(_ pages: [RootTabs.SidebarDestination]) -> some View {
        VStack(spacing: 0) {
            ForEach(pages) { self.pageButton($0) }
        }
        .glassEffect(.regular.interactive(), in: Capsule())
        .accessibilityElement(children: .contain)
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

struct RootSidebarFooter: View {
    @Environment(NodeAppModel.self) private var appModel

    var axis: Axis = .horizontal
    let isSettingsSelected: Bool
    let selectDestination: (RootTabs.SidebarDestination) -> Void
    let openSearch: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: 8) {
            if self.axis == .vertical {
                VStack(spacing: 10) {
                    self.settingsButton
                    self.searchButton
                    self.newChatButton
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
        Button {
            if self.appModel.requestNewChat() {
                self.selectDestination(.chat)
            }
        } label: {
            self.newChatLabel
                .frame(minHeight: 44)
                .foregroundStyle(
                    self.axis == .vertical ? OpenClawSidebarPalette.background : OpenClawSidebarPalette.textStrong)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(
            .regular.tint(self.axis == .vertical ? OpenClawSidebarPalette.textStrong : nil).interactive(),
            in: Capsule())
        .disabled(!self.appModel.canStartNewChat)
        .accessibilityLabel(String(localized: "New Chat"))
    }

    @ViewBuilder
    private var newChatLabel: some View {
        let icon = RootSidebarIcon(systemName: "plus").frame(width: 44)
        if self.axis == .vertical {
            icon
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    RootSidebarIcon(systemName: "plus")
                    Text(String(localized: "New Chat"))
                        .font(OpenClawType.subheadSemiBold)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .fixedSize(horizontal: true, vertical: false)

                icon
            }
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
