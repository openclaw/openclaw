import AppKit
import KeyboardShortcuts
import Observation
import OpenClawKit
import SwiftUI

private let quickChatLogger = Logger(subsystem: "ai.openclaw", category: "quickchat")

final class QuickChatPanel: NSPanel {
    /// Quick Chat must accept typing without behaving like a normal activating app window.
    override var canBecomeKey: Bool {
        true
    }
}

@MainActor
@Observable
final class QuickChatController: NSObject {
    typealias GlobalMonitorInstaller = (NSEvent.EventTypeMask, @escaping (NSEvent) -> Void) -> Any?
    typealias LocalMonitorInstaller = (NSEvent.EventTypeMask, @escaping (NSEvent) -> NSEvent?) -> Any?
    typealias MonitorClearer = (inout Any?) -> Void
    typealias HotkeyRegistrar = (@escaping () -> Void) -> Void
    typealias HotkeyRemover = () -> Void
    typealias ChatOpener = @MainActor (_ sessionKey: String?, _ agentID: String?) -> Void
    typealias RecentSessionsProvider = @MainActor () async throws -> [SessionRow]

    static let shared = QuickChatController()

    private(set) var isVisible = false
    private(set) var isEnabled = true

    @ObservationIgnored let model: QuickChatModel
    @ObservationIgnored let replyBinding: QuickChatReplyBinding
    @ObservationIgnored private let enableUI: Bool
    @ObservationIgnored private let monitoringEnabled: Bool
    @ObservationIgnored private let globalMonitorInstaller: GlobalMonitorInstaller
    @ObservationIgnored private let localMonitorInstaller: LocalMonitorInstaller
    @ObservationIgnored private let monitorClearer: MonitorClearer
    @ObservationIgnored private let hotkeyRegistrar: HotkeyRegistrar
    @ObservationIgnored private let hotkeyRemover: HotkeyRemover
    @ObservationIgnored private let chatOpener: ChatOpener
    @ObservationIgnored private let recentSessionsProvider: RecentSessionsProvider
    @ObservationIgnored private let dictation: QuickChatDictation
    @ObservationIgnored private let allowsHotkeyRegistrationInTests: Bool
    @ObservationIgnored private var panel: QuickChatPanel?
    @ObservationIgnored private weak var textView: NSTextView?
    @ObservationIgnored private var globalMonitor: Any?
    @ObservationIgnored private var localMonitor: Any?
    @ObservationIgnored private var presentationTask: Task<Void, Never>?
    @ObservationIgnored private var visibleFrame = NSRect.zero
    @ObservationIgnored private var contentHeight: CGFloat = 112
    @ObservationIgnored private var transitionID = UUID()
    @ObservationIgnored private var isStarted = false
    @ObservationIgnored private var hotkeyRegistered = false
    @ObservationIgnored private var windowPicker: QuickChatWindowPicker?
    @ObservationIgnored private var isMenuActive = false
    @ObservationIgnored private var recentSessionsTask: Task<Void, Never>?
    @ObservationIgnored private var recentSessionsRequestID = UUID()
    @ObservationIgnored private var dictationStartTask: Task<Void, Never>?
    @ObservationIgnored private var dictationRequestID = UUID()
    @ObservationIgnored private var onDeviceDictationFailed = false
    @ObservationIgnored private var pasteTask: Task<Void, Never>?
    @ObservationIgnored private var pasteRequestID = UUID()
    @ObservationIgnored private var sendDisclosureRevision: UInt64?

