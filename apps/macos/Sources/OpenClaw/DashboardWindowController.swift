import AppKit
import AVFoundation
import Foundation
import OpenClawKit
import WebKit

private final class DashboardWindowContentView: NSView {
    override var mouseDownCanMoveWindow: Bool {
        true
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        // Command-translated characters preserve the shortcut on alternate layouts.
        guard event.type == .keyDown,
              event.modifierFlags.intersection([.command, .control, .option, .shift]) == .command,
              let window, window.attachedSheet == nil,
              let controller = window.windowController as? DashboardWindowController
        else { return super.performKeyEquivalent(with: event) }
        switch event.characters?.lowercased() {
        case "w":
            // Claim the key before AppKit's Close Window menu action.
            controller.closeFocusedPanelOrWindow()
            return true
        case "t" where controller.canDispatchNativeCommands:
            if !event.isARepeat {
                controller.dispatchNativeCommand(.newBrowserTab)
            }
            return true
        default:
            return super.performKeyEquivalent(with: event)
        }
    }
}

/// The empty compact toolbar keeps the traffic lights aligned with the
/// hosted web chrome's 40pt row. `View > Hide
/// Toolbar` (and ⌥⌘T) would collapse the titlebar while the web inset stays
/// pinned at `--openclaw-native-titlebar-height`, resurrecting the traffic-light
/// misalignment. Refusing the toggle keeps the two heights in lockstep.
/// Full screen hides this sizing toolbar so it cannot cover the web controls.
class DashboardWindow: ExperienceWindow {
    /// Hiding or minimizing changes visibility, not the lifetime of the hosted dashboard.
    enum Lifetime {
        case inactive, preloaded, opened
    }

    /// User intent belongs to the native window, not the privileged document it hosts.
    var userIntentGeneration: UInt64 = 0
    var lifetimeRevision: UInt64 = 0
    var lifetime = Lifetime.inactive
    var pendingGatewaySwitch: DashboardGatewaySwitchIntent?
    var documentLoad: DashboardDocumentLoad?

    override func toggleToolbarShown(_: Any?) {}

    override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(NSWindow.toggleToolbarShown(_:)) {
            return false
        }
        return super.validateUserInterfaceItem(item)
    }
}

final class DashboardGatewaySwitchIntent {
    let target: DashboardGatewayTarget

    init(target: DashboardGatewayTarget) {
        self.target = target
    }
}

@MainActor
private final class DashboardMessageHandler: NSObject, WKScriptMessageHandler {
    weak var owner: DashboardWindowController?

    func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        self.owner?.receiveMessage(message)
    }
}

