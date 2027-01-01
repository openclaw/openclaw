import SwiftUI

struct ChatComposerPanelBridge: ViewModifier {
    let composer: OpenClawChatComposer
    #if os(iOS)
    @Environment(\.openClawChatComposerPanels) private var panels
    #endif

    func body(content: Content) -> some View {
        #if os(iOS)
        let space = self.panels.map(ObjectIdentifier.init)
        content
            .onGeometryChange(for: CGRect?.self) { proxy in
                space.map { proxy.frame(in: .named($0)) }
            } action: { self.panels?.composerFrame = $0 }
            .onDisappear { self.panels?.composerFrame = nil }
            .onChange(of: self.composer.isFocused) { _, focused in
                if focused { self.panels?.dismiss() }
            }
            .onChange(of: self.composer.viewModel.input) { _, _ in
                if self.panels?.panel == .effort { self.panels?.dismiss() }
            }
        #else
        content
        #endif
    }
}

/// Closes the panels when something takes the space above the composer, such as an approval card.
struct ChatComposerPanelsYield: ViewModifier {
    #if os(iOS)
    @Environment(\.openClawChatComposerPanels) private var panels
    #endif

    func body(content: Content) -> some View {
        #if os(iOS)
        content.onGeometryChange(for: Bool.self) { $0.size.height > 0 } action: { appeared in
            if appeared { self.panels?.dismiss() }
        }
        #else
        content
        #endif
    }
}

#if os(iOS)
import UIKit

/// The floating surfaces the phone composer opens from its model and effort chips.
enum ChatComposerPanel: Equatable {
    case model
    case effort
}

/// Which panel is open over the chat, and what the composer does when it closes. One per chat view.
@MainActor
@Observable
final class ChatComposerPanelController {
    private(set) var panel: ChatComposerPanel?
    /// The composer's bounds in this host's coordinates. Scrolling the transcript does not move it.
    var composerFrame: CGRect?
    /// The open effort bar's height, so the status strip can sit above it.
    var effortBarHeight: CGFloat = 0
    /// The status strip's surface in global coordinates, kept clear of the bar's tap-outside area.
    var statusStripFrame: CGRect?
    @ObservationIgnored
    var keyboardInset: CGFloat = 0
    private(set) var heldKeyboardInset: CGFloat?
    var keepsComposerOpen: Bool {
        self.panel != nil || self.heldKeyboardInset != nil
    }

    private func holdKeyboardInset(for panel: ChatComposerPanel) {
        guard panel == .model, self.heldKeyboardInset == nil else { return }
        self.heldKeyboardInset = self.keyboardInset
    }

    @ObservationIgnored
    weak var editor: UITextView?
    /// The model sheet opens with Provider accounts pushed; it holds until the sheet is gone.
    private(set) var opensAccounts = false
    private var returnsFocus = false

    func focusRestoredDraft() {
        guard let editor, editor.isEditable, editor.becomeFirstResponder() else { return }
        let end = editor.endOfDocument
        editor.selectedTextRange = editor.textRange(from: end, to: end)
        editor.scrollRangeToVisible(editor.selectedRange)
    }

    func toggle(_ panel: ChatComposerPanel, composerFocused: Bool) {
        guard self.panel != panel else {
            self.dismiss()
            return
        }
        self.returnsFocus = panel == .model && composerFocused
        self.holdKeyboardInset(for: panel)
        self.opensAccounts = false
        self.panel = panel
    }

    /// Opens the effort bar on the strip's behalf ("Change" on a lowered effort).
    func openEffortBar() {
        self.returnsFocus = false
        self.panel = .effort
    }

    func dismiss() {
        self.pickerWillLeave()
        self.panel = nil
    }

    func pickerWillLeave() {
        guard self.panel == .model, self.returnsFocus else { return }
        self.returnsFocus = false
        self.editor?.becomeFirstResponder()
    }

    /// Bumped when VoiceOver closes the effort bar, so its chip takes the VoiceOver cursor back.
    private(set) var effortChipFocusRequest = 0

    func escapeEffortBar() {
        guard self.panel == .effort else { return }
        self.dismiss()
        self.effortChipFocusRequest += 1
    }

