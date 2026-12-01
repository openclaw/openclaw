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

/// The one look for a page that can't show its content: the system's empty state with a symbol, a title
/// that names the cause, and at most one prominent action plus one lighter one. Empty, offline, error and
/// connecting states all use it, so they read the same everywhere in the app.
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
    /// Waiting on the Gateway: a spinner takes the symbol's place and the title stays quiet.
    var isWorking = false

    var body: some View {
        ContentUnavailableView {
            Label {
                Text(verbatim: self.title)
                    .font(self.isWorking ? OpenClawType.headline : OpenClawType.title3SemiBold)
                    .foregroundStyle(self.isWorking ? .secondary : .primary)
            } icon: {
                if self.isWorking {
                    ProgressView()
                        .controlSize(.large)
                } else {
                    Image(systemName: self.systemImage)
                }
            }
        } description: {
            if let message {
                Text(verbatim: message)
                    .font(OpenClawType.callout)
            }
        } actions: {
            if let primary {
                Button(action: primary.perform) {
                    Text(verbatim: primary.title)
                        .font(OpenClawType.headline)
                        // The prominent fill is the label color, so the title takes the page's own color.
                        .foregroundStyle(Color(uiColor: .systemBackground))
                        .padding(.horizontal, 6)
                        .opacity(primary.isBusy ? 0 : 1)
                        .overlay {
                            if primary.isBusy {
                                ProgressView()
                                    .tint(Color(uiColor: .systemBackground))
                            }
                        }
                }
                .disabled(primary.isBusy)
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .controlSize(.large)
                .tint(.primary)
                .accessibilityIdentifier(primary.accessibilityIdentifier ?? "")
            }
            if let secondary {
                Button(action: secondary.perform) {
                    Text(verbatim: secondary.title)
                        .font(OpenClawType.subheadSemiBold)
                }
                .buttonStyle(.borderless)
                .tint(.primary)
                .accessibilityIdentifier(secondary.accessibilityIdentifier ?? "")
            }
        }
    }
}

/// A page whose content lives on the Gateway, shown while the Gateway isn't connected. It follows the
/// same connection states as the chat's strip: no Gateway yet, connecting, a rejected connection, or
/// offline with Try Again and Connection Settings.
struct GatewayUnavailableView: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @Environment(\.gatewayPageRecovery) private var recovery
    @State private var isRetrying = false
    let systemImage: String
    /// What the page is for, said when no Gateway was ever added.
    let firstSetupMessage: String
    /// What happens when the Gateway is back, given its name.
    let offlineMessage: (String) -> String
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
                title: String(localized: "No Gateway connected"),
                message: self.firstSetupMessage,
                primary: .init(
                    title: String(localized: "Connect Gateway"),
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
            } else if let status, status != .notConnected {
                // A rejected connection (sign in, approve this iPhone, verify the certificate) says what the
                // chat's strip says; Connection Settings is where each of those is fixed.
                OpenClawUnavailableView(
                    systemImage: self.systemImage,
                    title: status.strip(host: host, waitBeforeShowing: .zero, recovery: nil, retry: {}).text,
                    message: self.offlineMessage(host),
                    primary: settings)
            } else {
                OpenClawUnavailableView(
                    systemImage: self.systemImage,
                    title: String(format: String(localized: "%@ is offline"), host),
                    message: self.offlineMessage(host),
                    primary: .init(
                        title: String(localized: "Try Again"),
                        accessibilityIdentifier: "GatewayUnavailable.TryAgain",
                        isBusy: self.isRetrying,
                        perform: self.retry),
                    secondary: settings)
            }
        }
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