@MainActor
final class DashboardWindowController: NSWindowController, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    private static let linkMessageHandlerName = "openclawLink"
    private static let updateMessageHandlerName = "openclawUpdate"
    private static let commandsMessageHandlerName = "openclawCommands"

    let webView: DashboardWebView
    let documentHost: ControlUIDocumentHost
    let nativeBrowser: DashboardNativeBrowserHost
    private let messageHandler: DashboardMessageHandler
    private let openClawIDSignIn: DashboardOpenClawIDSignIn
    let deviceSettingsMessageHandler: DashboardDeviceSettingsMessageHandler
    /// The canonical Dashboard mount URL supplied by the manager. WebKit route
    /// loads and SPA history do not mutate it, so native fallbacks stay rooted.
    private(set) var currentURL: URL {
        get { self.documentHost.currentURL }
        set { self.documentHost.currentURL = newValue }
    }

    var auth: DashboardWindowAuth {
        get { self.documentHost.auth }
        set { self.documentHost.auth = newValue }
    }

    var gatewaySnapshot: DashboardGatewaySnapshot?
    var notificationStatus = DashboardNotificationsSnapshot(permission: "notDetermined", test: nil)
    private(set) var notificationSourceID: String {
        get { self.documentHost.sourceID }
        set { self.documentHost.sourceID = newValue }
    }

    var onBackgroundSessionOpen: ((DashboardBackgroundSessionCompletion, URL) -> Void)?
    private let dashboardFrameAutosaveName: String
    private var shownIssue: MacOpenClawIDConnectionIssue?
    /// The OpenClaw ID issue the failure page explains, if it explains one.
    var failureIssue: MacOpenClawIDConnectionIssue? {
        self.isShowingFailurePage ? self.shownIssue : nil
    }

    let updater: UpdaterProviding?
    private var updateBridgeEnabled: Bool
    private let requestBrowserProfileImportOffer:
        @MainActor (@escaping @MainActor () -> Bool) async -> Bool
    private var historyObservations: [NSKeyValueObservation] = []
    private var didRequestBrowserProfileImportOffer = false
    private var browserProfileImportOfferIsArmed = false
    private var browserProfileImportOfferRequestIsInFlight = false
    private var browserProfileImportOfferRetryPending = false
    private var nativeCommandsReady = false
    private var lastPublishedNativeTitlebarInset: CGFloat?
    /// Native document retirement keeps the same WebView's origin-scoped storage for reopening.
    private var retiredDocumentURL: URL?
    /// The document whose finish arrived while a newer load was pending.
    private var deferredFinishSourceID: String?
    private(set) var gatewayHealth: DashboardGatewayHealth?
    private var gatewayHealthReadRevision: UInt64 = 0
    var hangDiagnostics = DashboardHangDiagnostics.shared
    var onGatewayHealthChanged: (() -> Void)?
    var onUnreadSessionsChanged: ((Int) -> Void)? {
        didSet {
            if (oldValue == nil) != (self.onUnreadSessionsChanged == nil) { self.refreshGatewayHealth() }
        }
    }

    private(set) var isShowingFailurePage: Bool {
        get { self.documentHost.isShowingFailurePage }
        set { self.documentHost.isShowingFailurePage = newValue }
    }

    private(set) var signedOut: DashboardFailurePage.SignedOut?
    private(set) var signedOutNeedsRefresh = false
    private var reconnectTask: (id: UUID, task: Task<Void, Never>)?
    private var signInProgress: GatewayBrowserSignInProgress?
    private var browserSignInRoute: (baseURL: URL, url: URL)?
    private var navigationGeneration: UInt64 = 0
    private var pendingNativeCommands: [DashboardNativeCommand] = []
    private var pendingNativeNavigation: DashboardNativeNavigation?
    var onClosed: (() -> Void)?
    var openApprovalLink: (URL) -> Void = { _ = AppActivation.shared.open($0) }
    private var documentLoad: DashboardDocumentLoad? {
        (self.window as? DashboardWindow)?.documentLoad
    }

    init(
        url: URL,
        auth: DashboardWindowAuth,
        websiteDataStore: WKWebsiteDataStore,
        isolatesReadingTabs: Bool = false,
        cookieRule: WKContentRuleList? = nil,
        membershipSigner: DashboardMembershipSigner? = nil,
        updater: UpdaterProviding? = nil,
        updateBridgeEnabled: Bool = true,
        tlsParams: GatewayTLSParams? = nil,
        browserSessionLease: DashboardBrowserSessionStore.Lease? = nil,
        gatewaySnapshot: DashboardGatewaySnapshot? = nil,
        windowTitle: String = "OpenClaw",
        windowAutosaveName: String,
        reusingWindow: NSWindow? = nil,
        requestBrowserProfileImportOffer:
        @escaping @MainActor (@escaping @MainActor () -> Bool) async -> Bool)
    {
        let shouldEnableUpdateBridge = updater?.isAvailable == true && updateBridgeEnabled
        self.gatewaySnapshot = gatewaySnapshot
        self.dashboardFrameAutosaveName = windowAutosaveName
        self.updater = updater
        self.updateBridgeEnabled = shouldEnableUpdateBridge
        self.requestBrowserProfileImportOffer = requestBrowserProfileImportOffer

        let messageHandler = DashboardMessageHandler()
        self.messageHandler = messageHandler
        let openClawIDSignIn = DashboardOpenClawIDSignIn()
        self.openClawIDSignIn = openClawIDSignIn
        let membershipHandler = membershipSigner.map { DashboardMembershipMessageHandler(url: url, sign: $0) }
        let appLinkMessageHandler = DashboardAppLinkMessageHandler()
        let deviceSettingsMessageHandler = DashboardDeviceSettingsMessageHandler()
        self.deviceSettingsMessageHandler = deviceSettingsMessageHandler
        let browserMessageHandler = DashboardBrowserMessageHandler()
        let documentHost = ControlUIDocumentHost(
            url: url,
            auth: auth,
            websiteDataStore: websiteDataStore,
            tlsParams: tlsParams,
            browserSessionLease: browserSessionLease)
        { controller in
            if let cookieRule { controller.add(cookieRule) }
            if let membershipHandler, cookieRule != nil, auth.usesBrowserIdentity {
                controller.addScriptMessageHandler(
                    membershipHandler, contentWorld: .page, name: DashboardMembershipMessageHandler.name)
            }
            for name in [
                Self.linkMessageHandlerName,
                Self.notificationsMessageHandlerName,
                Self.gatewaysMessageHandlerName,
                Self.commandsMessageHandlerName,
            ] {
                controller.add(messageHandler, name: name)
            }
            controller.add(
                appLinkMessageHandler,
                contentWorld: DashboardAppLinkMessageHandler.world,
                name: DashboardAppLinkMessageHandler.name)
            controller.addScriptMessageHandler(
                deviceSettingsMessageHandler, contentWorld: .page, name: Self.deviceSettingsMessageHandlerName)
            controller.addScriptMessageHandler(
                browserMessageHandler, contentWorld: .page, name: DashboardBrowserMessageHandler.name)
            controller.addScriptMessageHandler(
                openClawIDSignIn, contentWorld: .page, name: DashboardOpenClawIDSignIn.name)
            if shouldEnableUpdateBridge {
                // Handler presence is the Control UI feature probe; unsigned builds
                // and remote dashboards must not advertise a local app update.
                controller.add(messageHandler, name: Self.updateMessageHandlerName)
            }
            Self.installNativeChromeScript(into: controller, url: url)
            Self.installNativeAppLinkScript(into: controller, url: url)
            Self.installNativeGatewaysScript(into: controller, url: url, snapshot: gatewaySnapshot)
        }
        self.documentHost = documentHost
        self.webView = documentHost.webView

        let readingDataStore = browserSessionLease?.session == nil && !isolatesReadingTabs
            ? websiteDataStore : WKWebsiteDataStore.nonPersistent()
        let dashboardPane = Self.makeDashboardPane(webView: self.webView)
        self.nativeBrowser = DashboardNativeBrowserHost(
            dashboardWebView: self.webView,
            container: dashboardPane,
            websiteDataStore: readingDataStore,
            onStateChange: { [weak browserMessageHandler] state in
                browserMessageHandler?.owner?.publishBrowserState(state)
            })
        let preservedWindowFrame = reusingWindow?.frame
        let restoreKeyboardFocus = reusingWindow?.isKeyWindow == true
        let window = Self.makeWindow(
            contentView: dashboardPane,
            title: windowTitle,
            frameAutosaveName: windowAutosaveName,
            reusing: reusingWindow)
        super.init(window: window)
        // NSWindowController adopts its own frame state during initialization;
        // keep it aligned with the autosave name installed by makeWindow, then
        // re-correct placement in case the assignment re-applied a stale frame.
        windowFrameAutosaveName = windowAutosaveName
        if let preservedWindowFrame {
            window.setFrame(preservedWindowFrame, display: false)
        }
        WindowPlacement.ensureOnScreen(window: window, defaultSize: DashboardWindowLayout.windowSize)

        documentHost.isAvailable = { [weak self] in self?.window != nil }
        documentHost.isNativeAuthAvailable = { [weak self] in self?.hasRetainedWindow == true }
        documentHost.onAuthenticationFailure = { [weak self] error in
            self?.showFailure(
                title: "Gateway sign-in required",
                message: error.localizedDescription,
                detail: "Sign in again in Connection → Gateways.",
                present: false,
                preservingPendingCommands: true)
        }
        messageHandler.owner = self
        openClawIDSignIn.owner = self
        membershipHandler?.owner = self
        appLinkMessageHandler.owner = self
        deviceSettingsMessageHandler.owner = self
        browserMessageHandler.owner = self
        deviceSettingsMessageHandler.startObserving()
        self.webView.navigationDelegate = self
        self.webView.uiDelegate = self
        self.nativeBrowser.navigationDelegate = self
        self.nativeBrowser.uiDelegate = self
        self.nativeBrowser.onOpen = { [weak self] in
            guard let self else { return }
            self.browserProfileImportOfferIsArmed = true
            self.requestBrowserProfileImportOfferIfNeeded()
        }
        self.window?.delegate = self
        self.updateToolbarVisibility(isFullScreen: window.styleMask.contains(.fullScreen))
        self.installHistoryStateBridge()
        if restoreKeyboardFocus {
            window.makeFirstResponder(self.webView)
        }
    }

    func setUpdateBridgeEnabled(_ enabled: Bool) {
        let nextEnabled = self.updater?.isAvailable == true && enabled
        guard nextEnabled != self.updateBridgeEnabled else { return }
        self.updateBridgeEnabled = nextEnabled
        let controller = self.webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: Self.updateMessageHandlerName)
        if nextEnabled {
            controller.add(self.messageHandler, name: Self.updateMessageHandlerName)
        }
        // The handler is the dashboard's ownership probe. Notify the live page so
        // its update target stays correct when connection mode or ownership changes.
        self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
            "window.dispatchEvent(new CustomEvent('openclaw:native-update-availability-changed'))",
            url: self.currentURL))
    }

    // MARK: - WKUIDelegate

    /// Bridges JavaScript `window.confirm` calls in the embedded Control UI to a
    /// native confirmation sheet; without this callback, WebKit treats every
    /// confirm as Cancel and destructive dashboard actions silently stop.
    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable (Bool) -> Void)
    {
        guard webView === self.webView || self.nativeBrowser.owns(webView) else {
            completionHandler(false)
            return
        }
        self.documentHost.confirm(
            message: message,
            host: frame.request.url?.host,
            parent: self.window,
            completionHandler: completionHandler)
    }

    /// Bridges `<input type="file">` clicks in the embedded Control UI to a native
    /// `NSOpenPanel`; without a `WKUIDelegate`, WebKit silently drops the request
    /// and "Choose image" / file-picker buttons do nothing.
    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame _: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void)
    {
        guard webView === self.webView || self.nativeBrowser.owns(webView) else {
            completionHandler(nil)
            return
        }
        ControlUIDocumentHost.openPanel(
            parameters: parameters,
            parent: self.window,
            completionHandler: completionHandler)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith _: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures _: WKWindowFeatures) -> WKWebView?
    {
        // WebKit reaches this callback only for user-allowed new-window requests;
        // every configuration disables automatic JavaScript windows.
        guard navigationAction.targetFrame == nil,
              webView === self.webView || self.nativeBrowser.owns(webView)
        else {
            return nil
        }
        if webView === self.webView, self.handleAppLinkNavigation(navigationAction) { return nil }
        // Reading-tab new windows stay native; dashboard new windows hand off
        // to the default browser.
        switch ControlUIDocumentHost.newWindowAction(
            for: navigationAction.request.url,
            sourceIsNativeReadingTab: self.nativeBrowser.owns(webView))
        {
        case let .openTab(url):
            self.nativeBrowser.openNewWindow(url, opener: webView)
        case let .openExternal(url):
            ControlUIDocumentHost.openExternal(url)
        case .ignore:
            break
        }
        return nil
    }

    @available(*, unavailable)
    required init?(coder _: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func show(url: URL, auth: DashboardWindowAuth, updateBridgeEnabled: Bool? = nil) {
        self.update(url: url, auth: auth, updateBridgeEnabled: updateBridgeEnabled)
        self.show()
    }

    func invalidateBrowserSession(error: GatewayBrowserSessionError? = nil) {
        self.invalidateGatewayHealth()
        if let url = self.webView.url, ControlUIDocumentHost.isTrustedLinkSource(url, dashboardURL: self.currentURL) {
            self.browserSignInRoute = (self.currentURL, url)
        }
        if self.signedOut != nil {
            self.signedOutNeedsRefresh = true
            return
        }
        self.nativeBrowser.dispose()
        showFailure(
            title: error == .expired ? "Gateway sign-in expired" : "Gateway reconnecting",
            message: error?.localizedDescription ?? "The saved Gateway sign-in changed.",
            detail: "Reconnect in Connection → Gateways.",
            present: false,
            preservingPendingCommands: true)
    }

    /// Swap the dashboard to a new gateway endpoint without reordering the window:
    /// re-injects the native auth script for the new origin and reloads. Used when
    /// the remote tunnel is recreated on a new local port while the window stays
    /// open; ordering the window front here would steal focus on background
    /// tunnel recreation.
    func update(
        url: URL, auth: DashboardWindowAuth, updateBridgeEnabled: Bool? = nil, restoringRoute: URL? = nil)
    {
        let shouldReload = Self.shouldReloadDashboard(
            currentURL: self.currentURL,
            newURL: url,
            currentAuth: self.auth,
            newAuth: auth,
            hasUsableDocument: self.retiredDocumentURL == nil &&
                (self.documentHost.hasLiveContent || self.webView.isLoading || self.documentHost.pendingLoad != nil),
            isShowingFailurePage: self.isShowingFailurePage)
        self.currentURL = url
        self.auth = auth
        if let updateBridgeEnabled {
            self.setUpdateBridgeEnabled(updateBridgeEnabled)
        }
        if shouldReload {
            self.refreshNativeScripts()
            let route = (restoringRoute ?? self.retiredDocumentURL)
                .flatMap { ControlUIDocumentHost.isTrustedLinkSource($0, dashboardURL: url) ? $0 : nil }
            self.load(route ?? url)
        }
        self.requestBrowserProfileImportOfferIfNeeded()
    }

    /// Miniaturized windows report `isVisible == false` but must still follow
    /// endpoint changes so deminiaturizing does not land on a dead port.
    var isWindowOpen: Bool {
        guard let window, !self.isHiddenForExperience else { return false }
        return window.isVisible || window.isMiniaturized
    }

    var isHiddenForExperience: Bool {
        (self.window as? DashboardWindow)?.isHiddenForExperience == true
    }

    var hasRetainedWindow: Bool {
        guard let window = self.window as? DashboardWindow else { return false }
        return window.lifetime != .inactive
    }

    var isUnshownPreload: Bool {
        (self.window as? DashboardWindow)?.lifetime == .preloaded
    }

    /// A window that was never shown keeps the experience-hidden lifetime until `show()`.
    func retainHidden() {
        (self.window as? DashboardWindow)?.isHiddenForExperience = true
        (self.window as? DashboardWindow)?.lifetime = .preloaded
    }

    func hideForExperience() {
        guard let window else { return }
        self.openClawIDSignIn.cancel()
        // Keep the document and drafts, but retire actions admitted by the
        // outgoing experience before a delayed lookup can show it again.
        (window as? DashboardWindow)?.isHiddenForExperience = self.hasRetainedWindow
        self.onUnreadSessionsChanged?(0)
        self.publishUnreadBadgeOwnership()
        (window as? DashboardWindow)?.lifetimeRevision &+= 1
        (self.window as? DashboardWindow)?.userIntentGeneration &+= 1
        self.notificationSourceID = UUID().uuidString
        self.pendingGatewaySwitch = nil
        _ = self.takePendingNativeActions()
        self.reconnectTask?.task.cancel()
        self.reconnectTask = nil
        self.browserSignInRoute = nil
        self.deviceSettingsMessageHandler.stopObserving()
        if window.isMiniaturized { AppActivation.shared.deminiaturize(window: window) }
        window.isExcludedFromWindowsMenu = true
        window.orderOut(nil)
    }

    func show() {
        (self.window as? DashboardWindow)?.lifetime = .opened
        if let route = self.retiredDocumentURL { self.load(route) }
        if let window = self.window as? DashboardWindow, window.isHiddenForExperience {
            window.isHiddenForExperience = false
            // The retained page missed browser state changes while it was hidden.
            self.publishBrowserState(self.nativeBrowser.state)
        }
        self.window?.isExcludedFromWindowsMenu = false
        self.deviceSettingsMessageHandler.startObserving()
        if let window {
            let frame = window.frame
            if frame.width < DashboardWindowLayout.windowMinSize.width ||
                frame.height < DashboardWindowLayout.windowMinSize.height
            {
                window.setFrame(WindowPlacement.centeredFrame(size: DashboardWindowLayout.windowSize), display: false)
            }
        }
        // Give the document keyboard input before AppKit shows the window. Otherwise its
        // initial key-view traversal selects the first link in an already loaded page.
        window?.makeFirstResponder(self.webView)
        AppActivation.shared.showWindow(controller: self)
        AppActivation.shared.makeKeyAndOrderFront(window: window)
        AppActivation.shared.orderFrontRegardless(window: window)
        AppActivation.shared.activate()
        self.requestBrowserProfileImportOfferIfNeeded()
        self.refreshGatewayHealth()
    }

    func closeDashboard() {
        // Manager teardown must close even while a modal sheet disables the close button.
        self.window?.close()
    }

    func detachWindowForReplacement() -> NSWindow? {
        guard let window else { return nil }
        // Route changes replace the privileged document, not its native shell;
        // detaching first transfers AppKit ownership without a close/focus cycle.
        self.reconnectTask?.task.cancel()
        self.reconnectTask = nil
        self.browserSignInRoute = nil
        self.documentHost.retirePendingLoad()
        self.deviceSettingsMessageHandler.stopObserving()
        self.retireDashboardDocument()
        self.nativeBrowser.dispose()
        self.documentHost.hasLiveContent = false
        self.invalidateGatewayHealth()
        self.onGatewayHealthChanged = nil
        self.onUnreadSessionsChanged = nil
        self.onClosed = nil
        window.delegate = nil
        window.saveFrame(usingName: self.dashboardFrameAutosaveName)
        windowFrameAutosaveName = ""
        self.window = nil
        return window
    }

    private func retireDashboardDocument() {
        self.openClawIDSignIn.cancel()
        guard self.retiredDocumentURL == nil else { return }
        self.webView.stopLoading()
        guard self.auth.usesNativeDevice, self.isTrustedDashboardDocument else { return }
        self.retiredDocumentURL = self.webView.url ?? self.currentURL
        // stopLoading only cancels navigation; a retained closed page otherwise keeps reconnecting
        // even though its native auth owner has already withdrawn this window's authority.
        self.documentHost.retireDocument()
        self.webView.loadHTMLString("", baseURL: nil)
    }

    private func load(_ url: URL) {
        self.openClawIDSignIn.cancel()
        self.retiredDocumentURL = nil
        self.invalidateGatewayHealth()
        self.nativeCommandsReady = false
        // Every document load of a private chat must enter the signed-in app shell.
        self.documentHost.load(WebChatRoute.documentURL(for: url, baseURL: self.currentURL))
    }

    func reloadDashboard() {
        guard self.pendingGatewaySwitch == nil else { return }
        if self.isShowingFailurePage {
            DashboardManager.shared.recoverDashboard(self)
        } else if self.isTrustedDashboardDocument {
            // A WebKit reload of a private chat would request the public reader.
            if let url = self.webView.url, WebChatRoute.documentURL(for: url, baseURL: self.currentURL) != url {
                self.load(url)
            } else {
                self.webView.reload()
            }
        }
    }

    private func requestBrowserProfileImportOfferIfNeeded() {
        guard !self.isHiddenForExperience,
              self.browserProfileImportOfferIsArmed,
              self.nativeBrowser.hasTabs,
              !self.didRequestBrowserProfileImportOffer
        else { return }
        if self.browserProfileImportOfferRequestIsInFlight {
            // Gateway readiness can arrive while the status poll awaits transport.
            // Latch one retry so in-flight dedupe does not discard that reconnect signal.
            self.browserProfileImportOfferRetryPending = true
            return
        }
        self.browserProfileImportOfferRequestIsInFlight = true
        Task { [weak self] in
            guard let self else { return }
            let didApply = await self.requestBrowserProfileImportOffer { [weak self] in
                guard let self else { return false }
                return !self.isHiddenForExperience && self.browserProfileImportOfferIsArmed &&
                    self.nativeBrowser.hasTabs &&
                    !self.didRequestBrowserProfileImportOffer
            }
            self.browserProfileImportOfferRequestIsInFlight = false
            let shouldRetry = self.browserProfileImportOfferRetryPending && !didApply
            self.browserProfileImportOfferRetryPending = false
            if didApply {
                self.didRequestBrowserProfileImportOffer = true
            } else if shouldRetry {
                self.requestBrowserProfileImportOfferIfNeeded()
            }
        }
    }

    func handleOnboardingCompletion() {
        // A Mac tab opened before onboarding leaves the one-shot armed. Retry at
        // the eligibility transition so it does not depend on later navigation.
        self.requestBrowserProfileImportOfferIfNeeded()
    }

    fileprivate func receiveMessage(_ message: WKScriptMessage) {
        switch message.name {
        case Self.notificationsMessageHandlerName:
            self.receiveNotificationsMessage(message)
            return
        case Self.gatewaysMessageHandlerName:
            self.receiveGatewaysMessage(message)
            return
        default: break
        }
        // The page-world handler is privileged. Accept only the main frame of
        // the current Control UI path; reading tabs never receive it.
        guard message.webView === self.webView,
              message.frameInfo.isMainFrame,
              ControlUIDocumentHost.isTrustedLinkSource(message.frameInfo.request.url, dashboardURL: self.currentURL)
        else { return }
        switch message.name {
        case Self.linkMessageHandlerName:
            guard let url = Self.linkRequest(from: message.body) else { return }
            // Older Control UI bundles still post inline; Mac tabs now use openclawBrowser.
            ControlUIDocumentHost.openExternal(url)
        case Self.updateMessageHandlerName:
            guard Self.isStartUpdateRequest(message.body), let updater else { return }
            // Eligibility is cached at setup; update.channel or launchd ownership may have changed.
            guard DashboardManager.updateBridgeEnabled(mode: AppStateStore.shared.connectionMode) else {
                self.setUpdateBridgeEnabled(false)
                // Return this click to the Gateway updater after withdrawing the native bridge.
                self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
                    "window.dispatchEvent(new CustomEvent('openclaw:native-update-declined'))",
                    url: self.currentURL))
                return
            }
            updater.checkForUpdates(nil)
        case Self.commandsMessageHandlerName:
            self.refreshNativeCommandReadiness()
        default: break
        }
    }

    static func isStartUpdateRequest(_ body: Any) -> Bool {
        guard let payload = body as? [String: Any] else { return false }
        return payload["type"] as? String == "start-update"
    }

    static func linkRequest(from body: Any) -> URL? {
        guard let payload = body as? [String: Any],
              payload["type"] as? String == "open-link",
              let rawURL = payload["url"] as? String,
              let url = URL(string: rawURL),
              let target = payload["target"] as? String
        else {
            return nil
        }
        switch target {
        case "inline":
            guard ControlUIDocumentHost.isHTTPURL(url) else { return nil }
        case "external":
            guard ControlUIDocumentHost.isExternalURL(url) else { return nil }
        default:
            return nil
        }
        return url
    }

    func refreshNativeScripts() {
        let controller = self.webView.configuration.userContentController
        controller.removeAllUserScripts()
        self.documentHost.installDocumentScripts()
        Self.installNativeChromeScript(into: controller, url: self.currentURL)
        Self.installNativeAppLinkScript(into: controller, url: self.currentURL)
        Self.installNativeGatewaysScript(into: controller, url: self.currentURL, snapshot: self.gatewaySnapshot)
        self.documentHost.installNativeAuthScript()
    }

    private func installHistoryStateBridge() {
        self.historyObservations = [\DashboardWebView.canGoBack, \.canGoForward].map { keyPath in
            self.webView.observe(keyPath, options: [.initial, .new]) { [weak self] _, _ in
                Task { @MainActor in
                    self?.publishNativeHistoryState()
                }
            }
        }
    }

    private func publishNativeHistoryState() {
        let canGoBack = self.webView.canGoBack ? "true" : "false"
        let canGoForward = self.webView.canGoForward ? "true" : "false"
        self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
            """
            window.__OPENCLAW_NATIVE_HISTORY__ = {canGoBack:\(canGoBack),canGoForward:\(canGoForward)};
            window.dispatchEvent(new CustomEvent('openclaw:native-history-state', \
            {detail:window.__OPENCLAW_NATIVE_HISTORY__}));
            """, url: self.currentURL))
    }

    private var activeNavigationWebView: WKWebView {
        var responderView = window?.firstResponder as? NSView
        while let view = responderView {
            if let tab = view as? DashboardBrowserTab, self.nativeBrowser.owns(tab.webView) {
                return tab.webView
            }
            responderView = view.superview
        }
        return self.webView
    }

    static func makeDashboardPane(webView: NSView) -> NSView {
        let container = NSView()
        // WebKit resizes the inspected view directly when its inspector docks.
        // Keep the dashboard frame flexible so layout preserves the docked split.
        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)
        return container
    }

    private static func makeWindow(
        contentView: NSView,
        title: String,
        frameAutosaveName: String,
        reusing existingWindow: NSWindow?) -> NSWindow
    {
        let window = existingWindow ?? DashboardWindow(
            contentRect: NSRect(origin: .zero, size: DashboardWindowLayout.windowSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false)
        let existingFrame = existingWindow?.frame
        let container = DashboardWindowContentView(frame: NSRect(origin: .zero, size: DashboardWindowLayout.windowSize))
        contentView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(contentView)
        // WebKit restores the web view superview's constraints after fullscreen exit, even after window reuse.
        BrowserProfileImportBannerView.install(in: container)
        let topDragRegion = DashboardWindowDragRegionView()
        topDragRegion.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(topDragRegion)
        let topRightDragRegion = DashboardWindowDragRegionView()
        topRightDragRegion.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(topRightDragRegion)
        NSLayoutConstraint.activate([
            contentView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            contentView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            contentView.topAnchor.constraint(equalTo: container.topAnchor),
            contentView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            topDragRegion.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 78),
            topDragRegion.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -380),
            topDragRegion.topAnchor.constraint(equalTo: container.topAnchor),
            // Thin edge strip only: the web UI has no desktop topbar row, so a
            // taller region would swallow clicks meant for the top of the
            // content column (chat thread, page headers). The web titlebar
            // toolbar owns the larger drag surface beside the traffic lights.
            topDragRegion.heightAnchor.constraint(equalToConstant: 12),
            topRightDragRegion.leadingAnchor.constraint(equalTo: topDragRegion.trailingAnchor),
            topRightDragRegion.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -8),
            topRightDragRegion.topAnchor.constraint(equalTo: container.topAnchor),
            topRightDragRegion.heightAnchor.constraint(equalToConstant: 6),
        ])
        window.title = title
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        // Keep AppKit's traffic lights and the web titlebar on the same centerline.
        // DashboardWindowLayout supplies this style and the CSS row height.
        window.toolbar = NSToolbar(identifier: "DashboardWindowTitlebar")
        window.toolbarStyle = DashboardWindowLayout.toolbarStyle
        window.titlebarSeparatorStyle = .none
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
        // The singleton manager, not AppKit state restoration, owns this window.
        window.isRestorable = false
        window.hasShadow = true
        window.backgroundColor = .windowBackgroundColor
        window.isOpaque = true
        let viewController = NSViewController()
        viewController.view = container
        window.contentViewController = viewController
        if existingWindow == nil {
            window.center()
        }
        window.minSize = DashboardWindowLayout.windowMinSize
        // Autosave restore first, placement correction last: a frame saved on
        // a since-disconnected monitor must not leave the window off-screen.
        window.setFrameAutosaveName(frameAutosaveName)
        if let existingFrame {
            window.setFrame(existingFrame, display: false)
        } else {
            WindowPlacement.ensureOnScreen(window: window, defaultSize: DashboardWindowLayout.windowSize)
        }
        return window
    }

    private func showLoadFailure(_ error: Error) {
        let nsError = error as NSError
        if ControlUIDocumentHost.shouldIgnoreDashboardPolicyInterruption(
            nsError, isShowingFailurePage: self.isShowingFailurePage)
        { return }
        // A cancelled provisional navigation never commits, so the prior
        // document survives and stays command-capable; clearing live state
        // here would queue native commands forever with no reload to flush.
        if self.documentHost.consumeDownloadPolicyInterruption(nsError) ||
            (nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled)
        {
            // A finish deferred for this successor belongs to the document that survives,
            // unless that is a failure page (about:blank HTML), which still needs a reload.
            if self.deferredFinishSourceID == self.notificationSourceID, !self.webView.isLoading,
               !self.isShowingFailurePage, self.webView.url?.scheme?.lowercased().hasPrefix("http") == true
            {
                self.finishDocument()
                return
            }
            refreshNativeCommandReadiness()
            refreshGatewayHealth()
            return
        }
        let detail = if self.auth.usesBrowserIdentity, nsError.domain == NSURLErrorDomain,
                        [NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorCannotConnectToHost]
                            .contains(nsError.code)
        {
            String(localized: """
            Sign-in uses this web address, not your SSH connection. Connect this Mac to a network \
            that can reach it, then choose Reload.
            """)
        } else {
            String(localized: "Choose Reload to try again.")
        }
        self.showDashboardFailure(error, message: error.localizedDescription, detail: detail)
    }

    private func showDashboardFailure(_ error: Error, message: String, detail: String) {
        self.finishDocumentLoad(.failure(error))
        prepareForFailure()
        let urlDescription = GatewayEndpointStore.diagnosticURLString(for: self.currentURL)
        dashboardWindowLogger.error(
            """
            dashboard load failed url=\(urlDescription, privacy: .public) \
            error=\(error.localizedDescription, privacy: .public)
            """)
        let html = DashboardFailurePage.html(
            title: String(localized: "OpenClaw unavailable"),
            message: message,
            detail: detail,
            url: self.currentURL)
        self.webView.loadHTMLString(html, baseURL: nil)
    }
}

