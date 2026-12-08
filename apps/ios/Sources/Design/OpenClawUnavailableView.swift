import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// The root's recovery for a page that can't reach the Gateway. Pages read it from the environment, so a
/// page opened in a sheet or pushed from another screen gets the same actions as the sidebar's.
struct GatewayPageRecovery {
    /// Opens the Gateway list in Settings.
    var openConnectionSettings: (@MainActor () -> Void)?
    /// Starts the first setup. Only set while this device has never had a Gateway.
    var startFirstGatewaySetup: (@MainActor () -> Void)?
}

extension EnvironmentValues {
    @Entry var gatewayPageRecovery = GatewayPageRecovery()
}

/// The one look for a page that can't show its content: the system's empty state with the page's SF Symbol, a
/// title that names the cause, a line of help and at most one action plus one lighter one. Empty, offline, error and
/// connecting states all use it, so they read the same everywhere in the app.
///
/// `ContentUnavailableView` owns the layout and Dynamic Type; the app sets the type, the colors and one rhythm for the
/// actions: the same gap below the text whether or not there is a line of help, and the lighter action close under
/// the first.
struct OpenClawUnavailableView: View {
    struct Action {
        let title: String
        var accessibilityIdentifier: String?
        /// Working on it: a spinner replaces the title inside the same capsule, so nothing moves.
        var isBusy = false
        let perform: @MainActor () -> Void
    }

    let systemImage: String
    let title: String
    var message: String?
    var primary: Action?
    var secondary: Action?
    /// Waiting on the Gateway: a spinner takes the symbol's place and the title turns quiet without changing size.
    var isWorking = false

    /// `ContentUnavailableView` sets its actions about 30 pt under a line of help but only 10 under a bare title.
    /// These even both out to one gap, a little tighter than the system's, so the text and its actions read as one
    /// group. They stay fixed: the system's own gap already grows with Dynamic Type.
    private static let underTitle: CGFloat = 14
    private static let underHelp: CGFloat = -6
    /// The lighter action's text sits this far inside its tap area, which keeps it clear of the capsule at every
    /// text size.
    private static let linkPadding: CGFloat = 12
    /// How far the lighter action's text sits below the top of its tap area; when it comes first, it moves up by that
    /// much so the gap under the text matches the capsule's.
    private static let linkInset: CGFloat = 16
    /// Red Hat Display's line height sets the title lower under the symbol than the system font would.
    @ScaledMetric(relativeTo: .title2) private var titleLift: CGFloat = 4

    var body: some View {
        ContentUnavailableView {
            Label {
                Text(verbatim: self.title)
                    .font(OpenClawType.title3SemiBold)
                    .foregroundStyle(self.isWorking ? OpenClawBrand.textSecondary : OpenClawBrand.textStrong)
                    .padding(.top, -self.titleLift)
                    .accessibilityAddTraits(.isHeader)
            } icon: {
                if self.isWorking {
                    ProgressView()
                        .controlSize(.large)
                        .tint(OpenClawBrand.textSecondary)
                } else {
                    Image(systemName: self.systemImage)
                        .symbolVariant(.fill)
                        .foregroundStyle(OpenClawBrand.textTertiary)
                }
            }
        } description: {
            if let message {
                Text(verbatim: message)
                    .font(OpenClawType.callout)
                    .foregroundStyle(OpenClawBrand.textSecondary)
            }
        } actions: {
            if self.primary != nil || self.secondary != nil {
                VStack(spacing: 0) {
                    if let primary {
                        self.primaryButton(primary)
                    }
                    if let secondary {
                        self.secondaryButton(secondary)
                    }
                }
                .padding(.top, self.actionsOffset)
            }
        }
    }

    private var actionsOffset: CGFloat {
        let offset = self.message == nil ? Self.underTitle : Self.underHelp
        return self.primary == nil ? offset - Self.linkInset : offset
    }

