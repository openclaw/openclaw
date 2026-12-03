import AppKit
import Observation
import OpenClawDiscovery
import OpenClawKit
import SwiftUI

struct ConnectionSettingsView: View {
    @Bindable var state: AppState
    let isActive: Bool
    private let healthStore = HealthStore.shared
    private let gatewayManager = GatewayProcessManager.shared
    @State private var gatewayDiscovery: GatewayDiscoveryModel
    @State private var localHostingError: String?
    @State private var remoteStatus: RemoteStatus = .idle
    @State private var showConnectionEditor = false
    @State private var openClawID: OpenClawIDSettingsModel
    private let isPreview = ProcessInfo.processInfo.isPreview
    private var isNixMode: Bool {
        ProcessInfo.processInfo.isNixMode
    }

    private var gatewayStatus: GatewayEnvironmentStatus {
        self.gatewayManager.environmentStatus
    }

    init(
        state: AppState,
        isActive: Bool = true,
        openClawID: OpenClawIDSettingsModel = OpenClawIDSettingsModel(),
        gatewayDiscovery: GatewayDiscoveryModel = GatewayDiscoveryModel(localDisplayName: InstanceIdentity.displayName))
    {
        self.state = state
        self.isActive = isActive
        _openClawID = State(initialValue: openClawID)
        _gatewayDiscovery = State(initialValue: gatewayDiscovery)
    }

    var body: some View {
        Form {
            self.statusSection
            if MacOpenClawIDFeature.isEnabled, let presentation = self.openClawID.presentation(state: self.state) {
                OpenClawIDSettingsSection(presentation: presentation, model: self.openClawID)
            }
            self.gatewayModeSection

            // The Remote section owns this banner in remote mode; Local and Not configured
            // still need to see conflicts and rejected saves.
            if self.state.connectionMode != .remote,
               self.state.gatewayConfigConflict != nil || self.state.gatewayConfigSyncFailure != nil
            {
                Section(self.state.gatewayConfigConflict != nil ? "Remote Access" : "Connection") {
                    GatewayConfigConflictRecoveryView(state: self.state)
                }
            }

            switch self.state.connectionMode {
            case .unconfigured:
                EmptyView()
            case .local:
                self.localGatewaySection
                TailscaleIntegrationSection(
                    connectionMode: self.state.connectionMode,
                    isPaused: self.state.isPaused,
                    isActive: self.isActive)
            case .remote:
                self.remoteAccessSection
                self.localHostingSection
                self.nearbyGatewaysSection
            }

            if self.protectedTokenFailure == nil { self.dashboardSettingsSection }
        }
        .formStyle(.grouped)
        .onAppear { self.updateActiveWork(active: self.isActive) }
        .onChange(of: self.isActive) { _, active in
            self.updateActiveWork(active: active)
        }
        .onChange(of: self.state.connectionMode) { _, _ in
            guard !self.isPreview else { return }
            self.updateNearbyDiscovery(active: self.isActive)
        }
        .onDisappear { self.gatewayDiscovery.stop() }
        .sheet(isPresented: self.$showConnectionEditor) {
            PrimaryGatewayConnectionEditor(state: self.state) {
                self.remoteStatus = .idle
            }
        }
    }

    private func updateActiveWork(active: Bool) {
        guard !self.isPreview else { return }
        if active { self.refreshGatewayStatus() }
        self.updateNearbyDiscovery(active: active)
    }

    private func updateNearbyDiscovery(active: Bool) {
        // Only Remote shows Nearby Gateways; browsing makes macOS ask for Local Network access.
        if active, self.state.connectionMode == .remote {
            self.gatewayDiscovery.start()
        } else {
            self.gatewayDiscovery.stop()
        }
    }

    // MARK: - Status