extension DashboardWindowController {
    private func prepareForFailure(preservingPendingCommands: Bool = false) {
        self.shownIssue = nil
        self.retiredDocumentURL = nil
        self.finishDocumentLoad(.failure(URLError(.cannotLoadFromNetwork)))
        self.deferredFinishSourceID = nil
        self.documentHost.retirePendingLoad()
        self.invalidateGatewayHealth()
        self.documentHost.hasLiveContent = false
        self.nativeCommandsReady = false
        self.isShowingFailurePage = true
        self.navigationGeneration &+= 1
        // A pending picker owns its successor's actions, independent of the failing document.
        guard self.pendingGatewaySwitch == nil else { return }
        // Transient reconnects retain generic commands; route-specific navigation expires.
        if !preservingPendingCommands {
            self.pendingNativeCommands = []
        }
        self.pendingNativeNavigation = nil
    }

    func showFailure(
        title: String,
        message: String,
        detail: String? = nil,
        present: Bool = true,
        preservingPendingCommands: Bool = false,
        issue: MacOpenClawIDConnectionIssue? = nil)
    {
        self.signedOut = nil
        self.showFailureHTML(
            DashboardFailurePage.html(
                title: title,
                message: message,
                detail: detail,
                url: nil,
                primaryButton: issue.flatMap(DashboardFailurePage.buttons),
                reloadLabel: issue?.label(.tryAgain),
                offersSettings: issue?.secondaryAction == nil,
                isNextStep: issue?.isNextStep == true),
            present: present,
            preservingPendingCommands: preservingPendingCommands)
        self.shownIssue = issue
    }