    init(
        enableUI: Bool = true,
        model: QuickChatModel? = nil,
        dictation: QuickChatDictation = QuickChatDictation(),
        monitoringEnabled: Bool? = nil,
        globalMonitorInstaller: @escaping GlobalMonitorInstaller = { mask, handler in
            NSEvent.addGlobalMonitorForEvents(matching: mask, handler: handler)
        },
        localMonitorInstaller: @escaping LocalMonitorInstaller = { mask, handler in
            NSEvent.addLocalMonitorForEvents(matching: mask, handler: handler)
        },
        monitorClearer: @escaping MonitorClearer = { monitor in
            OverlayPanelFactory.clearGlobalEventMonitor(&monitor)
        },
        hotkeyRegistrar: @escaping HotkeyRegistrar = { handler in
            KeyboardShortcuts.onKeyUp(for: .toggleQuickChat, action: handler)
        },
        hotkeyRemover: @escaping HotkeyRemover = {
            KeyboardShortcuts.removeHandler(for: .toggleQuickChat)
        },
        chatOpener: @escaping ChatOpener = { sessionKey, agentID in
            AppNavigationActions.openChat(sessionKey: sessionKey, agentID: agentID)
        },
        recentSessionsProvider: @escaping RecentSessionsProvider = {
            try await SessionLoader.loadSnapshot(limit: 5).rows
        },
        replyViewModelFactory: @escaping QuickChatReplyBinding.ViewModelFactory = QuickChatReplyBinding.makeViewModel,
        allowsHotkeyRegistrationInTests: Bool = false)
    {
        self.enableUI = enableUI
        self.model = model ?? QuickChatModel(
            gatewayID: MacChatTranscriptCache.currentGatewayID,
            draftStore: { MacChatTranscriptCache.makeContext(gatewayID: $0)?.store })
        self.dictation = dictation
        self.replyBinding = QuickChatReplyBinding(viewModelFactory: replyViewModelFactory)
        self.monitoringEnabled = monitoringEnabled ?? (enableUI && !ProcessInfo.processInfo.isRunningTests)
        self.globalMonitorInstaller = globalMonitorInstaller
        self.localMonitorInstaller = localMonitorInstaller
        self.monitorClearer = monitorClearer
        self.hotkeyRegistrar = hotkeyRegistrar
        self.hotkeyRemover = hotkeyRemover
        self.chatOpener = chatOpener
        self.recentSessionsProvider = recentSessionsProvider
        self.allowsHotkeyRegistrationInTests = allowsHotkeyRegistrationInTests
        super.init()
        self.model.onConversationChanged = { [weak replyBinding = self.replyBinding] target in
            replyBinding?.rebindIfActive(route: target)
        }
        self.model.onSendDispatched = { [weak self] route in
            guard let self else { return }
            self.stopDictation()
            self.cancelPasteRequest()
            // A dispatched send supersedes any pending recents fetch: its menu popping
            // over the fresh reply would rebind away from the response just sent.
            self.invalidateRecentsFetch()
            self.replyBinding.prepare(route: route)
            self.sendDisclosureRevision = self.replyBinding.disclosureRevision
        }
    }

    func start() {
        guard !self.isStarted else { return }
        self.isStarted = true
        self.setEnabled(AppStateStore.shared.quickChatEnabled)
    }

    func setEnabled(_ enabled: Bool) {
        self.isEnabled = enabled
        if enabled {
            self.registerHotkeyIfNeeded()
            return
        }
        self.unregisterHotkeyIfNeeded()
        self.dismiss(immediate: false)
    }

    /// Invalidates any in-flight recents fetch: rotates the request ID so stale
    /// completions no-op, and cancels/clears the task so the picker stays usable.
    private func invalidateRecentsFetch() {
        self.recentSessionsRequestID = UUID()
        SimpleTaskSupport.stop(task: &self.recentSessionsTask)
    }

    private func registerHotkeyIfNeeded() {
        guard self.isStarted, !self.hotkeyRegistered else { return }
        guard !ProcessInfo.processInfo.isRunningTests || self.allowsHotkeyRegistrationInTests else { return }
        self.hotkeyRegistrar { [weak self] in
            Task { @MainActor in
                self?.toggle()
            }
        }
        self.hotkeyRegistered = true
    }

    private func unregisterHotkeyIfNeeded() {
        guard self.hotkeyRegistered else { return }
        self.hotkeyRemover()
        self.hotkeyRegistered = false
    }

    func stop() {
        self.unregisterHotkeyIfNeeded()
        self.isStarted = false
        self.dismiss(immediate: true)
        self.model.cancelAllTasks()
        SimpleTaskSupport.stop(task: &self.recentSessionsTask)
        self.replyBinding.clear()
        NotificationCenter.default.removeObserver(self, name: NSWindow.didResignKeyNotification, object: nil)
        self.panel?.delegate = nil
        self.panel = nil
        self.textView = nil
    }

    func toggle() {
        guard self.isEnabled else { return }
        if self.isVisible {
            self.dismiss()
        } else {
            self.present()
        }
    }

