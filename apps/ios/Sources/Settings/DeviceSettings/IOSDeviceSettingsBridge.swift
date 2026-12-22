import Foundation
import Observation
import OpenClawKit
import UIKit
import UserNotifications
import WebKit

@MainActor
final class IOSDeviceSettingsBridge: NSObject, WKScriptMessageHandlerWithReply {
    private typealias RequestIdentity = IOSDeviceSettingsDocument.RequestIdentity
    static let messageHandlerName = "openclawDeviceSettings"

    private let appModel: NodeAppModel
    private let appearanceModel: AppAppearanceModel
    private let gatewayController: GatewayConnectionController
    private let openPanel: (DeviceSettingsPanel) -> Void
    private var pluginScope: IOSPluginPages.Scope?
    private let onStatusRequest: (() -> Void)?
    private let producer: IOSDeviceSettingsSnapshotProducer
    private let permissions = IOSDeviceSettingsPermissions()
    private let requests = DeviceSettingsRequestQueue()
    private let consent = IOSDeviceSettingsConsentPresenter()
    private weak var webView: WKWebView?
    private var gatewayURL: URL?
    private var connection: GatewayConnectConfig?
    private var document = IOSDeviceSettingsDocument()
    private var observedAuthorityGeneration: UInt64 = 0
    private var notificationStatus: UNAuthorizationStatus?
    private var locationServicesEnabled: Bool?
    private var eventKitStatus: IOSDeviceSettingsPermissions.EventKitStatus?
    private var locationAvailabilityTask: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var observationID = UUID()
    private var refreshTask: Task<Void, Never>?
    private var updateUserScripts: ((String?) -> Void)?

    init(
        appModel: NodeAppModel,
        appearanceModel: AppAppearanceModel,
        gatewayController: GatewayConnectionController,
        openPanel: @escaping (DeviceSettingsPanel) -> Void,
        onStatusRequest: (() -> Void)? = nil)
    {
        self.appModel = appModel
        self.appearanceModel = appearanceModel
        self.gatewayController = gatewayController
        self.openPanel = openPanel
        self.onStatusRequest = onStatusRequest
        self.producer = IOSDeviceSettingsSnapshotProducer(appModel: appModel, appearanceModel: appearanceModel)
    }

