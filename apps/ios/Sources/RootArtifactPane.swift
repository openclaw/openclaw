import OpenClawChatUI
import SwiftUI

struct RootArtifactLayout: Equatable {
    static let minimumPaneWidth: CGFloat = 460

    let containerWidth: CGFloat
    let sidebarWidth: CGFloat
    let layoutMode: RootTabs.SidebarLayoutMode

    var opensBeside: Bool {
        self.layoutMode == .split
    }

    var fitsSidebarAndPane: Bool {
        self.containerWidth - self.sidebarWidth >= 2 * Self.minimumPaneWidth
    }

    func showsPane(isArtifactPresented: Bool, isSidebarPresented: Bool) -> Bool {
        self.opensBeside && isArtifactPresented && (!isSidebarPresented || self.fitsSidebarAndPane)
    }

    func paneWidth(isSidebarPresented: Bool) -> CGFloat {
        ((self.containerWidth - (isSidebarPresented ? self.sidebarWidth : 0)) / 2).rounded()
    }
}

struct RootArtifactPane: ViewModifier {
    @Environment(\.openClawChatIsObscured) private var isObscured

    let stage: OpenClawChatArtifactStage
    let presentation: RootSidebarPresentation
    let layout: RootArtifactLayout
    let animation: Animation?
    let reduceMotion: Bool
    let onOpen: () -> Void
    let onClose: () -> Void

    @State private var isTyping = false

    func body(content: Content) -> some View {
        let isSidebarPresented = self.presentation.isPresented
        let showsPane = self.layout.showsPane(
            isArtifactPresented: self.stage.isPresented,
            isSidebarPresented: isSidebarPresented)
        let paneWidth = self.layout.paneWidth(isSidebarPresented: isSidebarPresented)
        let fillsWindow = showsPane && self.stage.fillsWindow
        content
            .padding(.trailing, showsPane ? paneWidth : 0)
            .accessibilityHidden(fillsWindow)
            .environment(\.openClawChatIsObscured, self.isObscured || fillsWindow)
            .overlay(alignment: .trailing) {
                if showsPane {
                    OpenClawChatArtifactView(stage: self.stage, placement: .beside)
                        .frame(width: fillsWindow ? nil : paneWidth)
                        .frame(maxWidth: fillsWindow ? .infinity : nil)
                        .overlay(alignment: .leading) {
                            Rectangle()
                                .fill(OpenClawSidebarPalette.hairline)
                                .frame(width: 1)
                                .opacity(fillsWindow ? 0 : 1)
                                .ignoresSafeArea()
                                .accessibilityHidden(true)
                        }
                        .accessibilityAddTraits(fillsWindow ? .isModal : [])
                        .ignoresSafeArea(.keyboard)
                        .chatPanePanel()
                        .transition(self.reduceMotion ? .opacity : .move(edge: .trailing))
                }
            }
            .animation(self.animation, value: showsPane)
            .animation(self.animation, value: fillsWindow)
            .openClawChatArtifactCover(self.stage)
            .transaction(value: self.layout.opensBeside) { $0.disablesAnimations = true }
            .onChange(of: self.layout.opensBeside, initial: true) { _, opensBeside in
                var transaction = Transaction()
                transaction.disablesAnimations = true
                withTransaction(transaction) { self.stage.coversChat = !opensBeside && !self.isTyping }
            }
            .onChange(of: self.stage.openRequest) { _, _ in self.open() }
            .onChange(of: self.stage.isPresented) { _, isPresented in
                if !isPresented { self.onClose() }
            }
            .onReceive(NotificationCenter.default.publisher(for: UITextView.textDidBeginEditingNotification)) { _ in
                self.isTyping = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UITextView.textDidEndEditingNotification)) { _ in
                self.isTyping = false
            }
    }

    private func open() {
        self.stage.coversChat = !self.layout.opensBeside
        self.onOpen()
    }
}