    func present() {
        guard self.isEnabled else { return }
        self.transitionID = UUID()
        self.stopDictation()
        self.cancelPasteRequest()
        // A fresh presentation must never resurrect a reply prepared or shown by an
        // earlier one (e.g. a capture send that raced the previous hide).
        self.replyBinding.clear()
        let presentationID = self.model.beginPresentation()
        self.presentationTask?.cancel()
        self.presentationTask = Task { [weak self] in
            guard let self else { return }
            await self.model.refreshForPresentation(id: presentationID)
        }
        let wasVisible = self.isVisible
        self.isVisible = true
        self.installDismissMonitors()
        guard self.enableUI else { return }

        self.visibleFrame = self.cursorScreen()?.visibleFrame ?? .zero
        self.ensurePanel()
        let target = self.targetFrame()
        guard let panel = self.panel else { return }
        panel.alphaValue = 1
        if wasVisible {
            OverlayPanelFactory.applyFrame(window: panel, target: target, animate: true)
        } else {
            let start = QuickChatPlacement.scaledRect(target, factor: 0.96)
            OverlayPanelFactory.animatePresent(window: panel, from: start, to: target, duration: 0.16)
        }
        AppActivation.shared.makeKeyAndOrderFront(window: panel)
        self.focusEditor()
    }

    func dismiss(immediate: Bool = false) {
        self.stopDictation()
        self.cancelPasteRequest()
        self.windowPicker?.cancel()
        self.invalidateRecentsFetch()
        SimpleTaskSupport.stop(task: &self.presentationTask)
        self.model.endPresentation()
        self.replyBinding.clear()
        self.removeDismissMonitors()
        guard self.isVisible else {
            if immediate { self.panel?.orderOut(nil) }
            return
        }
        self.isVisible = false
        let dismissalID = UUID()
        self.transitionID = dismissalID
        guard self.enableUI, let panel = self.panel, !immediate else {
            self.panel?.orderOut(nil)
            return
        }
        let target = QuickChatPlacement.scaledRect(panel.frame, factor: 0.97)
        OverlayPanelFactory.animateDismissAndHide(
            window: panel,
            to: target,
            duration: 0.12)
        { [weak self, weak panel] in
            guard let self, let panel else { return }
            if self.transitionID != dismissalID, self.isVisible {
                panel.alphaValue = 1
                panel.setFrame(self.targetFrame(), display: true)
                AppActivation.shared.makeKeyAndOrderFront(window: panel)
                self.focusEditor()
            }
        }
    }

    private func ensurePanel() {
        guard self.panel == nil else { return }
        let panel = QuickChatPanel(
            contentRect: NSRect(x: 0, y: 0, width: 620, height: self.contentHeight),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = false
        panel.delegate = self

        let view = self.makeView()
        let host = NSHostingView(rootView: view)
        panel.contentView = host
        self.panel = panel
        // Sheets retain SwiftUI's delegate; observe their focus loss without replacing it.
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(self.childWindowDidResignKey(_:)),
            name: NSWindow.didResignKeyNotification,
            object: nil)
    }

    private func handleSendAccepted(openChat: Bool) {
        // Command-Return must open the immutable route that accepted the send,
        // not live model routing state that may already have changed.
        let route = self.model.lastAcceptedRoute
        guard openChat else {
            // A newer disclosure action wins over a delayed send acknowledgement.
            if let route, self.sendDisclosureRevision == self.replyBinding.disclosureRevision {
                self.replyBinding.show(route: route)
            }
            self.sendDisclosureRevision = nil
            return
        }
        self.dismiss()
        if let route, !route.sessionKey.isEmpty {
            self.chatOpener(route.sessionKey, route.agentID)
        } else {
            self.chatOpener(nil, nil)
        }
    }

    func toggleReply() {
        guard self.isVisible else { return }
        if self.replyBinding.isExpanded {
            self.replyBinding.hide()
        } else if let route = self.model.conversationTarget {
            self.replyBinding.show(route: route)
        }
        self.focusEditor()
    }

    private func updateContentHeight(_ height: CGFloat) {
        let resolved = max(1, ceil(height))
        guard abs(resolved - self.contentHeight) > 0.5 else { return }
        self.contentHeight = resolved
        guard self.isVisible else { return }
        OverlayPanelFactory.applyFrame(window: self.panel, target: self.targetFrame(), animate: true)
    }

    private func targetFrame() -> NSRect {
        QuickChatPlacement.barFrame(
            contentSize: NSSize(width: 620, height: self.contentHeight),
            visibleFrame: self.visibleFrame)
    }

    private func cursorScreen() -> NSScreen? {
        let cursor = NSEvent.mouseLocation
        return NSScreen.screens.first(where: { $0.frame.contains(cursor) }) ?? NSScreen.main
    }