    func showIssue(_ issue: MacOpenClawIDConnectionIssue) {
        self.showFailure(
            title: issue.title,
            message: issue.message,
            detail: issue.details.joined(separator: " ").nonEmpty,
            present: false,
            preservingPendingCommands: true,
            issue: issue)
    }

    func showRemoval(_ removal: MacOpenClawIDRemoval, present: Bool = true) {
        self.signedOut = nil
        self.showFailureHTML(DashboardFailurePage.html(removal: removal), present: present)
    }

    func showSignedOut(_ page: DashboardFailurePage.SignedOut, present: Bool, autoStart: Bool) {
        self.signedOut = page
        self.signedOutNeedsRefresh = false
        self.showFailureHTML(DashboardFailurePage.html(signedOut: page), present: present)
        if autoStart { self.reconnectGateway(page.target) }
    }

    func reconnectGateway(_ target: DashboardGatewayTarget) {
        if self.signedOut == nil {
            self.reconnectLiveDashboard(target)
            return
        }
        guard let page = self.signedOut, page.target == target,
              case let .profile(id) = target, self.reconnectTask == nil else { return }
        self.showFailureHTML(DashboardFailurePage.html(signedOut: page, signingIn: true), present: false)
        let attempt = UUID()
        let progress = GatewayBrowserSignInProgress()
        self.signInProgress = progress
        progress.onChange = { [weak self, weak progress] in
            guard let self, let progress, self.reconnectTask?.id == attempt, self.isWindowOpen else { return }
            self.showFailureHTML(DashboardFailurePage.html(
                signedOut: page,
                signingIn: true,
                browserAttempt: progress.canOpenBrowser ? attempt : nil,
                error: progress.error), present: false)
        }
        let task = Task { @MainActor [weak self] in
            do {
                try await GatewayBrowserSignInCoordinator.reconnectGateway(id: id, progress: progress)
                // The profile-store notification replaces this document in its existing window.
            } catch {
                guard let self, self.reconnectTask?.id == attempt, self.isWindowOpen else { return }
                self.reconnectTask = nil
                self.signedOut = page
                self.showFailureHTML(
                    DashboardFailurePage.html(signedOut: page, error: error.localizedDescription), present: false)
            }
        }
        self.reconnectTask = (attempt, task)
    }