    func attach(to webView: WKWebView, updateUserScripts: @escaping (String?) -> Void) {
        self.detach()
        self.webView = webView
        self.pluginScope = self.appModel.pluginPageScope
        self.connection = self.appModel.activeGatewayConnectConfig
        self.observedAuthorityGeneration = self.appModel.operatorAuthorityGeneration
        self.gatewayURL = AuthenticatedControlUI.pageURL(config: self.connection, path: "", queryItems: [])
        self.updateUserScripts = updateUserScripts
        let center = NotificationCenter.default
        for name in [
            UIApplication.didBecomeActiveNotification,
            UIScene.didActivateNotification,
            UserDefaults.didChangeNotification,
        ] {
            self.observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    if name != UserDefaults.didChangeNotification { self?.refreshLocationAvailability() }
                    self?.refresh()
                }
            })
        }
        self.observeOwners()
        self.refreshLocationAvailability()
    }

    func detach() {
        self.retireDocument()
        self.observationID = UUID()
        self.locationAvailabilityTask?.cancel()
        self.locationAvailabilityTask = nil
        self.locationServicesEnabled = nil
        self.eventKitStatus = nil
        for observer in self.observers {
            NotificationCenter.default.removeObserver(observer)
        }
        self.observers.removeAll()
        self.webView = nil
        self.connection = nil
        self.gatewayURL = nil
        self.updateUserScripts = nil
    }

    func detach(from webView: WKWebView) {
        guard self.webView === webView else { return }
        self.detach()
    }

    func retireDocument(in webView: WKWebView) {
        guard self.webView === webView else { return }
        self.retireDocument()
    }

    func retireDocument() {
        self.document.retire()
        self.cancelRequests()
    }

    func willNavigate(in webView: WKWebView) {
        guard self.webView === webView else { return }
        self.document.startNavigation()
        self.cancelRequests()
    }

    func didFailProvisionalNavigation(in webView: WKWebView) {
        guard self.webView === webView else { return }
        self.document.failProvisionalNavigation()
        self.cancelRequests()
        self.refresh()
    }

    private func cancelRequests() {
        self.requests.cancel()
        self.consent.cancel()
        self.refreshTask?.cancel()
        self.refreshTask = nil
    }

    func didCommitDocument(in webView: WKWebView) {
        guard self.webView === webView else { return }
        self.document.commitNavigation()
        self.refresh()
    }

    func seedScript(for url: URL, preparedBody: String? = nil) -> String? {
        guard self.appModel.isOperatorGatewayConnected, self.appModel.hasOperatorAdminScope,
              !self.appModel.isAppleReviewDemoModeEnabled, !self.appModel.isScreenshotFixtureModeEnabled,
              self.webView == nil || self.hasCurrentOperator()
        else { return nil }

        guard let body = preparedBody ?? (try? self.producer.snapshot(
            notificationStatus: self.notificationStatus,
            locationServicesEnabled: self.locationServicesEnabled,
            eventKitStatus: self.eventKitStatus).javaScript())
        else { return nil }
        return Self.originGatedScript("window.openclawIOSPluginPages = true; " + body, url: url)
    }

    static func originGatedScript(_ script: String, url: URL) -> String? {
        guard let authority = GatewayTLSAuthority(url: url),
              let data = try? JSONEncoder().encode(authority.serialized),
              let origin = String(data: data, encoding: .utf8)
        else { return nil }
        return "(() => { if (location.origin !== \(origin)) return; \(script) })();"
    }

    static func isTrustedSource(
        _ sourceURL: URL?,
        webViewURL: URL?,
        gatewayURL: URL?,
        isMainFrame: Bool,
        isHostingWebView: Bool) -> Bool
    {
        guard isMainFrame, isHostingWebView, let sourceURL, let webViewURL, let gatewayURL,
              let authority = GatewayTLSAuthority(url: gatewayURL),
              GatewayTLSAuthority(url: sourceURL) == authority,
              GatewayTLSAuthority(url: webViewURL) == authority
        else { return false }
        let basePath = gatewayURL.path(percentEncoded: true).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !basePath.isEmpty else { return true }
        let prefix = "/" + basePath
        return [sourceURL, webViewURL].allSatisfy {
            $0.path(percentEncoded: true) == prefix || $0.path(percentEncoded: true).hasPrefix(prefix + "/")
        }
    }

    func userContentController(
        _: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor (Any?, String?) -> Void)
    {
        guard message.name == Self.messageHandlerName,
              Self.isTrustedSource(
                  message.frameInfo.request.url,
                  webViewURL: self.webView?.url,
                  gatewayURL: self.gatewayURL,
                  isMainFrame: message.frameInfo.isMainFrame,
                  isHostingWebView: message.webView === self.webView)
        else {
            replyHandler(nil, "Invalid device settings request.")
            return
        }
        self.synchronizeRequestAuthority()
        let sourceID = self.document.requestIdentity(authorityGeneration: self.appModel.operatorAuthorityGeneration)
        let reply = IOSDeviceSettingsReply(replyHandler)
        guard self.isCurrent(sourceID) else {
            reply.retire()
            return
        }
        if let body = message.body as? [String: Any], body["kind"] as? String == "pluginPages" {
            guard let scope = self.pluginScope, scope == self.appModel.pluginPageScope,
                  let pages = IOSPluginPage.decode(body["pages"])
            else {
                reply.retire()
                return
            }
            self.appModel.pluginPages.publish(pages, for: scope)
            reply.finish(true)
            return
        }
        guard let request = DeviceSettingsRequest(body: message.body) else {
            reply.finish(error: "Invalid device settings request.")
            return
        }
        if request == .status { self.onStatusRequest?() }
        self.requests.enqueue { [weak self] in
            guard let self, self.isCurrent(sourceID) else {
                reply.retire()
                return
            }
            do {
                let result = try await self.apply(request, sourceID: sourceID)
                defer {
                    // Committed settings belong to the device; permission results retain their document's authority.
                    // Reply first because registration can reconnect the operator.
                    var needsRegistrationRefresh = result.registrationChanged
                    if case .requestPermission = request {
                        needsRegistrationRefresh = needsRegistrationRefresh && self.isCurrent(sourceID)
                    }
                    if needsRegistrationRefresh {
                        self.gatewayController.refreshActiveGatewayRegistrationFromSettings()
                    }
                }
                guard let snapshot = await self.readSnapshot(
                    sourceID: sourceID, notificationStatus: result.notificationStatus)
                else {
                    reply.retire()
                    return
                }
                await self.publish(snapshot, sourceID: sourceID)
                guard self.isCurrent(sourceID) else {
                    reply.retire()
                    return
                }
                if case .set = request {
                    try reply.finish(JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)))
                } else {
                    reply.finish(NSNull())
                }
            } catch {
                guard self.isCurrent(sourceID) else {
                    reply.retire()
                    return
                }
                self.refresh()
                reply.finish(error: "Device settings could not be updated. Try again.")
            }
        } onCancel: {
            reply.retire()
        }
    }

    private func isCurrent(_ sourceID: RequestIdentity) -> Bool {
        guard !Task.isCancelled,
              self.document.accepts(sourceID, authorityGeneration: self.appModel.operatorAuthorityGeneration),
              self.hasCurrentOperator(), let webView
        else { return false }
        return Self.isTrustedSource(
            webView.url,
            webViewURL: webView.url,
            gatewayURL: self.gatewayURL,
            isMainFrame: true,
            isHostingWebView: true)
    }

    private func hasCurrentOperator() -> Bool {
        guard self.appModel.isOperatorGatewayConnected, self.appModel.hasOperatorAdminScope,
              !self.appModel.isAppleReviewDemoModeEnabled, !self.appModel.isScreenshotFixtureModeEnabled,
              let connection, let current = self.appModel.activeGatewayConnectConfig
        else { return false }
        return connection.hasSameControlUIInputs(as: current)
    }

    private func apply(
        _ request: DeviceSettingsRequest,
        sourceID: RequestIdentity) async throws -> IOSDeviceSettingsActions.Result
    {
        let isCurrent: @MainActor @Sendable () -> Bool = { [weak self] in self?.isCurrent(sourceID) == true }
        switch request {
        case .status:
            self.refreshLocationAvailability()
        case .checkForUpdates, .chromeExtensionSetup, .chromeExtensionStatus, .installChromeExtension,
             .resolvePermission:
            break
        case let .set(key, value):
            return try await IOSDeviceSettingsActions.set(
                key,
                value: value,
                appModel: self.appModel,
                appearanceModel: self.appearanceModel,
                confirm: self.confirm,
                isCurrent: isCurrent)
        case let .requestPermission(permission):
            return try await IOSDeviceSettingsActions.requestPermission(
                permission,
                appModel: self.appModel,
                permissions: self.permissions,
                confirm: self.confirm,
                isCurrent: isCurrent)
        case .openSystemSettings:
            if let url = URL(string: UIApplication.openSettingsURLString) { await UIApplication.shared.open(url) }
        case let .open(panel):
            switch panel {
            case .connection, .gateways, .watch, .diagnostics, .licenses, .about: self.openPanel(panel)
            default: break
            }
        }
        return IOSDeviceSettingsActions.Result()
    }

    private func confirm(_ request: IOSDeviceSettingsConsent) async -> Bool {
        await self.consent.confirm(request, from: self.webView)
    }

    private func readSnapshot(
        sourceID: RequestIdentity,
        notificationStatus: UNAuthorizationStatus? = nil) async -> DeviceSettingsSnapshot?
    {
        guard self.isCurrent(sourceID) else { return nil }
        let status: UNAuthorizationStatus = if let notificationStatus {
            notificationStatus
        } else {
            await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        }
        let eventKitStatus = await IOSDeviceSettingsPermissions.eventKitStatus()
        guard self.isCurrent(sourceID) else { return nil }
        self.notificationStatus = status
        self.eventKitStatus = eventKitStatus
        return self.producer.snapshot(
            notificationStatus: self.notificationStatus,
            locationServicesEnabled: self.locationServicesEnabled,
            eventKitStatus: self.eventKitStatus)
    }

    private func publish(_ snapshot: DeviceSettingsSnapshot, sourceID: RequestIdentity) async {
        guard self.isCurrent(sourceID), let script = try? snapshot.javaScript(), let webView else { return }
        self.updateUserScripts?(script)
        _ = try? await webView.evaluateJavaScript(script)
    }

    private func synchronizeRequestAuthority() {
        let generation = self.appModel.operatorAuthorityGeneration
        guard generation != self.observedAuthorityGeneration else { return }
        self.observedAuthorityGeneration = generation
        self.document.invalidateRequests()
        self.cancelRequests()
    }

    private func refreshLocationAvailability() {
        guard self.webView != nil, self.locationAvailabilityTask == nil else { return }
        let observationID = self.observationID
        // Slow system facts must not hold document creation or serialized request replies.
        self.locationAvailabilityTask = Task { [weak self] in
            let enabled = await LocationService.servicesEnabled()
            guard let self, !Task.isCancelled, self.observationID == observationID else { return }
            self.locationAvailabilityTask = nil
            self.locationServicesEnabled = enabled
            self.refresh()
        }
    }

    private func refresh() {
        self.synchronizeRequestAuthority()
        guard self.hasCurrentOperator() else {
            self.updateUserScripts?(nil)
            return
        }
        self.refreshTask?.cancel()
        let sourceID = self.document.requestIdentity(authorityGeneration: self.appModel.operatorAuthorityGeneration)
        self.refreshTask = Task { [weak self] in
            guard let self, let snapshot = await self.readSnapshot(sourceID: sourceID) else { return }
            await self.publish(snapshot, sourceID: sourceID)
        }
    }

    private func observeOwners() {
        let observationID = self.observationID
        let locationAuthorization = self.appModel.locationAuthorizationSnapshot
        withObservationTracking {
            _ = self.appearanceModel.preference
            _ = self.appModel.locationAuthorizationSnapshot
            _ = self.appModel.voiceWake.isEnabled
            _ = self.appModel.talkMode.isEnabled
            _ = self.appModel.talkMode.talkReplyChimeAvailable
            _ = self.appModel.isOperatorGatewayConnected
            _ = self.appModel.hasOperatorAdminScope
            _ = self.appModel.activeGatewayConnectConfig
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.observationID == observationID, self.webView != nil else { return }
                if self.appModel.locationAuthorizationSnapshot != locationAuthorization {
                    self.refreshLocationAvailability()
                }
                self.refresh()
                self.observeOwners()
            }
        }
    }

    isolated deinit { self.detach() }
}
