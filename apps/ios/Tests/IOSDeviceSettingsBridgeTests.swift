import Foundation
import OpenClawKit
import Testing
import UserNotifications
import WebKit
@testable import OpenClaw

@MainActor
private final class DeviceSettingsDocumentLoadObserver: NSObject, WKScriptMessageHandler {
    let events = AsyncStream<Void>.makeStream()

    func userContentController(_: WKUserContentController, didReceive _: WKScriptMessage) {
        self.events.continuation.yield(())
    }

    isolated deinit { self.events.continuation.finish() }
}

@MainActor
struct IOSDeviceSettingsBridgeTests {
    @Test(.testWaitLimit)
    func `notification action retains its authorization without changing registration effects`() async throws {
        let center = UNUserNotificationCenter.current()
        _ = try await center.requestAuthorization(options: [.provisional])
        let status = await center.notificationSettings().authorizationStatus
        try #require(status == .authorized || status == .provisional || status == .ephemeral)
        let defaults = UserDefaults.standard
        let keys = [
            NotificationServingPreference.storageKey,
            PushEnrollmentConsent.disclosureAcceptedKey,
            "camera.enabled",
        ]
        let saved = keys.map { defaults.object(forKey: $0) }
        defer {
            for (key, value) in zip(keys, saved) {
                defaults.set(value, forKey: key)
            }
        }
        PushEnrollmentConsent.markDisclosureAccepted()
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let appearance = AppAppearanceModel()
        let enabled = try await IOSDeviceSettingsActions.set(
            .notificationsEnabled,
            value: .boolean(true),
            appModel: model,
            appearanceModel: appearance,
            confirm: { _ in true },
            isCurrent: { true })
        #expect(enabled.notificationStatus == status)
        #expect(!enabled.registrationChanged)
        #expect(NotificationServingPreference.isEnabled())
        let retired = try await IOSDeviceSettingsActions.set(
            .notificationsEnabled,
            value: .boolean(false),
            appModel: model,
            appearanceModel: appearance,
            confirm: { _ in true },
            isCurrent: { false })
        #expect(retired.notificationStatus == nil)
        #expect(!retired.registrationChanged)
        #expect(NotificationServingPreference.isEnabled())
        let disabled = try await IOSDeviceSettingsActions.set(
            .notificationsEnabled,
            value: .boolean(false),
            appModel: model,
            appearanceModel: appearance,
            confirm: { _ in true },
            isCurrent: { true })
        #expect(disabled.notificationStatus == nil)
        #expect(!disabled.registrationChanged)
        #expect(!NotificationServingPreference.isEnabled())
        let camera = try await IOSDeviceSettingsActions.set(
            .cameraEnabled,
            value: .boolean(false),
            appModel: model,
            appearanceModel: appearance,
            confirm: { _ in true },
            isCurrent: { true })
        #expect(camera.registrationChanged)
        #expect(camera.notificationStatus == nil)
    }

    @Test(.testWaitLimit)
    func `native bridge refreshes when Talk reply chime availability changes`() async {
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        let controller = GatewayConnectionController(appModel: model, startDiscovery: false)
        let bridge = IOSDeviceSettingsBridge(
            appModel: model,
            appearanceModel: AppAppearanceModel(),
            gatewayController: controller,
            openPanel: { _ in })
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        let updates = AsyncStream<Bool>.makeStream()
        defer {
            bridge.detach()
            updates.continuation.finish()
        }
        bridge.attach(to: webView) { body in
            #expect(body == nil)
            updates.continuation.yield(model.talkMode.talkReplyChimeAvailable)
        }
        var published = updates.stream.makeAsyncIterator()
        // Join the initial location-availability refresh before changing the observed Talk route.
        #expect(await published.next() == true)
        let realtime = TalkModeGatewayConfigParser.parse(
            config: ["talk": ["realtime": [
                "provider": "openai",
                "mode": "realtime",
                "transport": "gateway-relay",
            ]]],
            defaultProvider: "elevenlabs",
            defaultModelIdFallback: "eleven_v3",
            defaultRealtimeModelIdFallback: "gpt-live-test-canary",
            defaultSilenceTimeoutMs: 1500)
        model.talkMode._test_applyLoadedTalkConfig(realtime)
        #expect(await published.next() == false)
        #expect(!model.talkMode.isEnabled)
    }