    private func reconnectLiveDashboard(_ target: DashboardGatewayTarget) {
        guard self.isWindowOpen, self.pendingGatewaySwitch == nil, self.reconnectTask == nil,
              self.auth.usesBrowserIdentity,
              let url = self.webView.url, ControlUIDocumentHost.isTrustedLinkSource(url, dashboardURL: self.currentURL)
        else { return }
        guard self.documentHost.browserSession != nil else {
            // Chrome and WebKit have separate cookies. Identity redirects must
            // return to this WebKit store, retaining the requested chat route.
            self.load(url)
            return
        }
        guard case let .profile(id) = target else { return }
        self.browserSignInRoute = (self.currentURL, url)
        let attempt = UUID()
        let task = Task { @MainActor [weak self] in
            do {
                try Task.checkCancellation()
                try await GatewayBrowserOnboardingController.withSignInProgress { [weak self] progress in
                    guard let self, self.reconnectTask?.id == attempt, self.isWindowOpen,
                          self.pendingGatewaySwitch == nil else { throw CancellationError() }
                    try await GatewayBrowserSignInCoordinator.reconnectGateway(id: id, progress: progress)
                }
                guard let self, self.reconnectTask?.id == attempt else { return }
                self.reconnectTask = nil
            } catch {
                guard let self, self.reconnectTask?.id == attempt else { return }
                self.reconnectTask = nil
                self.browserSignInRoute = nil
                guard self.isWindowOpen, !(error is CancellationError) else { return }
                DashboardManager.shared.presentGatewayError(
                    error, title: String(localized: "Gateway sign-in"), over: self.window)
            }
        }
        self.reconnectTask = (attempt, task)
    }

    func browserSignInReturnURL(session: GatewayBrowserSession?, dashboardURL: URL) -> URL? {
        guard let route = self.browserSignInRoute,
              let previous = self.documentHost.browserSession, let session,
              previous.browserDataPrincipal == session.browserDataPrincipal,
              DashboardManager.notificationRoute(route.baseURL) == DashboardManager.notificationRoute(dashboardURL),
              ControlUIDocumentHost.isTrustedLinkSource(route.url, dashboardURL: dashboardURL)
        else { return nil }
        return route.url
    }

    func cancelGatewayReconnect(_ target: DashboardGatewayTarget) {
        guard let page = self.signedOut, page.target == target, let reconnectTask else { return }
        self.reconnectTask = nil
        reconnectTask.task.cancel()
        self.showFailureHTML(
            DashboardFailurePage.html(signedOut: page, error: String(localized: "Sign-in cancelled. Try again.")),
            present: false)
    }

    func openGatewaySignInBrowser(_ target: DashboardGatewayTarget, attempt: UUID) {
        guard self.signedOut?.target == target, self.reconnectTask?.id == attempt,
              let progress = self.signInProgress, let action = progress.handoff else { return }
        progress.openBrowser(action)
    }

    private func showFailureHTML(
        _ html: String, present: Bool, preservingPendingCommands: Bool = false)
    {
        let pendingNavigation = self.signedOut == nil ? nil : self.pendingNativeNavigation
        self.prepareForFailure(preservingPendingCommands: preservingPendingCommands || self.signedOut != nil)
        self.pendingNativeNavigation = pendingNavigation
        if self.signedOut == nil { self.currentURL = URL(string: "about:blank")! }
        self.auth = .unauthenticated
        self.setUpdateBridgeEnabled(false)
        self.refreshNativeScripts()
        self.webView.stopLoading()
        self.webView.loadHTMLString(html, baseURL: nil)
        if present {
            self.show()
        }
    }

    typealias PendingNativeActions = (commands: [DashboardNativeCommand], navigation: DashboardNativeNavigation?)

    func takePendingNativeActions() -> PendingNativeActions {
        defer {
            self.pendingNativeCommands = []
            self.pendingNativeNavigation = nil
            self.navigationGeneration &+= 1
        }
        return (self.pendingNativeCommands, self.pendingNativeNavigation)
    }

    func restorePendingNativeActions(_ actions: PendingNativeActions, preservingNavigation: Bool) {
        // Transfer already admitted intent without advancing the native window's generation again.
        self.pendingNativeCommands = actions.commands
        self.pendingNativeNavigation = preservingNavigation ? actions.navigation : nil
    }

    func retirePendingSessionCommands() {
        self.pendingNativeCommands.removeAll(where: \.supersedesPendingNavigation)
        self.browserSignInRoute = nil
    }

    var pendingGatewaySwitch: DashboardGatewaySwitchIntent? {
        get { (window as? DashboardWindow)?.pendingGatewaySwitch }
        set {
            guard let window = self.window as? DashboardWindow else { return }
            let wasPending = window.pendingGatewaySwitch != nil
            window.pendingGatewaySwitch = newValue
            if wasPending != (newValue != nil) {
                self.updateFailureReloadProgress()
                if wasPending {
                    self.refreshGatewayHealth()
                } else {
                    self.onUnreadSessionsChanged?(0)
                }
            }
        }
    }

    private func updateFailureReloadProgress() {
        guard self.isShowingFailurePage, self.signedOut == nil,
              self.webView.url?.absoluteString == "about:blank" else { return }
        self.webView.evaluateJavaScript(DashboardFailurePage.reloadProgressScript(
            isReloading: self.pendingGatewaySwitch != nil))
    }

    func navigateBack() {
        self.nativeBrowser.goBack(in: self.activeNavigationWebView)
    }

    func navigateForward() {
        self.nativeBrowser.goForward(in: self.activeNavigationWebView)
    }

    fileprivate func closeFocusedPanelOrWindow() {
        guard let window else { return }
        guard self.canDispatchNativeCommands else {
            window.performClose(nil)
            return
        }
        let sourceID = self.notificationSourceID
        let intent = self.windowIntentGeneration
        let lifetime = self.windowLifetimeRevision
        let browserScope = self.nativeBrowser.presentationScope(for: self.activeNavigationWebView)
        let detail = browserScope.map { "{browserScope:\(WebViewJavaScriptSupport.jsValue($0))}" } ?? "null"
        let script = ControlUIDocumentHost.scopedDashboardScript("""
        return !window.dispatchEvent(new CustomEvent('openclaw:native-close-focused-panel', {
          cancelable: true, detail: \(detail)
        }));
        """, url: self.currentURL)
        Task { @MainActor [weak self, weak window] in
            guard let self, let window else { return }
            let handled = try? await self.webView.evaluateJavaScript(script)
            // A delayed reply must not close a replacement/reopened window or a
            // new document. Close intent is never queued for a future dashboard.
            guard self.window === window, self.notificationSourceID == sourceID,
                  self.windowIntentGeneration == intent, self.windowLifetimeRevision == lifetime,
                  !self.webView.isLoading, handled as? Bool != true else { return }
            window.performClose(nil)
        }
    }

    /// Commands are deliverable when a document is live or a load is in flight
    /// (the queue flushes when the shell is ready). A failure page, or a terminally
    /// cancelled load with no successor, needs a reload before dispatch —
    /// otherwise queued ⌘N/⌘K would wait on a `didFinish` that never comes.
    var canDeliverNativeCommands: Bool {
        self.retiredDocumentURL == nil && !self.isShowingFailurePage &&
            (self.documentHost.hasLiveContent || self.webView.isLoading || self.documentHost.pendingLoad != nil)
    }

    private var isTrustedDashboardDocument: Bool {
        ControlUIDocumentHost.isTrustedLinkSource(self.webView.url, dashboardURL: self.currentURL)
    }

    var canDispatchNativeCommands: Bool {
        self.documentHost.hasLiveContent && self.pendingGatewaySwitch == nil && self.isTrustedDashboardDocument &&
            self.nativeCommandsReady
    }