    private var statusSection: some View {
        Section {
            HStack(spacing: 12) {
                Image(systemName: self.connectionStatusIcon)
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(self.connectionStatusTint)
                    .frame(width: 32, height: 32)

                VStack(alignment: .leading, spacing: 2) {
                    Text(self.connectionStatusTitle)
                        .font(.headline)
                    Text(self.connectionStatusSubtitle)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if self.protectedTokenFailure != nil, !self.healthShowsTokenHelp { self.tokenHelpLink }
                }

                Spacer(minLength: 12)

                if let latency = self.latencyText {
                    Text(latency)
                        .font(.callout.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private var latencyText: String? {
        guard ControlChannel.shared.state == .connected,
              self.localGatewayFailure == nil,
              let ping = ControlChannel.shared.lastPingMs
        else { return nil }
        return String(format: String(localized: "%lld ms"), Int(ping))
    }

    private var connectionStatusIcon: String {
        switch self.state.connectionMode {
        case .local: "desktopcomputer"
        case .remote: self.state.remoteTransport == .ssh ? "point.3.connected.trianglepath.dotted" : "network"
        case .unconfigured: "questionmark.circle"
        }
    }

    private var connectionStatusTint: Color {
        if self.localGatewayFailure != nil { return .red }
        switch ControlChannel.shared.state {
        case .connected: return .green
        case .connecting, .disconnected, .degraded: return .orange
        }
    }

    private var connectionStatusTitle: String {
        switch self.state.connectionMode {
        case .local: "Local Gateway"
        case .remote: self.state.remoteTransport == .ssh ? "Remote Gateway via SSH" : "Remote Gateway direct"
        case .unconfigured: "Gateway not configured"
        }
    }

    private var connectionStatusSubtitle: String {
        if let failure = self.localGatewayFailure { return failure }
        switch self.state.connectionMode {
        case .local:
            return self.gatewayManager.installation == .external
                ? "OpenClaw connects to an independently managed Gateway on this Mac."
                : "OpenClaw starts and monitors the Gateway on this Mac."
        case .remote:
            let target = self.state.remoteTransport == .ssh ? self.state.remoteTarget : self.state.remoteUrl
            let trimmed = target.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
                return "Enter a remote endpoint so this Mac app can attach cleanly."
            }
            // Disconnected status lines already name the endpoint; avoid printing it twice.
            let statusLine = self.controlStatusLine
            let endpoint = trimmed.replacingOccurrences(of: #"^[a-z]+://"#, with: "", options: .regularExpression)
            var parts = statusLine.contains(endpoint) ? [statusLine] : [statusLine, trimmed]
            if let authLabel = ControlChannel.shared.authSourceLabel {
                parts.append(authLabel)
            }
            return parts.joined(separator: " · ")
        case .unconfigured:
            return "Choose local or remote before the app can attach to a Gateway."
        }
    }

    private var protectedTokenFailure: String? {
        ControlChannel.protectedTokenFailure(ControlChannel.shared.state, in: self.state.connectionMode)
    }

    private var healthShowsTokenHelp: Bool {
        self.healthStore.degradedSummary == ControlChannel.storedGatewayTokenMessage
    }

    private var tokenHelpLink: some View {
        Link(ControlChannel.tokenHelpTitle, destination: ControlChannel.tokenHelpURL)
            .environment(\.openURL, AppActivation.shared.openURLAction)
    }

    private var additionalReadinessFailure: String? {
        GatewayProcessManager.additionalFailure(
            self.gatewayManager.lastFailureReason, alongside: self.protectedTokenFailure)
    }

    private var localGatewayFailure: String? {
        guard self.state.connectionMode == .local else { return nil }
        let readiness = self.additionalReadinessFailure
        guard let token = self.protectedTokenFailure else { return readiness }
        if let readiness { return "\(readiness)\n\(token)" }
        return token
    }

    private var controlStatusLine: String {
        GatewayConnectionPresentation(state: ControlChannel.shared.state).statusLine
    }

    // MARK: - Gateway

    private var gatewayModeSection: some View {
        Section {
            LabeledContent {
                Picker("Gateway location", selection: Binding(
                    get: { self.state.connectionMode },
                    set: { mode in
                        if mode == .remote, self.state.connectionMode != .remote {
                            self.showConnectionEditor = true
                        } else {
                            self.state.connectionMode = mode
                        }
                    })) {
                        Text("Not configured").tag(AppState.ConnectionMode.unconfigured)
                        Text("Local (this Mac)").tag(AppState.ConnectionMode.local)
                        Text("Remote (another host)").tag(AppState.ConnectionMode.remote)
                    }
                    .labelsHidden()
                        .fixedSize()
            } label: {
                Text("OpenClaw runs")
                Text("Own a Gateway on this Mac, or attach to one on another host.")
            }
        } header: {
            Text("Gateway")
        } footer: {
            if self.state.connectionMode == .unconfigured {
                Text("""
                Local is best for this Mac. Remote is best when the Gateway already runs on a Mac Studio or server.
                """)
            }
        }
    }

    // MARK: - Local

    private var localGatewaySection: some View {
        Section {
            if !self.isNixMode {
                switch self.gatewayManager.installation {
                case .managed:
                    self.gatewayInstallerRow
                case .external:
                    LabeledContent {
                        if let label = self.externalGatewayStatusLabel { Text(label).foregroundStyle(.secondary) }
                    } label: {
                        Text("Independently managed Gateway")
                        Text("This app connects without installing or updating its CLI runtime.")
                    }
                case .unreadable:
                    Text(GatewayProcessManager.Installation.ownershipFailure)
                        .foregroundStyle(.orange)
                }
            }
            self.healthRow
        } header: {
            Text("Local Gateway")
        } footer: {
            if !self.isNixMode, self.gatewayManager.installation == .managed {
                Text(String(
                    format: String(localized: "Gateway auto-starts in local mode via launchd (%@)."),
                    gatewayLaunchdLabel))
            }
        }
    }

    private var externalGatewayStatusLabel: String? {
        let status = self.gatewayManager.status
        if case let .failed(reason) = status,
           GatewayProcessManager.additionalFailure(reason, alongside: self.protectedTokenFailure) == nil { return nil }
        return status.label
    }

    private var gatewayInstallerRow: some View {
        GatewayInstallerView(
            status: self.gatewayStatus,
            failure: self.additionalReadinessFailure,
            existingGatewayDetails: {
                if case let .attachedExisting(details) = self.gatewayManager.status {
                    return details ?? String(localized: "Using existing gateway instance")
                }
                return nil
            }(),
            isInstalling: CLIInstallPrompter.shared.isPrompting,
            installStatus: CLIInstallPrompter.shared.installStatus,
            onInstall: {
                CLIInstallPrompter.shared.checkAndPromptIfNeeded(userInitiated: true)
            },
            onRecheck: self.refreshGatewayStatus)
    }

    private func refreshGatewayStatus() {
        guard self.state.connectionMode == .local, self.gatewayManager.installation == .managed else { return }
        self.gatewayManager.refreshEnvironmentStatus(force: true)
    }

    // MARK: - Remote

    private var localHostingSection: some View {
        Section {
            Toggle("Also run a Gateway on this Mac", isOn: Binding(
                get: { self.state.hostsLocalGatewayWithRemotePrimary },
                set: { enabled in
                    do {
                        try self.state.setHostsLocalGatewayWithRemotePrimary(enabled)
                        self.localHostingError = nil
                    } catch {
                        self.localHostingError = error.localizedDescription
                    }
                }))
            Text(String(
                format: String(
                    localized: "Local port %lld. This Mac’s node capabilities and Talk Mode stay with the primary."),
                GatewayEnvironment.gatewayPort()))
                .font(.caption)
                .foregroundStyle(.secondary)
            if let notice = self.state.localGatewayHostingNotice {
                Text(notice).font(.caption)
            }
            if let error = self.localHostingError ?? (self.state.hostsLocalGatewayWithRemotePrimary
                ? self.gatewayManager.lastFailureReason : nil)
            {
                Text(error).foregroundStyle(.red)
            }
        }
    }

    private var remoteAccessSection: some View {
        Section {
            LabeledContent(
                self.state.remoteTransport == .ssh ? "SSH target" : "Gateway URL",
                value: self.state.remoteTransport == .ssh ? self.state.remoteTarget : self.state.remoteUrl)
            HStack {
                Button("Change connection…") { self.showConnectionEditor = true }
                Spacer()
                self.remoteTestButton(disabled: self.state.remoteTransport == .ssh
                    ? self.state.remoteTarget.isEmpty : self.state.remoteUrl.isEmpty)
            }
            GatewayConfigConflictRecoveryView(state: self.state)
        } header: {
            Text("Remote Access")
        } footer: {
            self.remoteAccessFooter
        }
    }

    private func remoteTestButton(disabled: Bool) -> some View {
        Button {
            Task { await self.testRemote() }
        } label: {
            if self.remoteStatus == .checking {
                ProgressView().controlSize(.small)
            } else {
                Text("Test")
            }
        }
        .frame(minWidth: 48)
        .disabled(self.remoteStatus == .checking || disabled)
    }

    @ViewBuilder
    private var remoteAccessFooter: some View {
        switch self.remoteStatus {
        case .idle:
            Text(self.state.remoteTransport == .ssh
                ? "SSH keeps the Gateway private. Tailscale plus an SSH tunnel gives stable private access."
                : "Use wss:// for public hosts; ws:// is allowed for localhost, LAN, .local, and Tailnet hosts. "
                + "Tailscale Serve provides a valid HTTPS certificate.")
        case .checking:
            Text("Testing the remote Gateway…")
        case let .ok(success):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(.green)
                VStack(alignment: .leading, spacing: 2) {
                    Text(success.title)
                    if let detail = success.detail {
                        Text(detail)
                    }
                }
            }
        case let .failed(message):
            Text(message)
                .foregroundStyle(.red)
        }
    }

    private var nearbyGatewaysSection: some View {
        Section {
            GatewayDiscoveryInlineList(
                discovery: self.gatewayDiscovery,
                currentTarget: self.state.remoteTarget,
                currentUrl: self.state.remoteUrl,
                transport: self.state.remoteTransport)
            { _ in
                // Discovery is only a setup hint. The editor requires independent trusted input.
                self.showConnectionEditor = true
            }
        } header: {
            Text("Nearby Gateways")
        } footer: {
            Text(self.gatewayDiscovery.statusText)
        }
    }

    // MARK: - Dashboard handoff

    private var dashboardSettingsSection: some View {
        Section {
            LabeledContent {
                Button("Open OpenClaw Settings…") { AppNavigationActions.openSettings() }
            } label: {
                Text("App settings")
                Text("""
                Permissions, Quick Chat, voice, and updates live in Settings → This Mac in the main window \
                and need a Gateway release that includes those pages.
                """)
            }
        }
    }
}

private enum RemoteStatus: Equatable {
    case idle
    case checking
    case ok(RemoteGatewayProbeSuccess)
    case failed(String)
}

extension ConnectionSettingsView {
    private var healthRow: some View {
        let showsHelp = self.healthShowsTokenHelp
        return LabeledContent {
            VStack(alignment: .trailing, spacing: 4) {
                HStack(spacing: 8) {
                    Button("Retry now") {
                        Task { await HealthStore.shared.refresh(onDemand: true) }
                    }
                    .disabled(self.healthStore.isRefreshing)
                    Button("Open logs") { self.revealLogs() }
                }
                if showsHelp { self.tokenHelpLink }
            }
        } label: {
            HStack(spacing: 8) {
                Circle()
                    .fill(self.healthStore.state.tint)
                    .frame(width: 8, height: 8)
                if showsHelp, !self.healthStore.isRefreshing,
                   self.protectedTokenFailure != nil || self.healthStore.detailLine == ControlChannel.storedGatewayTokenMessage
                {
                    Text("Gateway connection failed.")
                } else {
                    Text(self.healthStore.summaryLine)
                }
            }
            if let detail = self.healthStore.detailLine, detail != self.protectedTokenFailure {
                Text(detail)
            }
        }
    }

    @MainActor
    func testRemote() async {
        self.remoteStatus = .checking
        let result = await RemoteGatewayProbe.run()
        guard !Task.isCancelled else { return }
        switch result {
        case let .ready(success):
            self.remoteStatus = .ok(success)
        case let .authIssue(issue):
            self.remoteStatus = .failed(issue.statusMessage)
        case let .failed(message):
            self.remoteStatus = .failed(message)
        }
    }

    private func revealLogs() {
        let target = LogLocator.bestLogFile()

        if let target {
            NSWorkspace.shared.selectFile(
                target.path,
                inFileViewerRootedAtPath: target.deletingLastPathComponent().path)
            return
        }

        let alert = NSAlert()
        alert.messageText = "Log file not found"
        alert.informativeText = """
        Looked for openclaw logs in /tmp/openclaw/.
        Run a health check or send a message to generate activity, then try again.
        """
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        AppActivation.shared.presentAlert(alert)
    }
}

#if DEBUG
struct ConnectionSettingsView_Previews: PreviewProvider {
    static var previews: some View {
        ConnectionSettingsView(state: .preview)
            .frame(width: ConnectionWindow.width, height: 700)
            .environment(TailscaleService.shared)
    }
}
#endif