    /// The composer's sign-in row: the model sheet, opened with Provider accounts pushed.
    func openAccounts() {
        self.returnsFocus = false
        self.opensAccounts = true
        self.holdKeyboardInset(for: .model)
        self.panel = .model
    }

    /// Runs once the picker sheet is gone, however it closed.
    func pickerDidDismiss() {
        self.opensAccounts = false
        self.heldKeyboardInset = nil
    }
}

struct ChatKeyboardVisibility: ViewModifier {
    @Binding var isVisible: Bool
    @Environment(\.openClawChatComposerPanels) private var panels

    private var isHeld: Bool {
        self.panels?.heldKeyboardInset != nil
    }

    func body(content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                if !self.isHeld { self.isVisible = true }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                if !self.isHeld { self.isVisible = false }
            }
            .onChange(of: self.isHeld) { _, held in
                if !held, let panels { self.isVisible = panels.keyboardInset > 0 }
            }
    }
}

private struct ChatKeyboardHold: ViewModifier {
    let controller: ChatComposerPanelController
    @State private var bottomInset: CGFloat = 0
    @State private var containerInset: CGFloat = 0
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    func body(content: Content) -> some View {
        let held = self.horizontalSizeClass == .compact ? self.controller.heldKeyboardInset : nil
        content
            .safeAreaPadding(.bottom, held ?? 0)
            .ignoresSafeArea(held == nil ? [] : .keyboard, edges: .bottom)
            .background {
                Color.clear.onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: {
                    self.bottomInset = $0
                    self.controller.keyboardInset = max(0, $0 - self.containerInset)
                }
            }
            .background {
                Color.clear.onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: {
                    self.containerInset = $0
                    self.controller.keyboardInset = max(0, self.bottomInset - $0)
                }
                .ignoresSafeArea(.keyboard)
            }
    }
}

/// Presents the model picker from outside the chat, for a host whose updates would present the chat's own sheet again
/// and lose the page that is open in it.
@MainActor
@Observable
public final class OpenClawChatPanelStage {
    fileprivate var chat: ChatModelPickerPresenter.Chat?

    public init() {}
}

extension EnvironmentValues {
    @Entry var openClawChatComposerPanels: ChatComposerPanelController?
    @Entry public var openClawChatPanelStage: OpenClawChatPanelStage?
}

extension View {
    /// Presents the phone composer's model picker sheet and floats its effort bar over this chat.
    public func openClawChatComposerPanels(viewModel: OpenClawChatViewModel) -> some View {
        self.modifier(ChatComposerPanelHost(viewModel: viewModel))
    }

    /// Presents the model picker for the chats inside that use this stage.
    public func openClawChatPanelStage(_ stage: OpenClawChatPanelStage) -> some View {
        self.modifier(ChatModelPickerPresenter(chat: stage.chat, onGone: { stage.chat = nil }))
    }
}

private struct ChatModelPickerPresenter: ViewModifier {
    struct Chat {
        let controller: ChatComposerPanelController
        let viewModel: OpenClawChatViewModel
    }

    let chat: Chat?
    var onGone: () -> Void = {}

    func body(content: Content) -> some View {
        let isPresented = self.chat?.controller.panel == .model
        content.sheet(
            isPresented: Binding(
                get: { isPresented },
                set: { if !$0, let chat, chat.controller.panel == .model { chat.controller.dismiss() } }),
            content: {
                if let chat {
                    ChatModelPickerSheet(
                        viewModel: chat.viewModel,
                        // A model whose credentials block send opens on sign-in from the chip as well.
                        opensAccounts: chat.controller.opensAccounts ||
                            chat.viewModel.composerModelAvailabilityMessage != nil,
                        onClose: { chat.controller.dismiss() })
                        .onChange(of: chat.viewModel.sessionKey) { _, _ in chat.controller.dismiss() }
                        .openClawSheetHeaderEdge()
                        .modifier(SheetOverKeyboard(
                            willLeave: { chat.controller.pickerWillLeave() },
                            isGone: {
                                chat.controller.pickerDidDismiss()
                                if chat.controller.panel != .model { self.onGone() }
                            }))
                }
            })
    }
}

/// Hosts the composer's panels: the model picker as a system sheet, on the stage if there is one, and the effort bar.
struct ChatComposerPanelHost: ViewModifier {
    let viewModel: OpenClawChatViewModel