    private func refreshNativeCommandReadiness() {
        let sourceID = self.notificationSourceID
        let sourceURL = self.currentURL
        let allowsLegacyReadiness = !self.auth.usesBrowserIdentity
        Task { @MainActor [weak self] in
            guard let self else { return }
            // Messages only wake the read. A previous same-URL document cannot
            // attest that the currently displayed sign-in page has command listeners.
            let readiness = try? await self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
                """
                // Current HTML declares false before asynchronous shell startup.
                // Signal-less shared-credential bundles keep document-load delivery.
                return window.__OPENCLAW_NATIVE_COMMANDS_READY__ === true ||
                  (\(allowsLegacyReadiness) && window.__OPENCLAW_NATIVE_COMMANDS_READY__ === undefined);
                """,
                url: sourceURL)) as? Bool
            guard self.notificationSourceID == sourceID, self.currentURL == sourceURL,
                  !self.webView.isLoading else { return }
            self.nativeCommandsReady = readiness == true
            self.flushReadyNativeActions()
            if self.nativeCommandsReady {
                self.finishDocumentLoad(.success(()))
            }
        }
    }

    /// The document keeps its session list current in the background only while it owns the badge.
    private var unreadBadgeOwnershipScript: String {
        let ownsBadge = self.onUnreadSessionsChanged != nil && self.hasRetainedWindow &&
            !self.isHiddenForExperience && !self.isUnshownPreload
        return """
        const ownsBadge = \(ownsBadge);
        if (Boolean(window.__OPENCLAW_NATIVE_UNREAD_BADGE__) !== ownsBadge) {
          window.__OPENCLAW_NATIVE_UNREAD_BADGE__ = ownsBadge;
          window.dispatchEvent(new Event('openclaw:native-unread-badge-changed'));
        }
        """
    }

    /// Closing or hiding the window can retain its document, so tell it before it is retired.
    private func publishUnreadBadgeOwnership() {
        guard self.documentHost.hasLiveContent, self.isTrustedDashboardDocument else { return }
        self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
            self.unreadBadgeOwnershipScript, url: self.currentURL))
    }

    func refreshGatewayHealth() {
        self.gatewayHealthReadRevision &+= 1
        guard self.documentHost.hasLiveContent, self.hasRetainedWindow, self.documentHost.hasCurrentBrowserSession,
              !self.isShowingFailurePage, !self.webView.isLoading, self.isTrustedDashboardDocument,
              let window else { return }
        let revision = self.gatewayHealthReadRevision
        let sourceID = self.notificationSourceID
        let sourceURL = self.currentURL
        let lifetime = self.windowLifetimeRevision
        // A wake-up carries no health evidence: read the current main document,
        // even when a retired same-URL document sent the message.
        let script = ControlUIDocumentHost.scopedDashboardScript(
            """
            \(self.unreadBadgeOwnershipScript)
            return window.__OPENCLAW_NATIVE_GATEWAY_HEALTH__;
            """,
            url: sourceURL)
        self.webView.evaluateJavaScript(script) { [weak self, weak window] value, _ in
            guard let self, let window, self.window === window,
                  self.gatewayHealthReadRevision == revision, self.notificationSourceID == sourceID,
                  self.windowLifetimeRevision == lifetime, self.currentURL == sourceURL,
                  self.documentHost.hasLiveContent, self.hasRetainedWindow, self.documentHost.hasCurrentBrowserSession,
                  !self.isShowingFailurePage, !self.webView.isLoading, self.isTrustedDashboardDocument
            else { return }
            // The web connection can change independently of the native picker.
            // Its health must never be attributed to this window's saved Gateway.
            guard let report = value as? [String: Any], let expectedURL = self.auth.gatewayUrl,
                  report["gatewayUrl"] as? String == expectedURL
            else {
                self.setGatewayHealth(nil)
                return
            }
            let health = (report["health"] as? String).flatMap(DashboardGatewayHealth.init(rawValue:))
            self.setGatewayHealth(health, unreadSessions: report["unreadSessions"] as? NSNumber)
        }
    }

    private func invalidateGatewayHealth() {
        self.gatewayHealthReadRevision &+= 1
        self.setGatewayHealth(nil)
    }

    private func setGatewayHealth(_ health: DashboardGatewayHealth?, unreadSessions: NSNumber? = nil) {
        if let onUnreadSessionsChanged {
            if health == .ok, self.pendingGatewaySwitch == nil, !self.isHiddenForExperience, !self.isUnshownPreload,
               let unreadSessions, CFGetTypeID(unreadSessions) != CFBooleanGetTypeID(),
               let count = Int(exactly: unreadSessions), count > 0
            {
                onUnreadSessionsChanged(count)
            } else {
                onUnreadSessionsChanged(0)
            }
        }
        guard self.gatewayHealth != health else { return }
        self.gatewayHealth = health
        self.onGatewayHealthChanged?()
    }

    private func flushReadyNativeActions() {
        guard self.canDispatchNativeCommands else { return }
        self.flushPendingNativeCommands()
        self.flushPendingNativeNavigation()
    }

    func windowDidEnterFullScreen(_: Notification) {
        self.updateToolbarVisibility(isFullScreen: true)
    }

    func windowDidExitFullScreen(_: Notification) {
        self.updateToolbarVisibility(isFullScreen: false)
    }

    func windowDidBecomeKey(_: Notification) {
        self.publishWindowActivity()
    }

    func windowDidResignKey(_: Notification) {
        self.publishWindowActivity()
    }

    func windowDidChangeOcclusionState(_: Notification) {
        self.publishWindowActivity()
    }

    func windowDidMiniaturize(_: Notification) {
        self.publishWindowActivity()
    }

    func windowDidDeminiaturize(_: Notification) {
        self.publishWindowActivity()
    }

    private func publishWindowActivity() {
        guard self.documentHost.hasLiveContent, self.isTrustedDashboardDocument,
              let window = self.window else { return }
        let active = window.isKeyWindow && window.isVisible && !window.isMiniaturized &&
            window.occlusionState.contains(.visible)
        self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
            "document.documentElement.dataset.nativeWindowActive = '\(active)';", url: self.currentURL))
    }

    func windowDidUpdate(_: Notification) {
        // Full-screen transitions can finish laying out AppKit's traffic lights
        // after the web view's bounds have stopped changing.
        self.publishNativeTitlebarInset()
    }

    private func publishNativeTitlebarInset() {
        guard self.documentHost.hasLiveContent, self.isTrustedDashboardDocument,
              let window = self.window else { return }
        let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        guard let trailingEdge = buttons.compactMap({ window.standardWindowButton($0) })
            .map({ self.webView.convert($0.bounds, from: $0).maxX }).max() else { return }
        // AppKit controls vary with toolbar style and OS. Their measured edge is
        // in view points; the hosted controls use CSS pixels at the page's zoom.
        let inset = (trailingEdge - self.webView.bounds.minX) / self.webView.pageZoom +
            DashboardWindowLayout.titlebarControlsGap
        guard self.lastPublishedNativeTitlebarInset != inset else { return }
        self.lastPublishedNativeTitlebarInset = inset
        self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
            """
            document.documentElement.style.setProperty('--openclaw-native-controls-inset', "\(inset)px");
            """, url: self.currentURL))
    }

    private func updateToolbarVisibility(isFullScreen: Bool) {
        // Apply completed transitions; failed transitions keep their previous chrome.
        // Reused windows also pass through this owner during initialization.
        self.window?.toolbar?.isVisible = !isFullScreen
    }

    func windowWillClose(_: Notification) {
        (self.window as? DashboardWindow)?.lifetime = .inactive
        self.publishUnreadBadgeOwnership()
        self.openClawIDSignIn.cancel()
        self.finishDocumentLoad(.failure(CancellationError()))
        self.reconnectTask?.task.cancel()
        self.reconnectTask = nil
        self.browserSignInRoute = nil
        self.documentHost.retirePendingLoad()
        (self.window as? DashboardWindow)?.lifetimeRevision &+= 1
        (self.window as? DashboardWindow)?.isHiddenForExperience = false
        self.deviceSettingsMessageHandler.stopObserving()
        (self.window as? DashboardWindow)?.userIntentGeneration &+= 1
        self.navigationGeneration &+= 1
        self.documentHost.hasLiveContent = false
        self.nativeCommandsReady = false
        self.invalidateGatewayHealth()
        self.pendingNativeCommands = []
        self.pendingNativeNavigation = nil
        self.pendingGatewaySwitch = nil
        self.retireDashboardDocument()
        self.nativeBrowser.dispose()
        self.onClosed?()
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void)
    {
        guard webView === self.webView else {
            decisionHandler(.deny)
            return
        }
        let mediaTypes: [AVMediaType]
        switch type {
        case .camera:
            mediaTypes = [.video]
        case .microphone:
            mediaTypes = [.audio]
        case .cameraAndMicrophone:
            mediaTypes = [.video, .audio]
        @unknown default:
            decisionHandler(.deny)
            return
        }
        guard frame.isMainFrame,
              ControlUIDocumentHost.isTrustedMediaCaptureOrigin(
                  protocol: origin.protocol,
                  host: origin.host,
                  port: origin.port,
                  dashboardURL: self.currentURL)
        else {
            decisionHandler(ControlUIDocumentHost.mediaCaptureDecision(.prompt))
            return
        }
        let authorized = mediaTypes.allSatisfy { AVCaptureDevice.authorizationStatus(for: $0) == .authorized }
        decisionHandler(ControlUIDocumentHost.mediaCaptureDecision(authorized ? .grant : .prompt))
    }

    static func shouldReloadDashboard(
        currentURL: URL,
        newURL: URL,
        currentAuth: DashboardWindowAuth,
        newAuth: DashboardWindowAuth,
        hasUsableDocument: Bool,
        isShowingFailurePage: Bool) -> Bool
    {
        // Token changes surface in the URL fragment, but password-only auth keeps
        // the URL identical; comparing auth prevents serving stale credentials.
        // An in-flight load counts as usable so opening mid-preload does not
        // cancel and restart it — unless the in-flight document is the failure
        // page, which must always be replaced.
        currentURL != newURL || !currentAuth.hasSameDocumentIdentity(as: newAuth) ||
            isShowingFailurePage || !hasUsableDocument
    }

    func dispatchNativeCommand(_ command: DashboardNativeCommand) {
        if command.supersedesPendingNavigation {
            (self.window as? DashboardWindow)?.userIntentGeneration &+= 1
            self.navigationGeneration &+= 1
        }
        guard self.canDispatchNativeCommands, self.isWindowOpen
        else {
            // Ordered queue, duplicates included: two ⌘K presses while loading
            // must toggle twice, and ⌘N followed by ⌘K must deliver both.
            if command.supersedesPendingNavigation {
                self.pendingNativeNavigation = nil
            }
            self.pendingNativeCommands.append(command)
            return
        }
        self.evaluateNativeCommand(command)
    }

    private func evaluateNativeCommand(_ command: DashboardNativeCommand) {
        guard let fallback = command.legacyFallbackEventName else {
            self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
                "window.dispatchEvent(new CustomEvent(\(WebViewJavaScriptSupport.jsValue(command.rawValue))))",
                url: self.currentURL))
            return
        }
        // Older gateway-served bundles predate the toggle event but handled ⌘K
        // via page keydown, which the menu item now intercepts. A handler that
        // knows the new event calls preventDefault; otherwise fall back to the
        // legacy open-only event so ⌘K keeps working against old bundles.
        self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
            """
            (() => {
              const handled = !window.dispatchEvent(
                new CustomEvent(\(WebViewJavaScriptSupport.jsValue(command.rawValue)), {cancelable: true}));
              if (!handled) {
                window.dispatchEvent(new CustomEvent(\(WebViewJavaScriptSupport.jsValue(fallback))));
              }
            })();
            """, url: self.currentURL))
    }

    private func flushPendingNativeCommands() {
        let commands = self.pendingNativeCommands
        self.pendingNativeCommands = []
        for command in commands {
            self.evaluateNativeCommand(command)
        }
    }

    func dispatchNativeNavigation(_ navigation: DashboardNativeNavigation) {
        (self.window as? DashboardWindow)?.userIntentGeneration &+= 1
        self.navigationGeneration &+= 1
        guard self.canDispatchNativeCommands else {
            // Navigation is state selection, so only the newest destination matters while loading.
            self.pendingNativeNavigation = navigation
            return
        }
        self.evaluateNativeNavigation(navigation)
    }

    private func evaluateNativeNavigation(_ navigation: DashboardNativeNavigation) {
        let generation = self.navigationGeneration
        let sourceURL = self.currentURL
        let hashLiteral = navigation.fragment.map { WebViewJavaScriptSupport.jsValue($0) } ?? "undefined"
        let searchLiteral = navigation.search.map { WebViewJavaScriptSupport.jsValue($0) } ?? "undefined"
        let script =
            """
            return !window.dispatchEvent(new CustomEvent('openclaw:native-navigate', {
              cancelable: true,
              detail: {path: \(WebViewJavaScriptSupport.jsValue(navigation.path)), search: \(searchLiteral), hash: \(hashLiteral)}
            }));
            """
        Task { @MainActor [weak self] in
            guard let self, !self.isHiddenForExperience,
                  self.navigationFallbackIsCurrent(generation: generation, sourceURL: sourceURL) else { return }
            let result = try? await self.webView.evaluateJavaScript(ControlUIDocumentHost.scopedDashboardScript(
                script,
                url: sourceURL))
            let handled = result as? Bool
            // Async completions may return after another route or New Session intent.
            // Only the newest navigation intent may load its fallback URL.
            if handled == true {
                self.refreshNativeCommandReadiness()
                return
            }
            guard self.isTrustedDashboardDocument,
                  self.navigationFallbackIsCurrent(generation: generation, sourceURL: sourceURL)
            else { return }
            self.load(navigation.fallbackURL)
        }
    }

    var windowIntentGeneration: UInt64? {
        (window as? DashboardWindow)?.userIntentGeneration
    }

    var windowLifetimeRevision: UInt64? {
        (self.window as? DashboardWindow)?.lifetimeRevision
    }

    private func navigationFallbackIsCurrent(generation: UInt64, sourceURL: URL) -> Bool {
        self.navigationGeneration == generation && self.currentURL == sourceURL
    }

    private func flushPendingNativeNavigation() {
        guard let navigation = pendingNativeNavigation else { return }
        self.pendingNativeNavigation = nil
        self.evaluateNativeNavigation(navigation)
    }
}