    private func focusEditor() {
        guard self.isVisible, let panel = self.panel, panel.attachedSheet == nil,
              let textView = self.textView
        else { return }
        AppActivation.shared.makeKeyAndOrderFront(window: panel)
        panel.makeFirstResponder(textView)
        let transitionID = self.transitionID
        DispatchQueue.main.async { [weak self, weak panel, weak textView] in
            guard let self, self.isVisible, self.transitionID == transitionID,
                  let panel, panel.attachedSheet == nil, let textView
            else { return }
            panel.makeFirstResponder(textView)
        }
    }

    private func toggleDictation() {
        if self.model.isDictating || self.model.isStartingDictation {
            let requestID = self.dictationRequestID
            let isCorrecting = self.dictation.finish { [weak self] event in
                self?.handleDictation(event, requestID: requestID)
            }
            if !isCorrecting { self.stopDictation() }
            return
        }
        let onDevice = QuickChatDictation.includesOnDeviceEngine && !self.onDeviceDictationFailed
        self.onDeviceDictationFailed = false
        self.startDictation(onDevice: onDevice)
    }

    private func offerDictationPack(localeID: String) async {
        let store = DictationPackStore.shared
        guard let pack = store.packToOffer(localeID: localeID), let panel = self.panel else { return }
        let alert = NSAlert()
        alert.messageText = String(localized: "Dictate on this device?")
        alert.informativeText = pack.offerText(localeID: localeID)
        alert.addButton(withTitle: String(localized: "Download"))
        alert.addButton(withTitle: String(localized: "Not now"))
        let response = await alert.beginSheetModal(for: panel)
        guard response == .alertFirstButtonReturn || response == .alertSecondButtonReturn else { return }
        store.answerOffer(for: pack, accepted: response == .alertFirstButtonReturn)
        if self.isVisible { AppActivation.shared.makeKeyAndOrderFront(window: panel) }
    }

    private func handleDictation(_ event: QuickChatDictation.Event, requestID: UUID) {
        guard self.dictationRequestID == requestID, self.isVisible, self.model.isDictating else { return }
        switch event {
        case let .transcript(transcript):
            self.model.applyDictationTranscript(transcript)
        case .finished:
            self.stopDictation()
        case .onDeviceUnavailable:
            self.stopDictation()
            self.onDeviceDictationFailed = true
            self.model.failDictation(message: String(
                localized: "On-device dictation couldn't start. Try again to use Apple's speech recognition."))
        case .failed:
            self.stopDictation()
            self.model.failDictation(message: String(
                localized: "Dictation stopped because speech recognition failed."))
        }
    }

    private func startDictation(onDevice: Bool) {
        guard self.isVisible, let textView = self.textView,
              self.model.prepareDictation(selection: textView.selectedRange())
        else { return }

        let requestID = UUID()
        let presentationID = self.model.activePresentationID
        self.dictationRequestID = requestID
        self.dictationStartTask?.cancel()
        self.dictationStartTask = Task { [weak self] in
            guard let self else { return }
            let localeID = Locale.current.identifier
            if onDevice { await self.offerDictationPack(localeID: localeID) }
            guard !Task.isCancelled else { return }
            let files = onDevice ? DictationPackStore.shared.readyFiles(localeID: localeID) : nil
            let permissions = await PermissionManager.ensure(
                files == nil ? [.microphone, .speechRecognition] : [.microphone],
                interactive: true)
            guard !Task.isCancelled,
                  self.dictationRequestID == requestID,
                  self.model.activePresentationID == presentationID,
                  self.isVisible
            else { return }
            guard permissions.values.allSatisfy(\.self) else {
                self.model.failDictation(message: String(
                    localized: "Microphone and speech recognition permission required."))
                self.dictationStartTask = nil
                self.dismissIfFocusWasLost()
                return
            }
            guard self.panel?.isKeyWindow == true else {
                // Permission UI can hide a later app switch from the normal resign handler.
                // Never start audio unless this exact presentation has regained keyboard focus.
                self.dismiss()
                return
            }

            self.model.dictationDidStart()
            do {
                try await self.dictation.start(onDevice: files) { [weak self] event in
                    self?.handleDictation(event, requestID: requestID)
                }
            } catch {
                guard self.dictationRequestID == requestID else { return }
                self.model.failDictation(message: String(localized: "Couldn't start dictation."))
                self.dismissIfFocusWasLost()
            }
            if self.dictationRequestID == requestID {
                self.dictationStartTask = nil
            }
        }
    }