    @Test(.testWaitLimit)
    func `published settings match the next document seed and keep the authority gate`() async throws {
        let fixture = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        defer { fixture.stop() }
        fixture.httpResponse = { _ in
            .init(headers: ["Content-Type": "text/html"], body: Data("""
            <!doctype html><script>
            window.inlineSeed = window.__OPENCLAW_NATIVE_DEVICE_SETTINGS__ ?? null;
            window.inlineAuth = window.__OPENCLAW_NATIVE_CONTROL_AUTH__?.token;
            window.inlineEmbed = window.__OPENCLAW_NATIVE_EMBED__?.platform;
            window.webkit.messageHandlers.settingsTestLoaded.postMessage(null);
            </script>
            """.utf8))
        }
        let config = try Self.controlUIConfig(url: fixture.url().absoluteString, tls: nil)
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        model.activeGatewayConnectConfig = config
        model.apply(.connected(GatewaySessionInfo(hasAdminScope: true)), to: .operator, route: nil)
        let gatewayController = GatewayConnectionController(appModel: model, startDiscovery: false)
        let appearance = AppAppearanceModel()
        let key = AppAppearancePreference.storageKey
        let oldAppearance = UserDefaults.standard.object(forKey: key)
        defer { UserDefaults.standard.set(oldAppearance, forKey: key) }
        appearance.select(.light)
        let bridge = IOSDeviceSettingsBridge(
            appModel: model, appearanceModel: appearance, gatewayController: gatewayController, openPanel: { _ in })
        let url = try #require(AuthenticatedControlUI.pageURL(config: config, path: "settings", queryItems: []))
        let auth = AuthenticatedControlUI.authUserScript(config: config, pageURL: url, storedOperatorToken: nil)
        let coordinator = AuthenticatedControlUIWebViewCoordinator(
            url: url, tls: nil, authScript: auth, deviceSettingsBridge: bridge, usesNativeEmbed: true)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let contentController = configuration.userContentController
        let loadObserver = DeviceSettingsDocumentLoadObserver()
        contentController.add(loadObserver, name: "settingsTestLoaded")
        var loads = loadObserver.events.stream.makeAsyncIterator()
        coordinator.installUserScripts(in: contentController)
        contentController.addScriptMessageHandler(
            bridge,
            contentWorld: .page,
            name: IOSDeviceSettingsBridge.messageHandlerName)
        let webView = WKWebView(frame: .zero, configuration: configuration)
        var preparedBody: String?
        bridge.attach(to: webView) { body in
            preparedBody = body
            coordinator.installUserScripts(in: contentController, preparedSettingsBody: body)
        }
        webView.navigationDelegate = coordinator
        defer {
            bridge.detach()
            model.apply(.dropped, to: .operator, route: nil)
            contentController.removeScriptMessageHandler(
                forName: IOSDeviceSettingsBridge.messageHandlerName,
                contentWorld: .page)
        }
        defer { contentController.removeScriptMessageHandler(forName: "settingsTestLoaded") }
        webView.load(URLRequest(url: url))
        try #require(await loads.next() != nil)
        let requestScript = """
        let event;
        const capture = e => { event = e.detail; };
        window.addEventListener('openclaw:native-device-settings-changed', capture);
        const reply = await window.webkit.messageHandlers.openclawDeviceSettings.postMessage(
            { type: 'set', key: 'app.appearance', value: 'dark' });
        window.removeEventListener('openclaw:native-device-settings-changed', capture);
        return { event, reply, current: window.__OPENCLAW_NATIVE_DEVICE_SETTINGS__ };
        """
        let result = try await webView.callAsyncJavaScript(requestScript, arguments: [:], in: nil, contentWorld: .page)
        let values = try #require(result as? [String: Any])
        func canonical(_ value: Any?) throws -> Data {
            try JSONSerialization.data(withJSONObject: #require(value), options: [.sortedKeys, .fragmentsAllowed])
        }
        let payload = try canonical(values["reply"])
        #expect(try canonical(values["current"]) == payload)
        #expect(try canonical(values["event"]) == payload)
        #expect(appearance.preference == .dark)
        let body = try #require(preparedBody)
        let installed = try #require(contentController.userScripts.last)
        #expect(installed.source == IOSDeviceSettingsBridge.originGatedScript(body, url: url))
        #expect(installed.injectionTime == .atDocumentStart)
        #expect(installed.isForMainFrameOnly)
        webView.reload()
        try #require(await loads.next() != nil)
        let seed = try await webView.evaluateJavaScript("window.inlineSeed")
        #expect(try canonical(seed) == payload)
        #expect(try await webView.evaluateJavaScript("window.inlineAuth") as? String == "shared-token")
        #expect(try await webView.evaluateJavaScript("window.inlineEmbed") as? String == "ios")
        model.apply(.dropped, to: .operator, route: nil)
        #expect(bridge.seedScript(for: url, preparedBody: body) == nil)
        coordinator.installUserScripts(in: contentController, preparedSettingsBody: body)
        #expect(contentController.userScripts.count == 2)
    }

    @Test func `retained documents reject coalesced authority changes and accept fresh requests`() throws {
        let original = try Self.controlUIConfig()
        let model = NodeAppModel(audioAdmissionInitiallyAllowed: false)
        model.activeGatewayConnectConfig = original
        model.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        defer { model.apply(.dropped, to: .operator, route: nil) }

        var document = IOSDeviceSettingsDocument()
        document.commitNavigation()
        let beforeReconnect = document.requestIdentity(authorityGeneration: model.operatorAuthorityGeneration)
        #expect(document.accepts(beforeReconnect, authorityGeneration: model.operatorAuthorityGeneration))

        model.apply(.dropped, to: .operator, route: nil)
        model.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        #expect(model.isOperatorGatewayConnected)
        #expect(document.isAvailable)
        #expect(!document.accepts(beforeReconnect, authorityGeneration: model.operatorAuthorityGeneration))
        document.invalidateRequests()
        let afterReconnect = document.requestIdentity(authorityGeneration: model.operatorAuthorityGeneration)
        #expect(document.accepts(afterReconnect, authorityGeneration: model.operatorAuthorityGeneration))

        var registration = original.nodeOptions
        registration.caps = ["camera"]
        registration.permissions = ["camera": true]
        model.activeGatewayConnectConfig = try Self.controlUIConfig(options: registration)
        #expect(document.accepts(afterReconnect, authorityGeneration: model.operatorAuthorityGeneration))

        model.activeGatewayConnectConfig = try Self.controlUIConfig(token: "replacement-token")
        model.activeGatewayConnectConfig = original
        #expect(!document.accepts(afterReconnect, authorityGeneration: model.operatorAuthorityGeneration))
        document.invalidateRequests()
        let afterCredentialChange = document.requestIdentity(authorityGeneration: model.operatorAuthorityGeneration)
        #expect(document.accepts(afterCredentialChange, authorityGeneration: model.operatorAuthorityGeneration))

        document.startNavigation()
        model.apply(.dropped, to: .operator, route: nil)
        model.apply(.connected(GatewaySessionInfo()), to: .operator, route: nil)
        document.invalidateRequests()
        let provisional = document.requestIdentity(authorityGeneration: model.operatorAuthorityGeneration)
        #expect(!document.accepts(provisional, authorityGeneration: model.operatorAuthorityGeneration))
        document.failProvisionalNavigation()
        let retained = document.requestIdentity(authorityGeneration: model.operatorAuthorityGeneration)
        #expect(document.accepts(retained, authorityGeneration: model.operatorAuthorityGeneration))
    }

    @Test func `node registration changes preserve control UI authority and browser identity`() throws {
        let original = try Self.controlUIConfig()
        var registration = original.nodeOptions
        registration.role = "node"
        registration.scopes = ["node.changed"]
        registration.scopesAreExplicit = true
        registration.caps = ["camera", "location"]
        registration.commands = ["camera.snap", "location.get"]
        registration.permissions = ["camera": true, "location": true]
        registration.clientMode = "background"
        registration.clientDisplayName = "Renamed device"
        registration.pathEnv = "/synthetic/bin"
        let refreshed = try Self.controlUIConfig(bootstrapToken: "new-bootstrap-token", options: registration)

        #expect(!original.hasSameConnectionInputs(as: refreshed))
        #expect(original.hasSameControlUIInputs(as: refreshed))
        #expect(
            AuthenticatedControlUI.webContentIdentity(config: original, storedOperatorToken: "paired-token") ==
                AuthenticatedControlUI.webContentIdentity(config: refreshed, storedOperatorToken: "paired-token"))
    }