extension DashboardWindowController {
    func receiveAppLinkMessage(_ message: WKScriptMessage) {
        guard message.name == DashboardAppLinkMessageHandler.name,
              message.world === DashboardAppLinkMessageHandler.world,
              message.webView === self.webView, message.frameInfo.isMainFrame,
              self.isWindowOpen, self.canDispatchNativeCommands, self.documentHost.hasCurrentBrowserSession,
              ControlUIDocumentHost.isTrustedLinkSource(message.frameInfo.request.url, dashboardURL: self.currentURL),
              let rawURL = message.body as? String, let url = URL(string: rawURL) else { return }
        // Only the isolated click handler can hand off an approval to 1Password.
        if url.scheme?.lowercased() == "onepassword" {
            self.openApprovalLink(url)
        } else if url.scheme?.lowercased() == "openclaw", DeepLinkParser.parse(url) != nil {
            self.openAppLink(url)
        }
    }

    private func handleAppLinkNavigation(_ action: WKNavigationAction) -> Bool {
        guard let url = action.request.url,
              action.targetFrame == nil || action.targetFrame?.isMainFrame == true,
              self.isWindowOpen, self.canDispatchNativeCommands, self.documentHost.hasCurrentBrowserSession,
              ControlUIDocumentHost.shouldHandleAppLinkNavigation(
                  url,
                  navigationType: action.navigationType,
                  buttonNumber: action.buttonNumber,
                  sourceURL: action.sourceFrame.request.url,
                  sourceIsMainFrame: action.sourceFrame.isMainFrame,
                  dashboardURL: self.currentURL)
        else { return false }
        self.openAppLink(url)
        return true
    }