    @State private var controller = ChatComposerPanelController()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openClawToastPresenter) private var toastPresenter
    @Environment(\.openClawChatPanelStage) private var stage

    func body(content: Content) -> some View {
        let chat = ChatModelPickerPresenter.Chat(controller: self.controller, viewModel: self.viewModel)
        content
            .modifier(ChatKeyboardHold(controller: self.controller))
            .environment(\.openClawChatComposerPanels, self.controller)
            .overlay {
                GeometryReader { proxy in
                    if self.controller.panel == .effort, let composer = self.controller.composerFrame {
                        self.effortBar(composer: composer, proxy: proxy)
                            .onChange(of: self.viewModel.sessionKey) { _, _ in self.controller.dismiss() }
                    }
                }
                // Animate the floating bar, not the chat or its composer while the model sheet dismisses.
                .animation(self.reduceMotion ? nil : .smooth(duration: 0.22), value: self.controller.panel == .effort)
            }
            .coordinateSpace(name: ObjectIdentifier(self.controller))
            .modifier(ChatModelPickerPresenter(chat: self.stage == nil ? chat : nil))
            .onChange(of: self.controller.panel == .model ? ObjectIdentifier(self.viewModel) : nil) { _, shown in
                if shown != nil { self.stage?.chat = chat }
            }
            .onDisappear {
                if self.controller.panel == .model { self.controller.dismiss() }
            }
            // A change to effort, speed or the model that didn't save says so in the app's toast.
            .onChange(of: self.viewModel.settingsChangeFailure?.id) { _, _ in
                guard let failure = self.viewModel.settingsChangeFailure else { return }
                self.toastPresenter?.post(.failure(failure.text, retry: failure.retry))
            }
    }

    @ViewBuilder
    private func effortBar(composer: CGRect, proxy: GeometryProxy) -> some View {
        let origin = proxy.frame(in: .global).minY
        let width = proxy.size.width
        let gap = ChatComposerPanelMetrics.gap
        // The overlay may start under the status bar or below it; either way the bar stays clear of it.
        let top = max(0, proxy.safeAreaInsets.top - origin) + gap
        // A tap outside the bar closes it, except on the status strip, whose action stays usable.
        let strip = self.controller.statusStripFrame.map { $0.offsetBy(dx: 0, dy: -origin) }
        ForEach(Self.tapOutsideBands(from: -origin, to: composer.minY, sparing: strip), id: \.lowerBound) { band in
            Color.clear
                .contentShape(Rectangle())
                .frame(width: width, height: band.upperBound - band.lowerBound)
                .position(x: width / 2, y: (band.lowerBound + band.upperBound) / 2)
                .onTapGesture { self.controller.dismiss() }
                .accessibilityHidden(true)
        }
        let room = max(0, composer.minY - gap - top)
        VStack(spacing: 0) {
            Spacer(minLength: 0)
            ChatEffortBar(viewModel: self.viewModel)
                // VoiceOver's two-finger scrub closes the bar and returns to the effort chip.
                    .accessibilityAction(.escape) { self.controller.escapeEffortBar() }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: {
                        self.controller.effortBarHeight = $0
                    }
        }
        .frame(width: composer.width, height: room)
        .position(x: composer.midX, y: top + room / 2)
        .modifier(ChatFloatingPanel())
        .transition(.opacity.combined(with: .offset(y: 6)))
    }

    /// The vertical bands above the composer that close the bar on a tap, leaving out the strip's row.
    static func tapOutsideBands(
        from top: CGFloat,
        to bottom: CGFloat,
        sparing strip: CGRect?) -> [ClosedRange<CGFloat>]
    {
        let bands: [(CGFloat, CGFloat)] = if let strip, strip.minY < bottom, strip.maxY > top {
            [(top, strip.minY), (strip.maxY, bottom)]
        } else {
            [(top, bottom)]
        }
        return bands.filter { $0.1 > $0.0 }.map { $0.0...$0.1 }
    }
}

struct ChatComposerPanelButton<Label: View>: View {
    let panel: ChatComposerPanel
    let isFocused: Bool
    @ViewBuilder let label: () -> Label
    @Environment(\.openClawChatComposerPanels) private var panels
    @AccessibilityFocusState private var hasVoiceOverFocus: Bool