    private func stopDictation() {
        self.dictationRequestID = UUID()
        SimpleTaskSupport.stop(task: &self.dictationStartTask)
        self.dictation.stop()
        self.model.stopDictation()
    }

    private func pasteReplyToFrontmostApp() {
        guard let viewModel = self.replyBinding.viewModel,
              let text = QuickChatPasteLogic.finalAssistantText(
                  messages: viewModel.messages,
                  afterUserIdempotencyKey: self.model.lastAcceptedIdempotencyKey,
                  streamingAssistantText: viewModel.streamingAssistantText,
                  pendingRunCount: viewModel.pendingRunCount),
              self.replyBinding.beginPaste()
        else { return }
        self.stopDictation()

        guard let targetApp = NSWorkspace.shared.frontmostApplication else {
            self.replyBinding.finishPaste(message: String(localized: "No app is available to paste into."))
            return
        }
        guard QuickChatPasteLogic.canPaste(
            frontmostProcessIdentifier: targetApp.processIdentifier,
            ownProcessIdentifier: ProcessInfo.processInfo.processIdentifier)
        else {
            self.replyBinding.finishPaste(message: String(localized: "Choose another app before pasting."))
            return
        }

        let requestID = UUID()
        let presentationID = self.model.activePresentationID
        self.pasteRequestID = requestID
        self.pasteTask?.cancel()
        self.pasteTask = Task { [weak self, targetApp] in
            guard let self else { return }
            let permissions = await PermissionManager.ensure([.accessibility], interactive: true)
            guard self.isCurrentPasteRequest(requestID, presentationID: presentationID) else { return }
            guard permissions[.accessibility] == true else {
                self.finishPasteRequest(
                    requestID,
                    message: String(localized: "Accessibility permission is required to paste."))
                return
            }

            // Match a normal copy/paste operation: replace the general pasteboard and
            // deliberately leave the reply there instead of restoring stale clipboard data.
            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            guard pasteboard.setString(text, forType: .string),
                  await self.activatePasteTarget(targetApp)
            else {
                self.finishPasteRequest(
                    requestID,
                    message: String(localized: "Couldn't paste the reply."))
                return
            }
            let frontmostPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
            guard self.isCurrentPasteRequest(requestID, presentationID: presentationID),
                  QuickChatPasteLogic.isExpectedTarget(
                      frontmostProcessIdentifier: frontmostPID,
                      targetProcessIdentifier: targetApp.processIdentifier),
                  QuickChatPasteEventInjector.postCommandV(to: targetApp.processIdentifier)
            else {
                if self.isCurrentPasteRequest(requestID, presentationID: presentationID) {
                    self.finishPasteRequest(
                        requestID,
                        message: String(localized: "Couldn't paste the reply."))
                }
                return
            }
            self.finishPasteRequest(requestID)
            self.dismiss()
        }
    }