    private func openAppLink(_ url: URL) {
        let generation = self.navigationGeneration
        let sourceURL = self.currentURL
        let lifetime = self.windowLifetimeRevision
        let sourceID = self.notificationSourceID
        Task { @MainActor [weak self] in
            guard let self, self.isWindowOpen, self.documentHost.hasCurrentBrowserSession,
                  self.windowLifetimeRevision == lifetime, self.notificationSourceID == sourceID,
                  self.navigationFallbackIsCurrent(generation: generation, sourceURL: sourceURL)
            else { return }
            await DeepLinkHandler.shared.handle(url: url)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
    {
        let isDashboardWebView = webView === self.webView
        let nativeTab = self.nativeBrowser.browserTab(for: webView)
        guard isDashboardWebView || nativeTab != nil else {
            decisionHandler(.cancel)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(isDashboardWebView ? .allow : .cancel)
            return
        }
        if let nativeTab {
            let isMainFrame = navigationAction.targetFrame?.isMainFrame == true
            if isMainFrame {
                nativeTab.navigationWasUserActivated = ControlUIDocumentHost.shouldOpenExternalDashboardNavigation(
                    url,
                    navigationType: navigationAction.navigationType,
                    buttonNumber: navigationAction.buttonNumber)
                // A physical click is a new user navigation; page script cannot fake one.
                if nativeTab.navigationWasUserActivated { nativeTab.resetAutomaticReloads() }
            }
            // Page-initiated downloads keep their external-browser behavior.
            // The explicit toolbar action owns the native Save dialog.
            if navigationAction.shouldPerformDownload {
                if ControlUIDocumentHost.shouldOpenExternalDashboardNavigation(
                    url,
                    navigationType: navigationAction.navigationType,
                    buttonNumber: navigationAction.buttonNumber)
                {
                    ControlUIDocumentHost.openExternal(url)
                }
                decisionHandler(.cancel)
                return
            }
            if navigationAction.targetFrame == nil {
                self.documentHost.decideTargetlessNavigation(
                    url,
                    navigationType: navigationAction.navigationType,
                    buttonNumber: navigationAction.buttonNumber,
                    allowEditorURLs: false,
                    decisionHandler: decisionHandler)
                return
            }
            if ControlUIDocumentHost.shouldAllowBrowserNavigation(to: url, isMainFrame: isMainFrame) ||
                url.absoluteString == "about:blank"
            {
                if isMainFrame {
                    self.nativeBrowser.navigationWillStart(url, in: webView)
                }
                decisionHandler(.allow)
                return
            }
            // Mac tabs are HTTP(S) reading surfaces. Only the trusted
            // dashboard bridge may ask macOS to launch mail or phone URLs.
            decisionHandler(.cancel)
            return
        }
        // The dashboard's user-activated app links use the existing deep-link
        // owner. Reading tabs and subframes never reach this privileged handoff.
        if self.handleAppLinkNavigation(navigationAction) {
            decisionHandler(.cancel)
            return
        }
        self.documentHost.decidePolicy(
            for: navigationAction, documentReady: self.nativeCommandsReady, decisionHandler: decisionHandler)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if self.nativeBrowser.owns(webView) {
            self.nativeBrowser.navigationDidStart(navigation, in: webView)
        } else if webView === self.webView {
            self.nativeCommandsReady = false
        }
    }

    /// The displayed document is replaced at commit, not at provisional start.
    /// Clearing here covers page/WebKit-initiated main-frame navigations that
    /// never pass through `load(_:)`, so commands queue for the new document.
    func webView(_ webView: WKWebView, didCommit _: WKNavigation!) {
        if self.nativeBrowser.owns(webView) {
            self.nativeBrowser.navigationDidCommit(in: webView)
            return
        }
        guard webView === self.webView else { return }
        self.openClawIDSignIn.cancel()
        self.documentHost.committed()
        self.invalidateGatewayHealth()
        self.deviceSettingsMessageHandler.cancelRequests()
        self.nativeBrowser.releaseAllScopes()
        self.nativeCommandsReady = false
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if self.nativeBrowser.owns(webView) {
            self.nativeBrowser.navigationDidFinish(navigation, for: webView)
        } else if webView === self.webView {
            if self.isShowingFailurePage {
                // A background endpoint update can redraw the error while the native retry is still pending.
                if self.pendingGatewaySwitch != nil {
                    self.updateFailureReloadProgress()
                }
                return
            }
            // A superseded navigation, such as a failure page replaced by a restore,
            // can report completion after the newer load starts. Flushing native
            // actions into it would let their fallback cut the restore short, so defer
            // until the newer load commits or is cancelled (see showLoadFailure).
            guard !webView.isLoading else {
                self.deferredFinishSourceID = self.notificationSourceID
                return
            }
            self.finishDocument()
        }
    }

    func waitForDocumentLoad() async throws {
        // The shell can bootstrap after HTML finishes; its listener-owned readiness
        // signal completes handoff even if the user has already changed web routes.
        try Task.checkCancellation()
        if self.isShowingFailurePage { throw URLError(.cannotLoadFromNetwork) }
        guard let window = self.window as? DashboardWindow else { throw CancellationError() }
        let request = DashboardDocumentLoad()
        window.documentLoad?.finish(.failure(CancellationError()))
        window.documentLoad = request
        defer {
            if window.documentLoad === request { window.documentLoad = nil }
        }
        if self.documentHost.hasLiveContent, !self.webView.isLoading {
            self.refreshNativeCommandReadiness()
        }
        try await AsyncTimeout.withTimeout(
            seconds: 120,
            onTimeout: { URLError(.timedOut) },
            operation: { try await request.wait() })
    }

    private func finishDocumentLoad(_ result: Result<Void, Error>) {
        self.documentLoad?.finish(result)
    }

    private func finishDocument() {
        guard self.retiredDocumentURL == nil else { return }
        self.deferredFinishSourceID = nil
        // A finished sign-in document is usable but never receives native
        // commands. Keep pending intent until the verified dashboard returns.
        self.documentHost.hasLiveContent = true
        guard self.isTrustedDashboardDocument else { return }
        self.deviceSettingsMessageHandler.refresh(refreshAvailability: true)
        self.publishWindowActivity()
        self.lastPublishedNativeTitlebarInset = nil
        self.publishNativeTitlebarInset()
        self.publishNativeHistoryState()
        self.nativeBrowser.scheduleStatePush()
        self.refreshNativeCommandReadiness()
        self.refreshGatewayHealth()
        self.flushReadyNativeActions()
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error)
    {
        self.webView(webView, didFail: navigation, withError: error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if self.nativeBrowser.owns(webView) {
            self.nativeBrowser.navigationDidFail(navigation, for: webView, error: error)
            return
        }
        guard webView === self.webView else { return }
        self.showLoadFailure(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === self.webView, let page = self.signedOut {
            // The signed-out page rejects the generic Reload, so redraw it with its own sign-in actions.
            let progress = self.reconnectTask == nil ? nil : self.signInProgress
            self.showFailureHTML(
                DashboardFailurePage.html(
                    signedOut: page,
                    signingIn: progress != nil,
                    browserAttempt: progress?.canOpenBrowser == true ? self.reconnectTask?.id : nil,
                    error: progress?.error),
                present: false)
        } else if webView === self.webView, let issue = self.failureIssue {
            self.showIssue(issue)
        } else if webView === self.webView {
            // A failure page instead of reload: a crash that recurs on load would loop.
            self.showDashboardFailure(
                URLError(.networkConnectionLost),
                message: String(localized: "The page stopped unexpectedly."),
                detail: String(localized: "Choose Reload to try again."))
        } else if self.nativeBrowser.owns(webView) {
            self.nativeBrowser.webContentProcessDidTerminate(webView)
        }
    }

    /// Private `WKNavigationDelegatePrivate` callback WebKit sends after a UI-to-WebContent
    /// message goes unanswered for ~3 s. Diagnostics only: the page is neither terminated nor reloaded.
    @objc(_webViewWebProcessDidBecomeUnresponsive:)
    func webViewWebProcessDidBecomeUnresponsive(_ webView: WKWebView) {
        guard webView === self.webView, let pid = DashboardHangDiagnostics.webContentPID(of: webView) else { return }
        self.hangDiagnostics.webContentBecameUnresponsive(pid: pid, pageURL: webView.url)
    }

    @objc(_webViewWebProcessDidBecomeResponsive:)
    func webViewWebProcessDidBecomeResponsive(_ webView: WKWebView) {
        guard webView === self.webView, let pid = DashboardHangDiagnostics.webContentPID(of: webView) else { return }
        self.hangDiagnostics.webContentBecameResponsive(pid: pid)
    }

    func webView(_ webView: WKWebView, navigationAction _: WKNavigationAction, didBecome download: WKDownload) {
        guard webView === self.webView else { download.cancel { _ in }
            return
        }
        self.documentHost.adoptDownload(download)
    }

    func webView(_ webView: WKWebView, navigationResponse _: WKNavigationResponse, didBecome download: WKDownload) {
        guard webView === self.webView else { download.cancel { _ in }
            return
        }
        self.documentHost.adoptDownload(download)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void)
    {
        if webView === self.webView, self.documentHost.shouldDownload(navigationResponse) {
            decisionHandler(.download)
            return
        }
        if webView === self.webView,
           ControlUIDocumentHost.shouldShowDashboardResponseFailure(
               navigationResponse.response,
               isMainFrame: navigationResponse.isForMainFrame,
               dashboardURL: self.currentURL),
           let response = navigationResponse.response as? HTTPURLResponse
        {
            decisionHandler(.cancel)
            self.showDashboardFailure(
                URLError(.badServerResponse),
                message: String(
                    format: String(localized: "The Gateway returned HTTP %ld (%@)."),
                    response.statusCode,
                    HTTPURLResponse.localizedString(forStatusCode: response.statusCode).capitalized),
                detail: String(localized: "Choose Reload to try again."))
            return
        }
        guard let tab = self.nativeBrowser.browserTab(for: webView) else {
            decisionHandler(.allow)
            return
        }
        let userActivated = tab.navigationWasUserActivated
        if navigationResponse.isForMainFrame {
            // Consume the main-frame action; subframe responses cannot borrow it.
            tab.navigationWasUserActivated = false
        }
        switch ControlUIDocumentHost.browserResponseAction(
            for: navigationResponse.response.url,
            canShowMIMEType: navigationResponse.canShowMIMEType,
            isMainFrame: navigationResponse.isForMainFrame,
            userActivated: userActivated)
        {
        case .allow:
            decisionHandler(.allow)
        case let .openExternal(url):
            ControlUIDocumentHost.openExternal(url)
            decisionHandler(.cancel)
        case .cancel:
            decisionHandler(.cancel)
        }
    }
}

#if DEBUG
extension DashboardWindowController {
    var _testUpdateBridgeAvailable: Bool {
        self.updateBridgeEnabled
    }

    var _testHasPendingBrowserProfileImportOffer: Bool {
        self.browserProfileImportOfferRequestIsInFlight || self.browserProfileImportOfferRetryPending
    }

    var _testPendingNativeCommands: [DashboardNativeCommand] {
        self.pendingNativeCommands
    }

    var _testPendingNativeNavigation: DashboardNativeNavigation? {
        self.pendingNativeNavigation
    }

    var _testNavigationGeneration: UInt64 {
        self.navigationGeneration
    }

    func _testNavigationFallbackIsCurrent(generation: UInt64, sourceURL: URL) -> Bool {
        self.navigationFallbackIsCurrent(generation: generation, sourceURL: sourceURL)
    }

    var _testNavigationWebViewIdentity: ObjectIdentifier {
        ObjectIdentifier(self.activeNavigationWebView)
    }
}
#endif