    private func primaryButton(_ primary: Action) -> some View {
        Button {
            // A retry in flight ignores taps, VoiceOver's included, but keeps its look: a grayed capsule would
            // read as unavailable.
            guard !primary.isBusy else { return }
            primary.perform()
        } label: {
            Text(verbatim: primary.title)
                .font(OpenClawType.subheadSemiBold)
                .padding(.horizontal, 4)
                .opacity(primary.isBusy ? 0 : 1)
                .overlay {
                    if primary.isBusy {
                        ProgressView()
                            .controlSize(.small)
                            .tint(OpenClawBrand.text)
                    }
                }
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .tint(OpenClawBrand.text)
        .accessibilityIdentifier(primary.accessibilityIdentifier ?? "")
    }

    private func secondaryButton(_ secondary: Action) -> some View {
        Button(action: secondary.perform) {
            Text(verbatim: secondary.title)
                .font(OpenClawType.subheadMedium)
                .padding(.vertical, Self.linkPadding)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .tint(OpenClawBrand.text)
        .accessibilityIdentifier(secondary.accessibilityIdentifier ?? "")
    }
}

/// A page whose content comes from OpenClaw on the user's computer, shown while this iPhone isn't
/// connected. It says what the connection is doing, never that OpenClaw is down, and uses the chat's
/// words for the same states: not set up yet, connecting, a rejected connection, or not connected with
/// Try Again and Connection Settings.
struct GatewayUnavailableView: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @Environment(\.gatewayPageRecovery) private var recovery
    @State private var isRetrying = false
    let systemImage: String
    /// What the page is for, said before the first connection.
    var purpose: String?
    /// What still holds while disconnected, said before what to check.
    var offlineNote: String?
    /// Reloads the page once the connection is retried.
    var reload: (@MainActor () -> Void)?

    var body: some View {
        let state = GatewayStatusBuilder.buildChat(appModel: self.appModel)
        let host = ChatConnectionStatus.hostName(appModel: self.appModel, state: state)
        let settings = self.recovery.openConnectionSettings.map {
            OpenClawUnavailableView.Action(
                title: String(localized: "Connection Settings"),
                accessibilityIdentifier: "GatewayUnavailable.ConnectionSettings",
                perform: $0)
        }
        if let start = self.recovery.startFirstGatewaySetup {
            OpenClawUnavailableView(
                systemImage: self.systemImage,
                title: String(localized: "Not connected yet"),
                message: Self.sentences(
                    self.purpose,
                    String(localized: "Connect this iPhone to OpenClaw on your computer.")),
                primary: .init(
                    title: String(localized: "Connect"),
                    accessibilityIdentifier: "GatewayUnavailable.Connect",
                    perform: start))
        } else {
            let status = self.status(state)
            if status == .reconnecting {
                OpenClawUnavailableView(
                    systemImage: self.systemImage,
                    title: String(format: String(localized: "Connecting to %@…"), host),
                    secondary: settings,
                    isWorking: true)
            } else if let status, status != .notConnected, status != .unreachable {
                // A rejected connection (sign in, approve this iPhone, verify the certificate) says what the
                // chat's strip says; Connection Settings is where each of those is fixed.
                OpenClawUnavailableView(
                    systemImage: self.systemImage,
                    title: status.strip(host: host, waitBeforeShowing: .zero, recovery: nil, retry: {}).text,
                    primary: settings)
            } else {
                // The chat's own words for a connection that stopped: the link is down, not OpenClaw.
                OpenClawUnavailableView(
                    systemImage: self.systemImage,
                    title: String(format: String(localized: "Not connected to %@"), host),
                    message: Self.sentences(
                        self.offlineNote,
                        String(localized: "Check that this iPhone can reach your computer over the network or VPN.")),
                    primary: .init(
                        title: String(localized: "Try Again"),
                        accessibilityIdentifier: "GatewayUnavailable.TryAgain",
                        isBusy: self.isRetrying,
                        perform: self.retry),
                    secondary: settings)
            }
        }
    }

    private static func sentences(_ parts: String?...) -> String {
        parts.compactMap(\.self).joined(separator: " ")
    }

    private func status(_ state: GatewayDisplayState) -> ChatConnectionStatus? {
        ChatConnectionStatus.resolve(ChatConnectionStatus.Input(
            state: state,
            problem: self.appModel.lastGatewayProblem,
            approvalFailedUnreachable: false,
            isFirstSetup: false))
    }

    private func retry() {
        guard !self.isRetrying else { return }
        self.isRetrying = true
        Task {
            _ = await self.gatewayController.retryGatewayConnection()
            self.isRetrying = false
            self.reload?()
        }
    }
}