    @Test func `changed control UI authentication rejects ownership and recreates the browser`() throws {
        let original = try Self.controlUIConfig()
        var replacements = try [
            Self.controlUIConfig(url: "wss://replacement.example/openclaw"),
            Self.controlUIConfig(stableID: "gateway-e\u{301}"),
            Self.controlUIConfig(tls: nil),
            Self.controlUIConfig(tls: GatewayTLSParams(
                required: false, expectedFingerprint: "pin-a", allowTOFU: false, storeKey: "gateway")),
            Self.controlUIConfig(tls: GatewayTLSParams(
                required: true, expectedFingerprint: "pin-b", allowTOFU: false, storeKey: "gateway")),
            Self.controlUIConfig(tls: GatewayTLSParams(
                required: true, expectedFingerprint: "pin-a", allowTOFU: true, storeKey: "gateway")),
            Self.controlUIConfig(tls: GatewayTLSParams(
                required: true, expectedFingerprint: "pin-a", allowTOFU: false, storeKey: "replacement")),
            Self.controlUIConfig(token: "replacement-shared-token"),
            Self.controlUIConfig(password: "replacement-password"),
        ]
        let changeOptions: [(inout GatewayConnectOptions) -> Void] = [
            { $0.clientId = "replacement-client" },
            { $0.includeDeviceIdentity = false },
            { $0.allowStoredDeviceAuth = false },
            { $0.deviceIdentityProfile = .node },
            { $0.deviceAuthGatewayID = "replacement-auth-owner" },
        ]
        for change in changeOptions {
            var options = original.nodeOptions
            change(&options)
            try replacements.append(Self.controlUIConfig(options: options))
        }

        for replacement in replacements {
            #expect(!original.hasSameControlUIInputs(as: replacement))
            #expect(
                AuthenticatedControlUI.webContentIdentity(config: original, storedOperatorToken: "paired-token") !=
                    AuthenticatedControlUI.webContentIdentity(
                        config: replacement, storedOperatorToken: "paired-token"))
        }
    }

    @Test func `explicit device auth owner matches the same effective gateway`() throws {
        let original = try Self.controlUIConfig()
        var options = original.nodeOptions
        options.deviceAuthGatewayID = original.effectiveStableID
        let explicit = try Self.controlUIConfig(options: options)

        #expect(original.hasSameControlUIInputs(as: explicit))
        #expect(
            AuthenticatedControlUI.webContentIdentity(config: original, storedOperatorToken: nil) ==
                AuthenticatedControlUI.webContentIdentity(config: explicit, storedOperatorToken: nil))
    }

    private static func controlUIConfig(
        url: String = "wss://gateway.example/openclaw",
        stableID: String = "gateway-\u{e9}",
        tls: GatewayTLSParams? = GatewayTLSParams(
            required: true, expectedFingerprint: "pin-a", allowTOFU: false, storeKey: "gateway"),
        token: String? = "shared-token",
        bootstrapToken: String? = nil,
        password: String? = nil,
        options: GatewayConnectOptions? = nil) throws -> GatewayConnectConfig
    {
        try GatewayConnectConfig(
            url: #require(URL(string: url)),
            stableID: stableID,
            tls: tls,
            token: token,
            bootstrapToken: bootstrapToken,
            password: password,
            nodeOptions: options ?? GatewayConnectOptions(
                role: "node",
                scopes: [],
                caps: [],
                commands: [],
                permissions: [:],
                clientId: "openclaw-ios",
                clientMode: "node",
                clientDisplayName: "Synthetic device"))
    }

    @Test func `device settings trust requires the hosting main frame and gateway authority`() throws {
        let gateway = try #require(URL(string: "https://gateway.example:8443/openclaw/"))
        let settings = try #require(URL(string: "https://gateway.example:8443/openclaw/settings/device"))
        func trusted(_ source: URL?, mainFrame: Bool = true, hostingView: Bool = true) -> Bool {
            IOSDeviceSettingsBridge.isTrustedSource(
                source,
                webViewURL: settings,
                gatewayURL: gateway,
                isMainFrame: mainFrame,
                isHostingWebView: hostingView)
        }
        #expect(trusted(settings))
        #expect(!trusted(settings, mainFrame: false))
        #expect(!trusted(settings, hostingView: false))
        #expect(!trusted(nil))
        for value in [
            "https://other.example:8443/openclaw/settings",
            "http://gateway.example:8443/openclaw/settings",
            "https://gateway.example/openclaw/settings",
            "https://gateway.example:8443/openclaw-other/settings",
            "https://gateway.example:8443/openclaw%2Fsettings",
            "about:blank",
        ] {
            #expect(!trusted(URL(string: value)))
        }
        #expect(!IOSDeviceSettingsBridge.isTrustedSource(
            settings,
            webViewURL: URL(string: "https://other.example/"),
            gatewayURL: gateway,
            isMainFrame: true,
            isHostingWebView: true))
    }

    @Test func `failed provisional navigation restores only the retained document with fresh authority`() {
        var document = IOSDeviceSettingsDocument()
        document.startNavigation()
        document.failProvisionalNavigation()
        #expect(!document.isAvailable)

        document.commitNavigation()
        let original = document.id
        #expect(document.isAvailable)
        document.startNavigation()
        let provisional = document.id
        #expect(!document.isAvailable)
        #expect(provisional != original)

        document.failProvisionalNavigation()
        #expect(document.isAvailable)
        #expect(document.id != original)
        #expect(document.id != provisional)

        document.startNavigation()
        document.retire()
        document.failProvisionalNavigation()
        #expect(!document.isAvailable)
    }

    @Test func `embed script is opt in and seeds the platform idiom at document start`() throws {
        let url = try #require(URL(string: "https://gateway.example/settings"))
        let plain = AuthenticatedControlUIWebViewCoordinator(url: url, tls: nil)
        let plainController = WKUserContentController()
        plain.installUserScripts(in: plainController)
        #expect(plainController.userScripts.isEmpty)
        let embedded = AuthenticatedControlUIWebViewCoordinator(url: url, tls: nil, usesNativeEmbed: true)
        let controller = WKUserContentController()
        embedded.installUserScripts(in: controller)
        let script = try #require(controller.userScripts.first)
        #expect(script.injectionTime == .atDocumentStart)
        #expect(script.isForMainFrameOnly)
        #expect(script.source.contains("__OPENCLAW_NATIVE_EMBED__"))
        #expect(script.source.contains("location.origin"))
        #expect(AuthenticatedControlUIWebViewCoordinator.embedScript(url: url, isPad: false)?
            .contains("'phone'") == true)
        #expect(AuthenticatedControlUIWebViewCoordinator.embedScript(url: url, isPad: true)?.contains("'pad'") == true)
    }

    @Test func `native consent covers capability enables and only always location escalation`() {
        for key in [DeviceSettingKey.wakeEnabled, .cameraEnabled, .healthSummaryEnabled] {
            #expect(IOSDeviceSettingsConsent.required(for: key, value: .boolean(true), locationMode: .off) != nil)
            #expect(IOSDeviceSettingsConsent.required(for: key, value: .boolean(false), locationMode: .off) == nil)
        }
        #expect(IOSDeviceSettingsConsent.required(
            for: .locationMode, value: .string("always"), locationMode: .whileUsing) == .locationAlways)
        #expect(IOSDeviceSettingsConsent.required(
            for: .locationMode, value: .string("always"), locationMode: .always) == nil)
        #expect(IOSDeviceSettingsConsent.required(
            for: .locationMode, value: .string("whileUsing"), locationMode: .off) == nil)
        #expect(IOSDeviceSettingsConsent.required(
            for: .locationPrecise, value: .boolean(true), locationMode: .always) == nil)
    }

    @Test func `request retirement rejects active and queued replies once and allows a replacement document`() async {
        let queue = DeviceSettingsRequestQueue()
        var completed: [String] = []
        var errors: [String] = []
        var releaseRetiredOperation: CheckedContinuation<Void, Never>?
        let activeReply = IOSDeviceSettingsReply { _, error in
            if let error { errors.append(error) }
            completed.append("active")
        }
        let pendingReply = IOSDeviceSettingsReply { _, error in
            if let error { errors.append(error) }
            completed.append("pending")
        }
        await withCheckedContinuation { started in
            queue.enqueue {
                await withCheckedContinuation { release in
                    releaseRetiredOperation = release
                    started.resume()
                }
                activeReply.finish(NSNull())
            } onCancel: {
                activeReply.retire()
            }
        }
        queue.enqueue {
            completed.append("stale write")
            pendingReply.finish(NSNull())
        } onCancel: {
            pendingReply.retire()
        }
        queue.cancel()
        #expect(completed == ["active", "pending"])
        #expect(errors.count == 2)
        await withCheckedContinuation { replacementFinished in
            queue.enqueue {
                completed.append("replacement")
                replacementFinished.resume()
            } onCancel: {
                Issue.record("Replacement document was unexpectedly retired")
            }
        }
        releaseRetiredOperation?.resume()
        await Task.yield()
        #expect(completed == ["active", "pending", "replacement"])
        #expect(errors.count == 2)
    }
}