    private func activatePasteTarget(_ targetApp: NSRunningApplication) async -> Bool {
        let targetPID = targetApp.processIdentifier
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID {
            return true
        }
        guard AppActivation.shared.activate(application: targetApp) else { return false }
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(1))
        while clock.now < deadline {
            guard !Task.isCancelled else { return false }
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID {
                return true
            }
            do {
                try await Task.sleep(for: .milliseconds(20))
            } catch {
                return false
            }
        }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPID
    }

    private func isCurrentPasteRequest(_ requestID: UUID, presentationID: UUID?) -> Bool {
        !Task.isCancelled &&
            self.pasteRequestID == requestID &&
            self.model.activePresentationID == presentationID &&
            self.replyBinding.isPastingReply &&
            self.isVisible
    }

    private func finishPasteRequest(_ requestID: UUID, message: String? = nil) {
        guard self.pasteRequestID == requestID else { return }
        self.pasteTask = nil
        self.replyBinding.finishPaste(message: message)
        if message != nil {
            self.dismissIfFocusWasLost()
        }
    }

    private func dismissIfFocusWasLost() {
        self.dismissIfClickOutside(window: NSApp?.keyWindow)
    }

    /// These flows intentionally move focus outside the bar without ending its presentation.
    private var canDismissForOutsideInteraction: Bool {
        self.isVisible &&
            !self.model.isGrantingPermissions &&
            !self.model.isStartingDictation &&
            !self.model.isCapturingTextContext &&
            !self.replyBinding.isPastingReply &&
            self.windowPicker?.isInteractionActive != true &&
            !self.isMenuActive
    }

    private func ownsWindow(_ window: NSWindow?) -> Bool {
        guard let panel = self.panel else { return false }
        var current = window
        while let window = current {
            if window === panel { return true }
            current = window.sheetParent ?? window.parent
        }
        return false
    }

    private func cancelPasteRequest() {
        self.pasteRequestID = UUID()
        SimpleTaskSupport.stop(task: &self.pasteTask)
        if self.replyBinding.isPastingReply {
            self.replyBinding.finishPaste()
        }
    }

    private func installDismissMonitors() {
        guard self.monitoringEnabled, self.globalMonitor == nil, self.localMonitor == nil else { return }
        let mouseEvents: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        // Global and local monitors are paired because global monitors omit this app's clicks.
        // AppKit calls both on the main thread; classify the recipient before it can detach.
        self.globalMonitor = self.globalMonitorInstaller(mouseEvents) { [weak self] _ in
            MainActor.assumeIsolated { self?.dismissIfClickOutside(window: nil) }
        }
        self.localMonitor = self.localMonitorInstaller(mouseEvents) { [weak self] event in
            MainActor.assumeIsolated { self?.dismissIfClickOutside(window: event.window) }
            return event
        }
    }

    private func dismissIfClickOutside(window: NSWindow?) {
        guard self.canDismissForOutsideInteraction, !self.ownsWindow(window) else { return }
        self.dismiss()
    }

    private func showAgentPicker() {
        guard self.model.agents.count > 1 else { return }
        let menu = NSMenu()
        for agent in self.model.agents {
            let title = agent.emoji.map { "\($0) \(agent.name)" } ?? agent.name
            menu.addItem(quickChatMenuItem(
                title: title,
                selected: agent.id == self.model.selectedAgentID)
            { [weak self] in
                guard let self else { return }
                self.stopDictation()
                self.model.selectAgent(agent.id)
            })
        }
        self.presentMenu(menu, invalidatingRecents: true)
    }

    private func showModelMenu() {
        guard self.model.canUseModelControls else { return }
        self.presentMenu(QuickChatModelMenu.make(model: self.model))
    }

    private func presentMenu(_ menu: NSMenu, invalidatingRecents: Bool = false) {
        guard let panel, let contentView = panel.contentView else { return }
        self.isMenuActive = true
        self.removeDismissMonitors()
        defer {
            self.isMenuActive = false
            if self.isVisible { self.installDismissMonitors() }
            self.focusEditor()
        }

        let windowPoint = panel.convertPoint(fromScreen: NSEvent.mouseLocation)
        let contentPoint = contentView.convert(windowPoint, from: nil)
        // Competing interactions retire a pending recents fetch before AppKit starts tracking.
        if invalidatingRecents { self.invalidateRecentsFetch() }
        _ = menu.popUp(positioning: nil, at: contentPoint, in: contentView)
    }

    private func showRecentSessionsPicker() {
        guard self.canShowRecentSessions, self.recentSessionsTask == nil else { return }
        let requestID = UUID()
        let presentationID = self.model.activePresentationID
        self.recentSessionsRequestID = requestID
        self.recentSessionsTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.recentSessionsRequestID == requestID {
                    self.recentSessionsTask = nil
                }
            }
            do {
                let rows = try await self.recentSessionsProvider()
                guard !Task.isCancelled,
                      self.recentSessionsRequestID == requestID,
                      self.model.activePresentationID == presentationID,
                      // Eligibility can lapse while the fetch is in flight (a send may
                      // have started); a menu whose selections would be ignored is worse
                      // than no menu.
                      self.canShowRecentSessions
                else { return }
                self.presentRecentSessionsMenu(rows: rows)
            } catch {
                quickChatLogger.error(
                    "quick chat recent sessions failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    private var canShowRecentSessions: Bool {
        self.isVisible &&
            self.model.canCaptureWindow &&
            self.windowPicker?.isInteractionActive != true &&
            !self.isMenuActive
    }

    private func presentRecentSessionsMenu(rows: [SessionRow]) {
        let items = QuickChatRecentMenuLogic.items(
            rows: rows,
            agentName: self.model.agentDisplay.name,
            selectedTarget: self.model.targetSessionOverride)

        let menu = NSMenu()
        for (index, recent) in items.enumerated() {
            if index == 1 { menu.addItem(.separator()) }
            menu.addItem(quickChatMenuItem(title: recent.title, selected: recent.isSelected) { [weak self] in
                guard let self else { return }
                self.stopDictation()
                self.model.selectSessionOverride(recent.target)
            })
        }
        self.presentMenu(menu)
    }

    private func showCaptureMenu() {
        guard self.model.canCaptureWindow else { return }
        let menu = NSMenu()
        for (title, area) in [
            (String(localized: "Capture Window…"), false),
            (String(localized: "Capture Area…"), true),
        ] {
            menu.addItem(quickChatMenuItem(title: title) { [weak self] in
                self?.startCapturePicker(area: area)
            })
        }
        self.presentMenu(menu, invalidatingRecents: true)
    }

    private func startCapturePicker(area: Bool) {
        guard self.isVisible, self.model.canCaptureWindow else { return }
        if self.windowPicker == nil {
            self.windowPicker = QuickChatWindowPicker(
                model: self.model,
                onInteractionChanged: { [weak self] active in
                    self?.pickerInteractionChanged(active)
                },
                onSendAccepted: { [weak self] in
                    self?.handleSendAccepted(openChat: false)
                })
        }
        guard let windowPicker = self.windowPicker else { return }
        // Competing interaction: a recents menu must not pop over the picker overlays.
        self.invalidateRecentsFetch()
        Task {
            await windowPicker.begin(mode: area ? .area : .window)
        }
    }

    private func pickerInteractionChanged(_ active: Bool) {
        if active {
            self.removeDismissMonitors()
        } else if self.isVisible {
            self.installDismissMonitors()
        }
        guard let panel else { return }
        if active {
            // Synchronous hide: overlays are clickable immediately, and a fast drag's
            // capture (80ms settle) must never include a still-fading composer.
            panel.alphaValue = 0
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.12
            panel.animator().alphaValue = 1
        } completionHandler: { [weak self] in
            Task { @MainActor in
                self?.focusEditor()
            }
        }
    }

    private func removeDismissMonitors() {
        self.monitorClearer(&self.globalMonitor)
        self.monitorClearer(&self.localMonitor)
    }

    #if DEBUG
    func handleSendAcceptedForTesting(openChat: Bool) {
        self.handleSendAccepted(openChat: openChat)
    }
    #endif
}