    var body: some View {
        Button {
            self.panels?.toggle(self.panel, composerFocused: self.isFocused)
        } label: {
            self.label()
        }
        .buttonStyle(.plain)
        .accessibilityFocused(self.$hasVoiceOverFocus)
        .onChange(of: self.panels?.effortChipFocusRequest) { _, _ in
            if self.panel == .model { self.hasVoiceOverFocus = true }
        }
    }
}

/// Keeps the composer's controls showing while a panel is open, after the keyboard goes down.
struct ChatComposerPanelExpansion<Content: View>: View {
    let isFocused: Bool
    @ViewBuilder let content: (_ expanded: Bool) -> Content
    @Environment(\.openClawChatComposerPanels) private var panels

    var body: some View {
        self.content(self.isFocused || self.panels?.keepsComposerOpen == true)
    }
}

private struct SheetOverKeyboard: ViewModifier {
    let willLeave: () -> Void
    let isGone: () -> Void

    @State private var isRising = false
    @State private var isUp = false
    @State private var isLeaving = false
    @State private var hasOwnKeyboard = false

    func body(content: Content) -> some View {
        content
            .ignoresSafeArea(self.hasOwnKeyboard ? [] : .keyboard, edges: .bottom)
            .presentationBackgroundInteraction(self.isRising ? .automatic : .enabled)
            .background(SheetIsRisingReporter(isRising: self.lowerKeyboard, isUp: { self.isUp = true }))
            .background(SheetDismissalReporter(
                willLeave: {
                    self.isLeaving = true
                    self.willLeave()
                },
                isGone: self.isGone))
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                if self.isUp, !self.isLeaving { self.hasOwnKeyboard = true }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in
                self.hasOwnKeyboard = false
            }
    }

    private func lowerKeyboard() {
        guard !self.isRising else { return }
        self.isRising = true
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

private struct SheetIsRisingReporter: UIViewControllerRepresentable {
    let isRising: () -> Void
    let isUp: () -> Void

    func makeUIViewController(context _: Context) -> Reporter {
        Reporter(isRising: self.isRising, isUp: self.isUp)
    }

    func updateUIViewController(_: Reporter, context _: Context) {}

    final class Reporter: UIViewController {
        private let isRising: () -> Void
        private let isUp: () -> Void

        init(isRising: @escaping () -> Void, isUp: @escaping () -> Void) {
            self.isRising = isRising
            self.isUp = isUp
            super.init(nibName: nil, bundle: nil)
        }

        @available(*, unavailable)
        required init?(coder _: NSCoder) {
            nil
        }

        override func viewIsAppearing(_ animated: Bool) {
            super.viewIsAppearing(animated)
            let isRunning = self.presentedSheet.transitionCoordinator?.animate { _ in self.isRising() }
            if isRunning != true { self.isRising() }
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            self.isUp()
        }
    }
}

struct SheetDismissalReporter: UIViewControllerRepresentable {
    let willLeave: () -> Void
    let isGone: () -> Void

    func makeUIViewController(context: Context) -> Reporter {
        Reporter(self)
    }

    func updateUIViewController(_ reporter: Reporter, context: Context) {
        reporter.report = self
    }

    final class Reporter: UIViewController {
        var report: SheetDismissalReporter

        init(_ report: SheetDismissalReporter) {
            self.report = report
            super.init(nibName: nil, bundle: nil)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            nil
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            let sheet = self.presentedSheet
            guard sheet.isBeingDismissed else { return }
            let report = self.report
            guard let transition = sheet.transitionCoordinator else {
                report.willLeave()
                report.isGone()
                return
            }
            if transition.isInteractive {
                transition.notifyWhenInteractionChanges { context in
                    if !context.isCancelled { report.willLeave() }
                }
            } else {
                report.willLeave()
            }
            transition.animate(alongsideTransition: nil) { context in
                if !context.isCancelled { report.isGone() }
            }
        }
    }
}

extension UIViewController {
    fileprivate var presentedSheet: UIViewController {
        var sheet = self
        while let parent = sheet.parent {
            sheet = parent
        }
        return sheet
    }
}

enum ChatComposerPanelMetrics {
    static let gap: CGFloat = 8
}
#endif
