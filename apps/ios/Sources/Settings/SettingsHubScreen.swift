import Foundation
import OpenClawChatUI
import OpenClawKit
import SwiftUI
import UIKit

struct SettingsHubScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(NodeAppModel.self) private var appModel
    @Environment(AppAppearanceModel.self) private var appearanceModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @AppStorage("screen.preventSleep") private var preventSleep = true
    @AppStorage(LiveActivityPreference.key) private var liveActivitiesEnabled = false
    @State private var showApprovalNotificationSettings = false
    @State private var embedCompatibility = DashboardEmbedCompatibility()
    @Binding var navigationPath: [SettingsRoute]
    var headerSidebarAction: OpenClawSidebarHeaderAction?
    var onRouteChange: ((SettingsRoute?) -> Void)?
    var onClose: (() -> Void)?
    var onSelectPage: ((RootTabs.SidebarDestination) -> Void)?
    var onTrySkill: ((String) -> Void)?
    /// Preset search text for the Skills or Plugins screen when search opens one for a named item.
    var toolQuery = ""
    var gatewaySetupRequest: GatewaySetupRequest?
    var onGatewaySetupRequestHandled: ((Int) -> Void)?

    var body: some View {
        NavigationStack(path: self.$navigationPath) {
            self.root
                .background(SidebarNavigationMarginAnchor())
                .navigationDestination(for: SettingsRoute.self) { route in
                    self.destination(route)
                        .toolbarColorScheme(self.colorScheme, for: .navigationBar)
                }
                .toolbarColorScheme(self.colorScheme, for: .navigationBar)
        }
        .tint(.primary)
        .sheet(isPresented: self.$showApprovalNotificationSettings) {
            DashboardPageScreen(
                path: RootTabs.notificationSettingsPath(
                    servingEnabled: NotificationServingPreference.isEnabled(),
                    disclosureAccepted: !PushBuildConfig.current.usesOpenClawHostedRelay
                        || PushEnrollmentConsent.disclosureAccepted),
                title: String(localized: "Notifications"),
                onClose: { self.showApprovalNotificationSettings = false })
                .openClawSheetHeaderEdge()
        }
        .onChange(of: self.navigationPath, initial: true) { _, path in
            self.onRouteChange?(path.last)
        }
    }

    private var root: some View {
        List {
            if let slot = self.accountSlot {
                Section { SettingsAccountHeader(profile: slot.profile, reservesDetail: slot.reservesDetail) }
            }

            Section {
                self.appearance
                self.link("Device Settings", icon: "iphone", route: .deviceSettings)
                    .accessibilityIdentifier("SettingsHub.DeviceSettings")
                NativeNotificationSettingsRow()
                self.link("Voice & Talk", icon: "mic", route: .voiceAndTalk)
                self.liveActivitiesRow
                self.link("Permissions", icon: "checkmark.shield", route: .permissions)
                self.link("Accessories", icon: "applewatch", route: .accessories)
                Toggle(isOn: self.$preventSleep) {
                    self.label("Keep screen awake", icon: "display")
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("SettingsHub.KeepAwake")
                self.link("Storage", icon: "internaldrive", route: .storage)
                    .accessibilityIdentifier("SettingsHub.Storage")
            } header: {
                SettingsSectionTitle("General")
            }

            Section {
                NativePersonalSettingsRow(agentID: self.agentID, agentName: self.appModel.chatAgentName)
                self.link("Chat", icon: "bubble.left", route: .chatPreferences)
                self.link("Coding", icon: "chevron.left.forwardslash.chevron.right", route: .coding)
                self.link("Sidebar", icon: "sidebar.left", route: .sidebarPages)
            } header: {
                SettingsSectionTitle("App")
            }

            Section {
                self.link("Skills", icon: "book", route: .skills)
                self.link("Plugins", icon: "shippingbox", route: .plugins)
            } header: {
                SettingsSectionTitle("Tools")
            }

            Section {
                self.gatewayRow
                if self.appModel.pendingExecApprovalCount > 0 {
                    NavigationLink(value: SettingsRoute.approvals) {
                        HStack {
                            self.label("Approvals", icon: "checkmark.circle")
                            Spacer()
                            SettingsValueText(.verbatim(self.appModel.pendingExecApprovalCount.formatted()))
                        }
                    }
                    .accessibilityIdentifier("SettingsHub.Approvals")
                }
                self.link("Advanced", icon: "slider.horizontal.3", route: .advanced)
            } header: {
                SettingsSectionTitle("OpenClaw")
            }

            Section {
                self.link("About", icon: "info.circle", route: .about)
            }

            Section {
                EmptyView()
            } footer: {
                let metadata = DeviceInfoHelper.buildMetadata()
                VStack(alignment: .leading, spacing: 2) {
                    SettingsFootnote(verbatim: String(format: String(localized: "Version %@"), metadata.versionDisplay))
                    let details = [
                        metadata.shortCommit.map { String(format: String(localized: "Commit %@"), $0) },
                        metadata.builtAt.map { date in
                            String(
                                format: String(localized: "Built %@"),
                                date.formatted(.relative(presentation: .numeric)))
                        },
                    ].compactMap(\.self)
                    if !details.isEmpty {
                        SettingsFootnote(verbatim: details.joined(separator: " · "))
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .task(id: self.accountRequest) { await self.refreshAccount(self.accountRequest) }
        .accessibilityIdentifier("SettingsHub.Native")
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let headerSidebarAction {
                OpenClawSidebarToolbarItem(action: headerSidebarAction, placement: .topBarLeading)
            }
            if let onClose {
                OpenClawSheetCloseItem(identifier: "SettingsHub.Close", action: onClose)
            }
        }
    }

    private var agentID: String {
        self.appModel.chatAgentId.trimmedNonEmpty ?? "main"
    }

    private var accountRequest: SettingsAccount.Request {
        SettingsAccount.Request(
            ownerID: self.appModel.chatViewModelOwnerID,
            authorityGeneration: self.appModel.operatorAuthorityGeneration,
            gatewayID: self.appModel.chatTranscriptCacheGatewayID,
            profileID: self.appModel.connection.operator.connectedInfo?.profileID,
            isConnected: self.appModel.isOperatorGatewayConnected &&
                !self.appModel.isLocalGatewayFixtureEnabled && !self.appModel.isAppleReviewDemoModeEnabled)
    }

    /// The header slot is decided before the list draws, so nothing below it moves: a known
    /// profile shows at once; an unknown one reserves the header's height with a still placeholder,
    /// unless this Gateway's last answer had nothing to show. While the app is still reaching its
    /// active Gateway (right after launch, the connection state flickers) the slot holds too; with
    /// no active Gateway, the fixture or demo mode there is no slot.
    private var accountSlot: (profile: SettingsAccount.Profile?, reservesDetail: Bool)? {
        let request = self.accountRequest
        if !request.isConnected {
            guard request.gatewayID != nil,
                  !self.appModel.isLocalGatewayFixtureEnabled, !self.appModel.isAppleReviewDemoModeEnabled
            else { return nil }
        }
        if let live = self.appModel.liveSettingsAccount, live.request == request {
            return live.profile.map { ($0, false) }
        }
        if let profile = self.knownProfile(for: request) { return (profile, false) }
        if !request.isConnected, self.appModel.lastGatewayProblem != nil { return nil }
        switch SettingsAccount.lastShape(gatewayID: request.gatewayID) {
        case .empty: return nil
        case .nameAndDetail: return (nil, true)
        case .name, nil: return (nil, false)
        }
    }

    private func knownProfile(for request: SettingsAccount.Request) -> SettingsAccount.Profile? {
        if let live = self.appModel.liveSettingsAccount, live.request == request { return live.profile }
        if let memo = self.appModel.settingsAccountDiskMemo, memo.request == request { return memo.profile }
        // When connected, a missing viewer is not evidence that the last signed-in user is still here.
        guard !request.isConnected || request.profileID != nil else { return nil }
        guard self.appModel.hasPreparedClientDatabases else { return nil }
        let profile: SettingsAccount.Profile? = self.appModel.sidebarCredentialBinding.flatMap { binding in
            try? self.appModel.makeChatOfflineStore()?.settingsProfile(binding: binding, profileID: request.profileID)
        }
        self.appModel.settingsAccountDiskMemo = SettingsAccount(request: request, profile: profile)
        return profile
    }

    /// Identity is scoped to the admitted operator connection, including same-host account changes.
    private func refreshAccount(_ request: SettingsAccount.Request) async {
        guard request.isConnected, request == self.accountRequest, !Task.isCancelled else { return }
        let gateway = self.appModel.operatorSession
        guard let route = await gateway.currentRoute() else { return }
        let data = try? await gateway.request(method: "users.self", params: [:], ifCurrentRoute: route)
        guard !Task.isCancelled, await gateway.currentRoute() == route, request == self.accountRequest else { return }
        let answer = data.map(SettingsAccount.Answer.init(selfProfile:)) ?? .unreadable
        let known = self.knownProfile(for: request)
        guard answer != .unreadable else {
            if known == nil { self.appModel.liveSettingsAccount = SettingsAccount(request: request, profile: nil) }
            return
        }
        var profile = answer.profile
        if let current = profile, current.id == known?.id, current.avatarRevision == known?.avatarRevision {
            profile?.avatar = known?.avatar
        }
        let store = await self.appModel.prepareChatOfflineStore()
        guard !Task.isCancelled, request == self.accountRequest else { return }
        let binding = self.appModel.sidebarCredentialBinding
        self.appModel.liveSettingsAccount = SettingsAccount(request: request, profile: profile)
        SettingsAccount.remember(answer, gatewayID: request.gatewayID)
        if let binding, profile != known || profile == nil {
            try? await store?.storeSettingsProfile(profile, binding: binding)
        }
        guard let current = profile, answer.shouldLoadAvatar(cached: current.avatar),
              let revision = current.avatarRevision, !Task.isCancelled, request == self.accountRequest else { return }
        let loader = IOSSourceResourceLoader(gateway: gateway, connectionProvider: self.appModel.chatMediaConnection)
        guard let data = await loader.settingsAvatar(profileID: current.id, revision: revision, route: route),
              !Task.isCancelled, request == self.accountRequest, data != current.avatar else { return }
        profile?.avatar = data
        self.appModel.liveSettingsAccount = SettingsAccount(request: request, profile: profile)
        if let binding { try? await store?.storeSettingsProfile(profile, binding: binding) }
    }

    /// The connection row names the host and stays quiet while everything works; only an
    /// exception (offline, limited access) shows as its value.
    private var gatewayRow: some View {
        NavigationLink(value: SettingsRoute.gateway) {
            HStack {
                Label {
                    Group {
                        if let name = self.appModel.gatewayServerName?.trimmedNonEmpty {
                            Text(verbatim: name)
                        } else {
                            Text("Connection")
                        }
                    }
                    .font(SettingsType.label)
                    .lineLimit(1)
                    .truncationMode(.middle)
                } icon: {
                    NativeSettingsRowIcon(systemName: "dot.radiowaves.left.and.right")
                }
                if let exception = self.gatewayException {
                    Spacer(minLength: 8)
                    SettingsValueText(.verbatim(exception))
                }
            }
        }
        .accessibilityIdentifier("SettingsHub.Gateway")
    }

    private var gatewayException: String? {
        if !self.appModel.isOperatorGatewayConnected {
            return String(localized: "Offline")
        }
        if !self.appModel.hasOperatorAdminScope {
            return String(localized: "Limited access")
        }
        return nil
    }

    private var appearance: some View {
        Picker(selection: Binding(
            get: { self.appearanceModel.preference },
            set: {
                self.appearanceModel.select($0)
                Task { await self.appModel.syncAppearancePreferences() }
            })) {
                Text("System").font(OpenClawType.body).tag(AppAppearancePreference.system)
                Text("Light").font(OpenClawType.body).tag(AppAppearancePreference.light)
                Text("Dark").font(OpenClawType.body).tag(AppAppearancePreference.dark)
            } label: {
                self.label("Appearance", icon: "sun.max")
            }
            .settingsMenuPicker()
                .accessibilityIdentifier("SettingsHub.Appearance")
    }

    /// Like Notifications, the row stays quiet once the feature is on and says Off until then.
    private var liveActivitiesRow: some View {
        NavigationLink(value: SettingsRoute.liveActivities) {
            HStack {
                self.label("Live Activities", icon: "platter.filled.top.iphone")
                if !self.liveActivitiesEnabled {
                    Spacer(minLength: 8)
                    SettingsValueText("Off")
                }
            }
        }
        .accessibilityIdentifier("SettingsHub.LiveActivities")
    }

    private func label(_ title: LocalizedStringKey, icon: String) -> some View {
        Label {
            Text(title).font(SettingsType.label)
        } icon: {
            NativeSettingsRowIcon(systemName: icon)
        }
    }

    private func link(_ title: LocalizedStringKey, icon: String, route: SettingsRoute) -> some View {
        NavigationLink(value: route) { self.label(title, icon: icon) }
    }

    @ViewBuilder
    private func destination(_ route: SettingsRoute) -> some View {
        switch route {
        case .voiceAndTalk:
            LocalDeviceSettingsScreen(layout: .voiceAndTalk)
                .navigationTitle("Voice & Talk")
                .navigationBarTitleDisplayMode(.inline)
        case .liveActivities:
            LiveActivitySettingsScreen()
        case .permissions:
            LocalDeviceSettingsScreen(layout: .permissions)
                .navigationTitle("Permissions")
                .navigationBarTitleDisplayMode(.inline)
        case .accessories:
            // Icons mark the Settings root only; pages below it are plain rows.
            List {
                NavigationLink(value: SettingsRoute.appleWatch) {
                    Text("Apple Watch").font(SettingsType.label)
                }
                .accessibilityIdentifier("settings-watch-row")
                NavigationLink(value: SettingsRoute.espSetup) {
                    Text("ESP device setup").font(SettingsType.label)
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Accessories")
            .navigationBarTitleDisplayMode(.inline)
        case .chatPreferences:
            NativeChatSettingsScreen()
        case .coding:
            NativeCodingSettingsScreen()
        case .storage:
            NativeStorageSettingsScreen()
        case .sidebarPages:
            RootSidebarPagesEditor(onSelect: { self.onSelectPage?($0) }, presentedAsSheet: false)
        case .skills, .plugins:
            NativeToolSettingsScreen(
                kind: route == .skills ? .skills : .plugins,
                agentID: self.agentID,
                agentName: self.appModel.chatAgentName,
                gatewayName: self.appModel.gatewayServerName,
                initialQuery: self.toolQuery,
                onTrySkill: self.onTrySkill)
        case .advanced:
            self.advanced
        default:
            SettingsProTab(
                directRoute: route,
                registersNavigationDestinations: false,
                acceptsGatewaySetupRequests: route == .gateway,
                onApprovalNotificationsRoute: { _ in self.showApprovalNotificationSettings = true },
                gatewaySetupRequest: self.gatewaySetupRequest,
                onGatewaySetupRequestHandled: self.onGatewaySetupRequestHandled)
        }
    }

    private var advanced: some View {
        Group {
            let config = self.appModel.activeGatewayConnectConfig
            if Self.usesDashboard(
                isOperatorConnected: self.appModel.isOperatorGatewayConnected,
                hasOperatorAdminScope: self.appModel.hasOperatorAdminScope,
                isDemoMode: self.appModel.isAppleReviewDemoModeEnabled,
                isScreenshotMode: ProcessInfo.processInfo.arguments.contains("--openclaw-screenshot-mode")),
                let url = AuthenticatedControlUI.pageURL(
                    config: config,
                    path: DashboardRouteMap.settingsPath,
                    queryItems: [])
            {
                EmbeddedDashboardContent(
                    appModel: self.appModel,
                    appearanceModel: self.appearanceModel,
                    gatewayController: self.gatewayController,
                    url: url,
                    config: config,
                    openPanel: { panel in
                        if let route = Self.route(for: panel) {
                            self.navigationPath.append(route)
                        }
                    },
                    embedCompatibility: self.embedCompatibility,
                    openGateway: { self.navigationPath.append(.gateway) })
            } else {
                List {
                    Section {
                        self.gatewayRow
                    } footer: {
                        if self.appModel.isOperatorGatewayConnected, !self.appModel.hasOperatorAdminScope {
                            SettingsFootnote("Advanced settings require full access.")
                        }
                    }
                }
            }
        }
        .navigationTitle("Advanced")
        .navigationBarTitleDisplayMode(.inline)
    }

    static func usesDashboard(
        isOperatorConnected: Bool,
        hasOperatorAdminScope: Bool,
        isDemoMode: Bool,
        isScreenshotMode: Bool) -> Bool
    {
        isOperatorConnected && hasOperatorAdminScope && !isDemoMode && !isScreenshotMode
    }

    static func route(for panel: DeviceSettingsPanel) -> SettingsRoute? {
        switch panel {
        case .connection, .gateways: .gateway
        case .watch: .appleWatch
        case .diagnostics: .diagnostics
        case .licenses: .licenses
        case .about: .about
        case .aiSetup, .quickChatShortcut, .microphoneTest, .browserImport, .debug: nil
        }
    }
}

struct EmbeddedDashboardContent: View {
    @State private var bridge: IOSDeviceSettingsBridge
    @State private var failedAccessBoundaryIdentity: Int?
    private let appModel: NodeAppModel
    private let appearanceModel: AppAppearanceModel
    let embedCompatibility: DashboardEmbedCompatibility?
    let url: URL
    let config: GatewayConnectConfig?
    let openGateway: (() -> Void)?

    init(
        appModel: NodeAppModel,
        appearanceModel: AppAppearanceModel,
        gatewayController: GatewayConnectionController,
        url: URL,
        config: GatewayConnectConfig?,
        openPanel: @escaping (DeviceSettingsPanel) -> Void,
        embedCompatibility: DashboardEmbedCompatibility? = nil,
        openGateway: (() -> Void)? = nil)
    {
        self.appModel = appModel
        self.appearanceModel = appearanceModel
        self.url = url
        self.config = config
        self.openGateway = openGateway
        self.embedCompatibility = embedCompatibility
        self._bridge = State(initialValue: IOSDeviceSettingsBridge(
            appModel: appModel,
            appearanceModel: appearanceModel,
            gatewayController: gatewayController,
            openPanel: openPanel,
            onStatusRequest: { [weak embedCompatibility] in
                embedCompatibility?.didReceiveStatusRequest()
            }))
    }

    var body: some View {
        let storedOperatorToken = AuthenticatedControlUI.storedOperatorToken(config: self.config)
        let authorization = self.config?.ingressAuthorization
        let webContentIdentity = AuthenticatedControlUI.webContentIdentity(
            config: self.config,
            storedOperatorToken: storedOperatorToken,
            authorizationRevision: authorization?.revision)
        Group {
            if let loadError = self.embedCompatibility?.loadError {
                self.loadErrorView(loadError)
            } else {
                VStack(spacing: 0) {
                    self.gatewayUpgradeBanner
                    self.ingressSignInGuidance
                    if let authorization, authorization.requiresForegroundSignIn {
                        if let cookie = authorization.dashboardCookie(self.url) {
                            if self.failedAccessBoundaryIdentity == webContentIdentity {
                                self.accessUnavailable
                            } else {
                                self.dashboardWebView(
                                    accessCookie: cookie,
                                    authorization: authorization,
                                    webContentIdentity: webContentIdentity,
                                    onAccessCookieBoundaryFailure: {
                                        self.failedAccessBoundaryIdentity = webContentIdentity
                                    })
                            }
                        } else {
                            self.accessUnavailable
                        }
                    } else {
                        if self.failedAccessBoundaryIdentity == webContentIdentity {
                            self.accessUnavailable
                        } else {
                            self.dashboardWebView(
                                accessCookie: nil,
                                authorization: authorization,
                                webContentIdentity: webContentIdentity,
                                onAccessCookieBoundaryFailure: {
                                    self.failedAccessBoundaryIdentity = webContentIdentity
                                })
                        }
                    }
                }
            }
        }
        // The error page has no web view for `.id` to recreate, and the error outlives this view while
        // a Gateway switch reconnects. Each new view or identity loads once, as the web view did.
        .onChange(of: webContentIdentity, initial: true) { _, _ in
            self.embedCompatibility?.reload()
        }
    }

    @MainActor
    private func dashboardWebView(
        accessCookie: HTTPCookie?,
        authorization: GatewayIngressAuthorization?,
        webContentIdentity: Int,
        onAccessCookieBoundaryFailure: (@MainActor () -> Void)? = nil) -> some View
    {
        let config = self.config
        let url = self.url
        let nativeAuthProvider = IOSDashboardNativeGatewayAuthProvider(appModel: self.appModel, config: self.config)
        let storedOperatorToken = AuthenticatedControlUI.storedOperatorToken(config: config)
        let authScript: String?
        let authScriptProvider: (@MainActor () async -> String?)?
        if authorization != nil {
            authScript = AuthenticatedControlUI.authUserScript(
                config: config,
                pageURL: url,
                usesNativeNavigationChrome: true)
            authScriptProvider = {
                let credentials = await nativeAuthProvider?.legacyCredentials()
                return AuthenticatedControlUI.authUserScript(
                    config: config,
                    pageURL: url,
                    legacyCredentials: credentials,
                    usesNativeNavigationChrome: true)
            }
        } else {
            authScript = AuthenticatedControlUI.authUserScript(
                config: config,
                pageURL: url,
                storedOperatorToken: storedOperatorToken,
                usesNativeNavigationChrome: true)
            authScriptProvider = nil
        }
        return AuthenticatedControlUIWebView(
            url: url,
            authScript: authScript,
            tls: config?.tls,
            authScriptProvider: authScriptProvider,
            nativeGatewayAuthProvider: nativeAuthProvider,
            basicProxyCredentialProvider: {
                AuthenticatedControlUI.basicProxyCredential(config: config)
            },
            basicProxyDestination: config?.ingressAuthorization?.basicLogin?.destination,
            deviceSettingsBridge: self.bridge,
            usesNativeEmbed: true,
            nativeAppearance: self.appearanceModel.appearance,
            embedCompatibility: self.embedCompatibility,
            accessCookie: accessCookie,
            accessAdmissionIsCurrent: authorization?.isCurrent,
            accessResponseCheck: authorization?.checkResponse,
            onAccessCookieBoundaryFailure: onAccessCookieBoundaryFailure)
            .id(webContentIdentity)
            .accessibilityIdentifier("SettingsHub.Dashboard")
            .toolbar {
                if accessCookie != nil, let openGateway, self.embedCompatibility?.needsNativeSignInUpgrade != true {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: openGateway) { Image(systemName: "gearshape") }
                            .accessibilityLabel("Open Gateway settings")
                    }
                }
            }
    }

    private var accessUnavailable: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(
                "The web app is unavailable with this Cloudflare session. Native chat and settings still work.")
                .font(OpenClawType.body)
            if let openGateway {
                Button(action: openGateway) {
                    Text("Open Gateway settings")
                        .font(OpenClawType.subheadSemiBold)
                }
            }
        }
        .padding()
        .accessibilityIdentifier("SettingsHub.AccessUnavailable")
    }

    @ViewBuilder private var ingressSignInGuidance: some View {
        if self.config?.ingressAuthorization?.requiresForegroundSignIn == true,
           self.embedCompatibility?.needsNativeSignInUpgrade == true
        {
            VStack(alignment: .leading, spacing: 8) {
                Text(
                    "This page requires a Gateway web app that supports native app sign-in. " +
                        "If it can’t connect, update the Gateway. " +
                        "Native chat and settings remain available.")
                    .font(OpenClawType.footnote)
                    .accessibilityIdentifier("SettingsHub.NativeSignInGuidance")
                if let openGateway {
                    Button(action: openGateway) {
                        Text("Open Gateway settings")
                            .font(OpenClawType.subheadSemiBold)
                    }
                    .accessibilityIdentifier("SettingsHub.NativeSignInGuidance.OpenGateway")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
            .background(OpenClawBrand.warn.opacity(0.12))
        }
    }

    private func loadErrorView(_ error: DashboardEmbedCompatibility.LoadError) -> some View {
        VStack(spacing: 12) {
            Text("Web app unavailable")
                .font(OpenClawType.subheadSemiBold)
            if case let .http(statusCode) = error {
                Text(String(
                    format: String(localized: "The Gateway returned HTTP %ld (%@)."),
                    statusCode,
                    HTTPURLResponse.localizedString(forStatusCode: statusCode).capitalized))
                    .font(OpenClawType.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button {
                self.embedCompatibility?.reload()
            } label: {
                Text("Try again")
                    .font(OpenClawType.subheadSemiBold)
            }
            .openClawProminentButton()
            .accessibilityIdentifier("SettingsHub.DashboardReload")
            if let openGateway {
                Button(action: openGateway) {
                    Text("Open Gateway settings")
                        .font(OpenClawType.subheadSemiBold)
                }
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("SettingsHub.DashboardError")
    }

    @ViewBuilder private var gatewayUpgradeBanner: some View {
        if let openGateway, self.embedCompatibility?.needsGatewayUpgrade == true {
            VStack(alignment: .leading, spacing: 8) {
                Text("This Gateway’s web app is older than this app. Update the Gateway to manage settings here.")
                    .font(OpenClawType.footnote)
                    .accessibilityIdentifier("SettingsHub.GatewayUpgradeWarning")
                Button(action: openGateway) {
                    Text("Open Gateway settings")
                        .font(OpenClawType.subheadSemiBold)
                }
                .accessibilityIdentifier("SettingsHub.UpgradeGateway")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
            .background(OpenClawBrand.warn.opacity(0.12))
        }
    }
}

private struct NativeStorageSettingsScreen: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var bytes: Int64?
    @State private var updating = false
    @State private var confirmsClear = false
    @State private var failure: LocalizedStringKey?

    var body: some View {
        List {
            if let bytes {
                Section {
                    self.mediaCacheRow(bytes: bytes)
                }
            }
            if let failure {
                Section {
                    Text(failure).font(SettingsType.label).foregroundStyle(SettingsInk.secondary)
                    if self.bytes == nil {
                        Button { Task { await self.update() } } label: {
                            Text("Try again").font(OpenClawType.body)
                        }
                    }
                }
            }
            if self.updating || (self.bytes == nil && self.failure == nil) {
                ProgressView()
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("Storage")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityIdentifier("Storage.Native")
        .task { await self.update() }
        .alert("Clear media cache?", isPresented: self.$confirmsClear) {
            Button(role: .cancel) {} label: { Text("Cancel").font(OpenClawType.body) }
            Button(role: .destructive) { Task { await self.update(clearing: true) } } label: {
                Text("Clear").font(OpenClawType.body)
            }
        } message: {
            (self.removedFromDevice + Text(verbatim: " ")
                + Text("Conversations, drafts, and messages waiting to send are kept."))
                .font(OpenClawType.body)
        }
    }

    private var removedFromDevice: Text {
        UIDevice.current.userInterfaceIdiom == .pad
            ? Text("Removes downloaded media and files from this iPad.")
            : Text("Removes downloaded media and files from this iPhone.")
    }

    private func mediaCacheRow(bytes: Int64) -> some View {
        let layout = self.dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            VStack(alignment: .leading, spacing: 2) {
                Text("Media cache").font(SettingsType.label)
                Text(verbatim: bytes.formatted(
                    .byteCount(style: .file, allowedUnits: bytes == 0 ? .bytes : .all, spellsOutZero: false)))
                    .font(SettingsType.description)
                    .foregroundStyle(SettingsInk.secondary)
                    .monospacedDigit()
            }
            .accessibilityElement(children: .combine)
            if !self.dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 0) }
            Button(role: .destructive) {
                self.confirmsClear = true
            } label: {
                Text("Clear")
                    .font(SettingsType.label)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .disabled(self.updating || bytes == 0)
            .accessibilityIdentifier("Storage.ClearCache")
        }
    }

    private func update(clearing: Bool = false) async {
        guard !self.updating else { return }
        self.updating = true
        self.failure = nil
        defer { self.updating = false }
        do {
            self.bytes = if clearing {
                try await self.appModel.clearLocalMediaCache()
            } else {
                try await self.appModel.localMediaCacheBytes()
            }
        } catch {
            self.failure = clearing ? "Couldn’t clear the cache." : "Couldn’t read storage."
        }
    }
}

/// The signed-in person as `users.self` reports them: the name the Control UI profile shows
/// (display name, else GitHub login, else email) and the email as the one secondary line.
struct SettingsAccount: Equatable {
    struct Request: Equatable {
        let ownerID: String
        let authorityGeneration: UInt64
        let gatewayID: String?
        let profileID: String?
        let isConnected: Bool
    }

    typealias Profile = OpenClawCachedSettingsProfile

    /// What one `users.self` read gave.
    enum Answer: Equatable {
        case profile(Profile, hasUploadedAvatar: Bool = false)
        /// The profile has no name, login or email (a token-only owner).
        case empty
        case unreadable

        init(selfProfile data: Data) {
            guard let profile = try? JSONDecoder().decode(SelfProfile.self, from: data).profile else {
                self = .unreadable
                return
            }
            let email = profile.emails?.lazy.compactMap(\.trimmedNonEmpty).first
            let login = profile.githubIdentity?.login.trimmedNonEmpty
            guard let name = profile.displayName?.trimmedNonEmpty ?? login ?? email else {
                self = .empty
                return
            }
            self = .profile(
                Profile(
                    id: profile.id,
                    name: name,
                    detail: email == name ? nil : email,
                    avatarRevision: profile.updatedAt),
                hasUploadedAvatar: profile.hasAvatar == true)
        }

        var profile: Profile? {
            guard case let .profile(profile, _) = self else { return nil }
            return profile
        }

        func shouldLoadAvatar(cached: Data?) -> Bool {
            guard case let .profile(_, hasUploadedAvatar) = self else { return false }
            // The profile revision covers uploads, not portraits resolved from an external provider.
            return cached == nil || !hasUploadedAvatar
        }
    }

    /// The header's shape from this Gateway's last answer, so the first frame can reserve it.
    enum Shape: String {
        case empty
        case name
        case nameAndDetail
    }

    private struct SelfProfile: Decodable {
        struct Profile: Decodable {
            struct GitHubIdentity: Decodable {
                let login: String
            }

            let id: String
            let updatedAt: Int?
            let hasAvatar: Bool?
            let displayName: String?
            let emails: [String]?
            let githubIdentity: GitHubIdentity?
        }

        let profile: Profile
    }

    let request: Request
    let profile: Profile?

    private static func shapeKey(_ gatewayID: String) -> String {
        "settings.accountHeader.shape." + gatewayID
    }

    static func lastShape(gatewayID: String?, defaults: UserDefaults = .standard) -> Shape? {
        gatewayID.flatMap { defaults.string(forKey: self.shapeKey($0)) }.flatMap(Shape.init(rawValue:))
    }

    /// Keeps only the shape (never the name or email) of a readable answer.
    static func remember(_ answer: Answer, gatewayID: String?, defaults: UserDefaults = .standard) {
        guard let gatewayID else { return }
        let shape: Shape
        switch answer {
        case .unreadable: return
        case .empty: shape = .empty
        case let .profile(profile, _): shape = profile.detail == nil ? .name : .nameAndDetail
        }
        defaults.set(shape.rawValue, forKey: self.shapeKey(gatewayID))
    }
}

/// Account header in the place of the iOS Settings account row. There is no profile screen to
/// open on iPhone yet, so it is a plain header: no chevron, no tap. Until the profile is known it
/// draws the same layout as a still, faint placeholder, and the profile fades in over it.
private struct SettingsAccountHeader: View {
    let profile: SettingsAccount.Profile?
    let reservesDetail: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .title2) private var avatarSize = 60.0
    @ScaledMetric(relativeTo: .title2) private var placeholderWidth = 140.0

    /// The chat skeleton's tone.
    private static let skeleton = Color.primary.opacity(0.07)

    var body: some View {
        ZStack(alignment: .leading) {
            self.placeholder
                .opacity(self.profile == nil ? 1 : 0)
                .accessibilityHidden(true)
            if let profile {
                self.content(profile)
                    .transition(.opacity)
            }
        }
        .animation(self.reduceMotion ? nil : .easeOut(duration: 0.2), value: self.profile)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("SettingsHub.Account")
    }

    private var layout: AnyLayout {
        self.dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(spacing: 14))
    }

    private func content(_ profile: SettingsAccount.Profile) -> some View {
        self.layout {
            Group {
                if let bytes = profile.avatar, let image = UIImage(data: bytes) {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Text(verbatim: AgentIdentityPresentation.initialsBadge(for: profile.name))
                        .font(OpenClawType.avatar(size: 24))
                        .foregroundStyle(.white)
                }
            }
            .frame(width: self.avatarSize, height: self.avatarSize)
            .background(Color(uiColor: .systemGray).gradient)
            .clipShape(Circle())
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: profile.name)
                    .font(OpenClawType.title3SemiBold)
                    .foregroundStyle(.primary)
                if let detail = profile.detail {
                    Text(verbatim: detail)
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                }
            }
        }
    }

    /// Same fonts and stack as the header, so it takes the header's exact height: a circle and
    /// one bar where the name goes; the email line, when the last answer had one, is kept blank.
    private var placeholder: some View {
        self.layout {
            Circle()
                .fill(Self.skeleton)
                .frame(width: self.avatarSize, height: self.avatarSize)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: " ")
                    .font(OpenClawType.title3SemiBold)
                    .frame(width: self.placeholderWidth, alignment: .leading)
                    .background(Capsule().fill(Self.skeleton).padding(.vertical, 6))
                if self.reservesDetail {
                    Text(verbatim: " ")
                        .font(SettingsType.description)
                }
            }
        }
    }
}