extension QuickChatController {
    private func makeView() -> QuickChatView {
        QuickChatView(
            model: self.model,
            replyBinding: self.replyBinding,
            onAction: { [weak self] action in self?.handleAction(action) })
    }

    private func handleAction(_ action: QuickChatView.Action) {
        switch action {
        case .dismiss: self.dismiss()
        case .showAgentPicker: self.showAgentPicker()
        case .showModelMenu: self.showModelMenu()
        case .showRecentSessions: self.showRecentSessionsPicker()
        case .toggleReply: self.toggleReply()
        case .toggleDictation: self.toggleDictation()
        case .stopDictation: self.stopDictation()
        case .captureTextContext:
            self.invalidateRecentsFetch()
            self.model.captureFocusedAppText()
        case .showCaptureMenu: self.showCaptureMenu()
        case .grantPermissions:
            self.invalidateRecentsFetch()
            self.stopDictation()
            self.model.grantMissingPermissions()
        case .pasteReply: self.pasteReplyToFrontmostApp()
        case let .sendAccepted(openChat): self.handleSendAccepted(openChat: openChat)
        case let .contentHeightChanged(height): self.updateContentHeight(height)
        case let .textViewReady(textView):
            self.textView = textView
            self.focusEditor()
        }
    }
}

extension QuickChatController: NSWindowDelegate {
    func windowDidResignKey(_: Notification) {
        guard self.canDismissForOutsideInteraction else { return }
        let transitionID = self.transitionID
        // Let AppKit finish handing key status to the destination before checking its owner.
        // A queued check must not close a later presentation.
        DispatchQueue.main.async { [weak self] in
            guard let self, self.transitionID == transitionID else { return }
            self.dismissIfFocusWasLost()
        }
    }

    @objc
    private func childWindowDidResignKey(_ notification: Notification) {
        guard let window = notification.object as? NSWindow,
              window !== self.panel,
              self.ownsWindow(window)
        else { return }
        self.windowDidResignKey(notification)
    }
}
