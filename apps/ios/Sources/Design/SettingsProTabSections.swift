import OpenClawKit
import SwiftUI

extension GatewaySessionInfo {
    var offersPairingUpgrade: Bool {
        !self.hasAdminScope && self.roleAllowsAdmin != false
    }
}

extension SettingsProTab {
    func destination(for route: SettingsRoute) -> some View {
        Group {
            if route == .deviceSettings {
                LocalDeviceSettingsScreen()
            } else if route == .espSetup {
                ESPDeviceSetupScreen()
            } else {
                List {
                    switch route {
                    case .deviceSettings, .voiceAndTalk, .notifications, .liveActivities, .permissions, .accessories,
                         .appearance, .chatPreferences, .coding, .storage, .sidebarPages, .skills, .plugins, .advanced:
                        EmptyView()
                    case .gateway:
                        self.gatewayDestination
                    case .gatewayDetails:
                        self.gatewayDetailsDestination
                    case .appleWatch:
                        self.appleWatchDestination
                    case .espSetup:
                        EmptyView()
                    case .approvals:
                        self.approvalsDestination
                    case .diagnostics:
                        self.diagnosticsDestination
                    case .about:
                        self.aboutDestination
                    case .licenses:
                        self.licensesDestination
                    }
                }
                .listStyle(.insetGrouped)
                .sheet(item: self.$systemReview) { ApprovalReviewSheet(prompt: $0) }
            }
        }
        .font(OpenClawType.body)
        .navigationTitle(title(for: route))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: route) {
            guard route == .appleWatch else { return }
            await self.appModel.refreshWatchMessagingStatus()
        }
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text(title(for: route))
                    .font(OpenClawType.headline)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .accessibilityIdentifier("Settings.Title.\(route)")
                    .foregroundStyle(.primary)
            }
            if let headerSidebarAction {
                OpenClawSidebarToolbarItem(
                    action: headerSidebarAction,
                    placement: .topBarLeading)
            }
        }
    }

    private var gatewayReconnectStatus: GatewayStatusSource {
        if self.isReconnectingGateway { return .progress(.connecting) }
        return GatewayStatusBuilder.reconnectSource(
            appModel: self.appModel,
            stableID: self.gatewayRegistry.activeStableID,
            pendingID: self.gatewayController.pendingConnectionStableID)
    }

    private var reconnectButtonBusy: Bool {
        self.isReconnectingGateway || (self.appModel.isManualGatewayConnectPending &&
            self.gatewayReconnectStatus.displayState == .connecting)
    }

    var gatewayDestination: some View {
        Group {
            if let current = self.gatewayRegistry.activeEntry {
                Section {
                    self.pairedGatewayRow(current)
                    self.gatewayStatusRow
                    self.watchRecoveryRow(current)
                } footer: {
                    if let gatewayActionStatusText {
                        SettingsFootnote(verbatim: gatewayActionStatusText)
                    } else if case let .problem(problem) = self.gatewayReconnectStatus,
                              !problem.isUnreachable || problem.kind == .unknown ||
                              problem != self.appModel.connection.sessionRetryProblem
                    {
                        SettingsFootnote(verbatim: problem.localizedMessage)
                    }
                }
                self.tailscaleIdentityCard(current)
            }
            self.pairedGatewaysCard
            Section {
                self.gatewayNavigationRow("Connection details", route: .gatewayDetails)
                self.gatewayNavigationRow("Diagnostics", route: .diagnostics)
            }
        }
    }

    private var gatewayRetryAvailable: Bool {
        !self.reconnectButtonBusy && self.gatewayReconnectStatus.offersReconnect(
            operatorConnected: self.appModel.isOperatorGatewayConnected)
    }

    private func retrySavedGateway() {
        Task {
            guard self.gatewayRetryAvailable else { return }
            await self.reconnectGateway()
        }
    }

    @ViewBuilder private var gatewayStatusRow: some View {
        let status = self.gatewayReconnectStatus
        let title = if case let .problem(problem) = status, problem.kind == .connectionRefused {
            String(localized: "Connection refused")
        } else {
            status.statusText
        }
        let label = HStack(spacing: 7) {
            Group {
                switch status {
                case .phase(.connected):
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(OpenClawBrand.ok)
                case .progress(.awaitingTrust):
                    Image(systemName: "lock.shield").foregroundStyle(.secondary)
                case .problem, .phase(.paused):
                    Image(systemName: "exclamationmark.circle.fill").foregroundStyle(OpenClawBrand.danger)
                case .progress, .phase(.connecting):
                    ProgressView().controlSize(.small)
                default:
                    Image(systemName: "minus.circle").foregroundStyle(.secondary)
                }
            }
            .font(SettingsType.label)
            .frame(width: 20)
            .accessibilityHidden(true)
            Text(verbatim: title)
                .font(SettingsType.label)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
        }
        if self.gatewayRetryAvailable {
            let layout = self.gatewayTextSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
                : AnyLayout(HStackLayout(spacing: 12))
            Button(action: self.retrySavedGateway) {
                layout {
                    label.frame(maxWidth: .infinity, alignment: .leading)
                    Text("Reconnect")
                        .font(SettingsType.label)
                        .foregroundStyle(Color(uiColor: OpenClawBrand.uiInfo))
                        .layoutPriority(1)
                }
                .contentShape(Rectangle())
            }
            .accessibilityLabel("Reconnect")
            .accessibilityValue(Text(verbatim: title))
            .disabled(self.appModel.isAppleReviewDemoModeEnabled)
        } else {
            label
        }
    }

    private var gatewayDetailsDestination: some View {
        Group {
            Section {
                SettingsDetailRow("Address", value: .verbatim(self.gatewayAddress))
                SettingsDetailRow("Server", value: .verbatim(self.gatewayServer))
            } header: {
                SettingsSectionTitle("Gateway")
            }
            self.deviceIdentityCard
            if !self.appModel.isLocalGatewayFixtureEnabled {
                self.manualGatewayCard
            }
            self.gatewayAdvancedCard
        }
    }

    /// Icons mark the Settings root only; rows on pages below it carry no icon.
    private func gatewayNavigationRow(_ title: LocalizedStringKey, route: SettingsRoute) -> some View {
        NavigationLink(value: route) {
            Text(title).font(SettingsType.label)
        }
    }

    var approvalsDestination: some View {
        Group {
            self.detailStatusCard(
                title: "Approvals",
                detail: .verbatim(self.notificationPresentation.needsAttention
                    ? String(localized: "Out-of-app approval alerts need notification permission.")
                    : (self.appModel.pendingExecApprovalCount == 0
                        ? String(localized: "No actions are waiting for review.")
                        : String(localized: "Review pending actions."))),
                value: self.notificationPresentation.needsAttention
                    ? .verbatim(String(localized: "Alerts Off"))
                    : (self.appModel.pendingExecApprovalCount == 0
                        ? .verbatim(String(localized: "Clear"))
                        : .verbatim(self.approvalWaitingText)),
                header: "Status")

            if self.notificationPresentation.needsAttention {
                self.approvalNotificationsWarningCard
            }

            self.approvalsReviewCard
        }
    }

    var appleWatchDestination: some View {
        Group {
            let watchStatus = self.appModel.watchMessagingStatus
            Section {
                SettingsDescriptionRow(
                    "Apple Watch",
                    description: .verbatim(watchStatus.appInstalled
                        ? String(localized: """
                        iPhone relay still works. \
                        Direct mode connects your watch straight to OpenClaw.
                        """)
                        : String(
                            localized: "Install the OpenClaw watch app before enabling direct mode.")),
                    value: .verbatim(
                        watchStatus.reachable
                            ? String(localized: "Reachable")
                            : (watchStatus.appInstalled
                                ? String(localized: "Installed")
                                : String(localized: "Unavailable"))))
                NavigationLink {
                    WatchMessageJournalView()
                } label: {
                    Text("Message Delivery").font(SettingsType.label)
                }
            } header: {
                SettingsSectionTitle("Status")
            }

            Section {
                SettingsDetailRow("Device", value: "Info and status")
                SettingsDetailRow("Notifications", value: "While app is active")
            } header: {
                SettingsSectionTitle("Direct mode")
            }

            Section {
                Button {
                    Task { await self.sendDirectWatchSetup() }
                } label: {
                    Text("Connect Apple Watch").font(SettingsType.label)
                }
                .disabled(
                    self.isSendingWatchDirectSetup
                        || !self.appModel.isOperatorGatewayConnected
                        || !self.appModel.hasOperatorAdminScope
                        || !watchStatus.appInstalled)
            } footer: {
                VStack(alignment: .leading, spacing: 8) {
                    if let statusText = self.watchDirectSetupStatusText {
                        SettingsFootnote(verbatim: statusText)
                    }
                    Text(
                        """
                        Your watch gets a one-time pairing code and its own credentials, \
                        with read and Talk access (no admin access). \
                        The microphone only starts when you tap Start on the watch. \
                        Away from your iPhone, OpenClaw needs a secure address the watch can reach.
                        """)
                        .font(SettingsType.footnote)
                }
            }
        }
    }

    var approvalNotificationsWarningCard: some View {
        Section {
            SettingsDescriptionRow(
                "Notifications are off",
                description: "Turn on notifications to get approval alerts when OpenClaw isn’t open.") {}
            Button {
                self.openNotificationsRouteFromApprovals()
            } label: {
                Text("Open Notifications").font(SettingsType.label)
            }
        }
    }

    @ViewBuilder
    var approvalsReviewCard: some View {
        if !self.appModel.pendingExecApprovalInboxItems.isEmpty {
            Section {
                ForEach(self.appModel.pendingExecApprovalInboxItems) { item in
                    let prompt = item.prompt
                    let title = prompt.commandPreview ?? prompt.commandText
                    let target = prompt.requiresLoginReview
                        ? prompt.loginDestination ?? String(localized: "Destination unavailable") : nil
                    Button {
                        self.appModel.presentPendingExecApprovalFromInbox(item.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            if let target {
                                Text(verbatim: target)
                                    .font(SettingsType.label)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Text(verbatim: title)
                                .font(SettingsType.label)
                                .foregroundStyle(.primary)
                                .lineLimit(2)
                            Text(item.prompt.gatewayStableID)
                                .font(SettingsType.description)
                                .foregroundStyle(SettingsInk.secondary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .accessibilityLabel(item.prompt.kind == "exec"
                        ? String(localized: "Review exec approval")
                        : String(localized: "Review approval"))
                    .accessibilityValue([target, title].compactMap(\.self).joined(separator: ", "))
                }
            } header: {
                SettingsSectionTitle("Pending approvals")
            }
        }

        if let pendingApproval = self.appModel.pendingExecApprovalPrompt {
            let offersAlways = pendingApproval.allowsAllowAlways && self.appModel
                .pendingExecApprovalPromptResolvedText == nil
            Section {
                if pendingApproval.showsLoginNotice {
                    ApprovalOrigin(prompt: pendingApproval)
                    Text(verbatim: pendingApproval.commandText)
                        .font(OpenClawType.mono)
                        .fixedSize(horizontal: false, vertical: true)
                    ApprovalScopeDetails(prompt: pendingApproval, offersAlways: offersAlways)
                } else {
                    ForEach(self.approvalItems, id: \.id) { item in
                        SettingsApprovalRow(item: item)
                    }
                    if let scope = pendingApproval.scope {
                        Text(verbatim: scope.summary)
                            .font(SettingsType.description)
                            .fixedSize(horizontal: false, vertical: true)
                        if let command = scope.command {
                            Text(verbatim: command)
                                .font(OpenClawType.mono)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                if let warningText = pendingApproval.warningText {
                    Text(ExecLoginReview.attributedWarning(warningText, offersAlways: offersAlways))
                        .font(SettingsType.description)
                        .foregroundStyle(OpenClawBrand.warn)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let errorText = self.appModel.pendingExecApprovalFailureText {
                    Text(errorText)
                        .font(SettingsType.description)
                        .foregroundStyle(OpenClawBrand.danger)
                }
                if let resolvedText = self.appModel.pendingExecApprovalPromptResolvedText {
                    Text(resolvedText)
                        .font(SettingsType.description)
                        .foregroundStyle(self.approvalOutcomeColor)
                    Button {
                        self.appModel.dismissPendingExecApprovalPrompt()
                    } label: {
                        Text("Dismiss")
                            .font(SettingsType.label)
                    }
                } else {
                    if pendingApproval.kind == "system-agent" {
                        SystemApprovalReviewButton(prompt: pendingApproval) { self.systemReview = pendingApproval }
                    } else {
                        if pendingApproval.allowsAllowOnce {
                            Button {
                                Task {
                                    await self.appModel.resolvePendingExecApprovalPrompt(
                                        decision: "allow-once", reviewedPrompt: pendingApproval)
                                }
                            } label: {
                                Text("Allow Once")
                                    .font(SettingsType.label)
                            }
                            .disabled(self.appModel.pendingExecApprovalPromptResolving)
                        }
                        if pendingApproval.allowsAllowAlways {
                            Button {
                                Task {
                                    await self.appModel.resolvePendingExecApprovalPrompt(
                                        decision: "allow-always", reviewedPrompt: pendingApproval)
                                }
                            } label: {
                                Text("Allow Always")
                                    .font(SettingsType.label)
                            }
                            .disabled(self.appModel.pendingExecApprovalPromptResolving)
                        }
                        if pendingApproval.allowsDeny {
                            Button(role: .destructive) {
                                Task {
                                    await self.appModel.resolvePendingExecApprovalPrompt(
                                        decision: "deny", reviewedPrompt: pendingApproval)
                                }
                            } label: {
                                Text("Deny")
                                    .font(SettingsType.label)
                            }
                            .disabled(self.appModel.pendingExecApprovalPromptResolving)
                        }
                    }
                    if self.appModel.pendingExecApprovalPromptResolving,
                       self.appModel.pendingExecApprovalPromptCanDismiss
                    {
                        Button(role: .cancel) {
                            self.appModel.dismissPendingExecApprovalPrompt()
                        } label: {
                            Text("Dismiss")
                                .font(SettingsType.label)
                        }
                    }
                }
            } header: {
                SettingsSectionTitle("Reviewing")
            }
        } else if self.appModel.pendingExecApprovalCount == 0 {
            Section {
                SettingsDescriptionRow(
                    "No approvals waiting",
                    description: .verbatim(self.approvalEmptyDetail)) {}
            }
        }
    }

    private var approvalOutcomeColor: Color {
        switch self.appModel.pendingExecApprovalPromptOutcome?.tone {
        case .success:
            OpenClawBrand.ok
        case .danger:
            OpenClawBrand.danger
        case .warning:
            OpenClawBrand.warn
        case .neutral, nil:
            .secondary
        }
    }

    var diagnosticsDestination: some View {
        Group {
            self.diagnosticChecksCard

            Section {
                self.gatewayActionButton(title: "Run Diagnostics", isBusy: self.isRefreshingGateway) {
                    Task { await self.runDiagnostics() }
                }
            } footer: {
                SettingsFootnote(
                    "Checks connection, discovery, Talk, and notifications without changing your settings.")
            }

            Section {
                SettingsDetailRow("Device", value: .verbatim(InstanceIdentity.deviceFamily))
                SettingsDetailRow(
                    "Platform",
                    value: .verbatim(DeviceInfoHelper.platformStringForDisplay()))
                SettingsDetailRow(
                    "App",
                    value: .verbatim(DeviceInfoHelper.openClawVersionString()))
                SettingsDetailRow("Model", value: .verbatim(DeviceInfoHelper.modelIdentifier()))
            } header: {
                SettingsSectionTitle("Device")
            }

            self.diagnosticsAdvancedCard
        }
    }

    @ViewBuilder var licensesDestination: some View {
        let documents = LicenseDocumentLoader.bundledDocuments()
        if documents.isEmpty {
            ContentUnavailableView(
                "No Licenses Bundled",
                systemImage: "doc.text",
                description: Text("License files aren’t available in this build."))
                .font(OpenClawType.body)
        } else {
            Section {
                ForEach(documents) { document in
                    NavigationLink {
                        LicenseDocumentDetailView(document: document)
                    } label: {
                        Text(document.title).font(SettingsType.label)
                    }
                }
            } footer: {
                SettingsFootnote("OpenClaw appreciates its partners in the open-source community.")
            }
            .accessibilityIdentifier("settings-licenses-list")
        }
    }

    /// Action row: the label in the row-label style, no icon, a spinner while it runs.
    func gatewayActionButton(
        title: LocalizedStringKey,
        isBusy: Bool,
        isDisabled: Bool = false,
        action: @escaping () -> Void) -> some View
    {
        Button(action: action) {
            HStack {
                Text(title).font(SettingsType.label)
                Spacer()
                if isBusy {
                    ProgressView().controlSize(.small)
                }
            }
            .contentShape(Rectangle())
        }
        // The list's own button style, so a disabled action dims like every other action row.
        .disabled(isBusy || isDisabled)
        .accessibilityLabel(Text(title))
    }

    var aboutDestination: some View {
        Group {
            Section {
                VStack(spacing: 12) {
                    OpenClawProMark(size: 96, shadowRadius: 18, interactive: true)
                        .accessibilityHidden(true)
                    VStack(spacing: 2) {
                        Text("OpenClaw")
                            .font(OpenClawType.title2SemiBold)
                        Text("Personal AI on your devices")
                            .font(OpenClawType.footnote)
                            .foregroundStyle(.secondary)
                        SettingsBuildMetadataStrip(metadata: DeviceInfoHelper.buildMetadata())
                            .padding(.top, 8)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 4)
                .accessibilityElement(children: .contain)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }

            // Concise public details only; deep hardware identifiers live in Diagnostics.
            Section {
                SettingsDetailRow("Device", value: .verbatim(InstanceIdentity.deviceFamily))
                SettingsDetailRow(
                    "iOS",
                    value: .verbatim(DeviceInfoHelper.iOSVersionStringForDisplay()))
                NavigationLink(value: SettingsRoute.diagnostics) {
                    Text("Diagnostics").font(SettingsType.label)
                }
            } header: {
                SettingsSectionTitle("Device")
            }

            Section {
                self.aboutLinkRow(title: "Support", url: URL(string: "https://community.openclaw.ai/")!)
                self.aboutLinkRow(title: "Website", url: URL(string: "https://openclaw.ai")!)
                self.aboutLinkRow(title: "Docs", url: URL(string: "https://docs.openclaw.ai")!)
                self.aboutLinkRow(title: "GitHub", url: URL(string: "https://github.com/openclaw/openclaw")!)
                self.aboutLinkRow(
                    title: "Discord",
                    url: URL(string: "https://openclaw.ai/discord?from=openclaw-app-ios-settings")!)
                NavigationLink(value: SettingsRoute.licenses) {
                    Text("Licenses").font(SettingsType.label)
                }
            } header: {
                SettingsSectionTitle("Resources")
            } footer: {
                SettingsFootnote("© 2026 OpenClaw Foundation. MIT License.")
            }
        }
    }

    /// About link row with explicit branded label; shorthand `Link("Title", ...)`
    /// would bypass the typography audit and OpenClawType styling. The trailing arrow says the
    /// row leaves the app, where a chevron would say it pushes a page.
    func aboutLinkRow(title: LocalizedStringKey, url: URL) -> some View {
        Link(destination: url) {
            HStack {
                Text(title)
                    .font(SettingsType.label)
                    .foregroundStyle(.primary)
                Spacer()
                Image(systemName: "arrow.up.right")
                    .font(OpenClawType.footnoteSemiBold)
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel(Text(title))
    }

    @ViewBuilder private var gatewaySetupRows: some View {
        let session = self.appModel.connection.operator.connectedInfo
        if let link = self.stagedGatewaySetupLink {
            if let destination = GatewayProxyLoginDestination(link: link) {
                NavigationLink {
                    GatewayProxyLoginSettingsView(destination: destination)
                } label: {
                    Text("Proxy login").font(SettingsType.label)
                }
            }
            self.gatewayActionButton(
                title: "Connect",
                isBusy: self.setupAttemptID != nil,
                isDisabled: self.connectingGateway != nil)
            {
                Task { await self.applySetupCodeAndConnect() }
            }
        } else {
            Button {
                self.showPairingCode()
                self.showGatewayPairing = true
            } label: {
                Text(session?.offersPairingUpgrade == true ? "Upgrade access" : "Add Gateway")
                    .font(SettingsType.label)
            }
            .disabled(self.connectingGateway != nil)
            .tint(Color(uiColor: OpenClawBrand.uiInfo))
            .accessibilityIdentifier("SettingsHub.PairGateway")
        }
    }

    @ViewBuilder private var gatewaySetupFooter: some View {
        let session = self.appModel.connection.operator.connectedInfo
        if let status = self.setupStatusLine, self.setupStatusText != nil {
            SettingsFootnote(verbatim: status)
        }
        if let session, !session.hasAdminScope, self.stagedGatewaySetupLink == nil {
            switch session.roleAllowsAdmin {
            case false?:
                SettingsFootnote("Your role limits access. Ask an administrator to change your role.")
            case true?:
                SettingsFootnote("Pair again with a full-access setup code.")
            case nil:
                SettingsFootnote(
                    "Pair again with a full-access setup code, or ask an administrator to check your role.")
            }
        }
    }

    @ViewBuilder private func watchRecoveryRow(_ entry: GatewaySettingsStore.GatewayRegistryEntry) -> some View {
        if self.appModel.hasHeldWatchMessages(for: entry.stableID) {
            NavigationLink {
                WatchMessageJournalView(recoveringFor: entry.stableID)
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Recover Watch messages").font(SettingsType.label)
                    Text("Review older Watch data before forgetting this connection.")
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                }
            }
        }
    }

    private var pairedGatewaysCard: some View {
        let others = self.gatewayRegistry.entries.filter {
            !GatewayStableIdentifier.matches($0.stableID, self.gatewayRegistry.activeStableID)
        }
        return Section {
            ForEach(others) { entry in
                self.pairedGatewayRow(entry)
                self.watchRecoveryRow(entry)
            }
            self.gatewaySetupRows
        } header: {
            if !others.isEmpty {
                SettingsSectionTitle("Other Gateways")
            }
        } footer: {
            self.gatewaySetupFooter
            if self.gatewayRegistry.activeEntry == nil, let gatewayActionStatusText {
                SettingsFootnote(verbatim: gatewayActionStatusText)
            }
        }
        .task(id: self.gatewayRegistry.entries.isEmpty) {
            await Self.prepareGatewayWatchJournal(
                appModel: self.appModel,
                hasSavedGateways: !self.gatewayRegistry.entries.isEmpty)
        }
    }

    static func prepareGatewayWatchJournal(appModel: NodeAppModel, hasSavedGateways: Bool) async {
        guard !appModel.isLocalGatewayFixtureEnabled, hasSavedGateways else { return }
        _ = try? await appModel.watchMessageJournal()
    }

    /// Offered for the selected Gateway when it is reached through Tailscale Serve.
    @ViewBuilder private func tailscaleIdentityCard(_ entry: GatewaySettingsStore.GatewayRegistryEntry) -> some View {
        if entry.personalTailscaleAuthentication == true ||
            (entry.useTLS && entry.host?.lowercased().hasSuffix(".ts.net") == true)
        {
            Section {
                self.settingsToggle("Use my Tailscale account", isOn: Binding(
                    get: { entry.personalTailscaleAuthentication == true },
                    set: { enabled in
                        guard GatewaySettingsStore.savePersonalTailscaleAuthentication(
                            stableID: entry.stableID,
                            enabled: enabled)
                        else {
                            self.gatewayActionStatusText = String(localized: "Couldn’t save the sign-in choice")
                            return
                        }
                        self.refreshGatewayRegistry()
                        Task { await self.reconnectGateway() }
                    }))
                    .disabled(self.connectingGateway != nil || self.isReconnectingGateway)
            } footer: {
                SettingsFootnote(
                    "Chat and Dashboard use your Tailscale identity instead of the shared token.")
            }
        }
    }

    func pairedGatewayRow(_ entry: GatewaySettingsStore.GatewayRegistryEntry) -> some View {
        let isActive = GatewayStableIdentifier.matches(
            entry.stableID,
            self.gatewayRegistry.activeStableID)
        let keepsConnected = self.gatewayRegistry.connectedStableIDs.contains {
            GatewayStableIdentifier.matches($0, entry.stableID)
        }
        let endpoint = self.gatewayEndpointSummary(entry)
        let identity = VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: entry.displayName)
                .font(isActive ? SettingsType.label.weight(.semibold) : SettingsType.label)
                .lineLimit(1)
                .truncationMode(.middle)
            if entry.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
                .caseInsensitiveCompare(endpoint) != .orderedSame
            {
                Text(verbatim: endpoint)
                    .font(SettingsType.description)
                    .foregroundStyle(SettingsInk.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        return HStack(spacing: 8) {
            if isActive {
                identity.accessibilityAddTraits(.isSelected)
            } else {
                Button {
                    Task { await self.switchGateway(to: entry) }
                } label: { identity }
                    .buttonStyle(.plain)
                    .disabled(self.connectingGateway != nil)
            }
            if !isActive, self.connectingGateway == .gateway(entry.id) {
                ProgressView().controlSize(.small)
            }
            Menu {
                Button {
                    self.gatewayNameDraft = entry.displayName
                    self.renamingGateway = entry
                } label: {
                    Label { Text("Rename").font(OpenClawType.body) } icon: { Image(systemName: "pencil") }
                }
                if !isActive {
                    Button {
                        if self.gatewayController.setGatewayConnectionEnabled(
                            stableID: entry.stableID,
                            enabled: !keepsConnected)
                        {
                            self.refreshGatewayRegistry()
                        }
                    } label: {
                        Text(keepsConnected ? "Disconnect" : "Keep connected").font(OpenClawType.body)
                    }
                }
                Button(role: .destructive) {
                    self.pendingForgetGateway = entry
                } label: {
                    Label { Text("Forget").font(OpenClawType.body) } icon: { Image(systemName: "trash") }
                }
                .disabled(self.appModel.hasHeldWatchMessages(for: entry.stableID))
            } label: {
                Image(systemName: "ellipsis")
                    .font(SettingsType.label.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(String(
                format: String(localized: "Options for %@"),
                self.gatewayRegistry.compactName(for: entry)))
        }
        .contentShape(Rectangle())
        .swipeActions {
            Button(role: .destructive) {
                self.pendingForgetGateway = entry
            } label: {
                Label {
                    Text("Forget")
                        .font(OpenClawType.captionSemiBold)
                } icon: {
                    Image(systemName: "trash")
                }
            }
            .disabled(self.appModel.hasHeldWatchMessages(for: entry.stableID))
        }
    }

    /// Connect is the group's action row: the label style, no icon, gray only while disabled.
    var manualGatewayCard: some View {
        Section {
            self.settingsToggle("Use Manual Gateway", isOn: self.manualGatewayEnabledBinding)
            SettingsInputRow("Host") {
                TextField(text: self.manualHostBinding, prompt: Text(verbatim: "—").font(SettingsType.value)) {
                    Text("Host").font(SettingsType.label)
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            }
            SettingsInputRow("Port") {
                TextField(text: self.manualPortBinding, prompt: Text(verbatim: "—").font(SettingsType.value)) {
                    Text("Port").font(SettingsType.label)
                }
                .keyboardType(.numberPad)
            }
            ManualGatewaySecurityRows(
                presentation: self.manualGatewayTransport,
                useTLS: self.manualGatewayTLSBinding,
                showsHelperRow: false)
            self.gatewayActionButton(
                title: "Connect",
                isBusy: self.connectingGateway == .manual,
                isDisabled: self.manualGatewayHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || self.manualGatewayHostIssue != nil
                    || !self.manualPortIsValid)
            {
                Task { await self.connectManual() }
            }
            .accessibilityIdentifier("SettingsHub.ManualConnect")
        } header: {
            SettingsSectionTitle("Manual setup")
        } footer: {
            VStack(alignment: .leading, spacing: 8) {
                if let hostIssue = self.manualGatewayHostIssue {
                    Text(hostIssue)
                        .font(SettingsType.footnote)
                        .foregroundStyle(OpenClawBrand.warn)
                }
                if let helperText = self.manualGatewayTransport.helperText {
                    SettingsFootnote(verbatim: helperText)
                }
            }
        }
        .disabled(self.setupAttemptID != nil)
    }

    private var manualGatewayHostIssue: String? {
        GatewayConnectionController.manualHostValidationMessage(host: self.manualGatewayHost)
    }

    private var manualGatewayTransport: GatewayManualTransportPresentation {
        GatewayConnectionController.manualTransportPresentation(
            host: self.manualGatewayHost,
            requestedTLS: self.manualGatewayTLS)
    }

    private var manualGatewayTLSBinding: Binding<Bool> {
        Binding(
            get: { self.manualGatewayTransport.effectiveTLS },
            set: { enabled in
                guard !self.manualGatewayTransport.requiresTLS else { return }
                self.manualGatewayContextPath = nil
                self.manualGatewayTLS = enabled
            })
    }

    @ViewBuilder
    var gatewayAdvancedCard: some View {
        Section {
            self.settingsToggle("Auto-connect on launch", isOn: self.$gatewayAutoConnect)
            // Fixtures never load the saved manual Gateway, so a credential edit would overwrite
            // its pair with blank fields and headers would target the wrong identity.
            if !self.appModel.isLocalGatewayFixtureEnabled {
                self.gatewaySecureField("Gateway Auth Token", text: self.gatewayCredentialBinding(\.token))
                self.gatewaySecureField("Gateway Password", text: self.gatewayCredentialBinding(\.password))
                if let destination = self.gatewayProxyLoginDestination {
                    NavigationLink {
                        GatewayProxyLoginSettingsView(destination: destination) {
                            Task { await self.reconnectGateway() }
                        }
                    } label: {
                        Text("Proxy login").font(SettingsType.label)
                    }
                    .accessibilityIdentifier("GatewaySettings.ProxyLogin")
                }
                if let headersStableID = self.gatewayCustomHeadersTargetStableID {
                    NavigationLink {
                        GatewayCustomHeadersSettingsView(gatewayStableID: headersStableID)
                    } label: {
                        Text("Custom Headers")
                            .font(SettingsType.label)
                    }
                }
            }
            if !self.appModel.isLocalGatewayFixtureEnabled,
               let attention = Self.gatewayAccessAttention(
                   in: self.gatewayRegistry, ingress: self.gatewayController.ingress)
            {
                Text(attention.message)
                    .font(SettingsType.description)
                    .foregroundStyle(SettingsInk.secondary)
                if self.gatewayController.ingress.signingIn {
                    Button {
                        self.gatewayController.ingress.cancelSignIn()
                    } label: {
                        Text("Cancel sign-in").font(SettingsType.label)
                    }
                } else if attention.canSignIn {
                    Button {
                        Task { await self.reconnectGateway(ingressAttention: attention) }
                    } label: {
                        Text("Sign in to Cloudflare Access").font(SettingsType.label)
                    }
                    .disabled(self.isReconnectingGateway)
                }
            }
            if !self.appModel.isLocalGatewayFixtureEnabled,
               let target = Self.gatewayAccessSessionTarget(
                   in: self.gatewayRegistry, ingress: self.gatewayController.ingress)
            {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Access Host")
                        .font(SettingsType.label)
                    Text(verbatim: target.origin.url.absoluteString)
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    Task {
                        await self.gatewayController.ingress.signOut(
                            stableID: target.stableID, expectedOrigin: target.origin)
                    }
                } label: {
                    Text("Sign out of Cloudflare Access").font(SettingsType.label)
                }
                Text("Signs out Gateways using this host’s Access session. Your browser may stay signed in.")
                    .font(SettingsType.description)
                    .foregroundStyle(SettingsInk.secondary)
            }
        } header: {
            SettingsSectionTitle("Advanced")
        }
        Section {
            Button(role: .destructive) {
                self.showResetOnboardingAlert = true
            } label: {
                // The destructive role's system red, as Clear Cache uses.
                Text("Reset Onboarding")
                    .font(SettingsType.label)
            }
        }
    }

    func gatewaySecureField(
        _ title: LocalizedStringKey,
        text: Binding<String>) -> some View
    {
        SettingsInputRow(title) {
            SecureField(text: text, prompt: Text(verbatim: "—").font(SettingsType.value)) {
                Text(title).font(SettingsType.label)
            }
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
        }
    }

    var diagnosticsAdvancedCard: some View {
        Section {
            self.settingsToggle("Debug logs", isOn: self.$discoveryDebugLogsEnabled)
                .onChange(of: self.discoveryDebugLogsEnabled) { _, enabled in
                    self.gatewayController.setDiscoveryDebugLoggingEnabled(enabled)
                }
            // The discovery status is the Discovery check's description above; this row only opens the log.
            NavigationLink {
                GatewayDiscoveryDebugLogView()
            } label: {
                Text("Logs").font(SettingsType.label)
            }
        } header: {
            SettingsSectionTitle("Discovery")
        }
    }

    var deviceIdentityCard: some View {
        Section {
            SettingsInputRow("Device Name") {
                TextField(text: self.$displayName, prompt: Text(verbatim: "—").font(SettingsType.value)) {
                    Text("Device Name").font(SettingsType.label)
                }
            }
            // A value, so it sits at the trailing edge; the full ID stays selectable.
            SettingsDetailRow("Instance ID", value: .verbatim(self.instanceId))
                .textSelection(.enabled)
        } header: {
            SettingsSectionTitle("Device")
        }
    }

    func settingsToggle(
        _ title: LocalizedStringKey,
        isOn: Binding<Bool>) -> some View
    {
        Toggle(isOn: isOn) {
            Text(title).font(SettingsType.label)
        }
        .tint(OpenClawBrand.switchOn)
    }
}
