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

/// The one look for a page that can't show its content: the system's empty state with the page's symbol on a
/// quiet disc, a title that names the cause, and at most one prominent action plus one lighter one. Empty,
/// offline, error and connecting states all use it, so they read the same everywhere in the app.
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
    /// Waiting on the Gateway: a spinner takes the symbol's place in the same disc and the title stays quiet.
    var isWorking = false

    var body: some View {
        ContentUnavailableView {
            VStack(spacing: 14) {
                UnavailableSymbolDisc(systemImage: self.systemImage, isWorking: self.isWorking)
                Text(verbatim: self.title)
                    .font(self.isWorking ? OpenClawType.headline : OpenClawType.title3SemiBold)
                    .foregroundStyle(self.isWorking ? OpenClawBrand.textSecondary : OpenClawBrand.textStrong)
                    .multilineTextAlignment(.center)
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
                        Button(action: secondary.perform) {
                            Text(verbatim: secondary.title)
                                .font(OpenClawType.subheadSemiBold)
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .tint(OpenClawBrand.text)
                        .accessibilityIdentifier(secondary.accessibilityIdentifier ?? "")
                    }
                }
                // The system puts a message's last line well above the actions; a bare title gets the same air.
                .padding(.top, self.message == nil ? 24 : 2)
            }
        }
    }

    private func primaryButton(_ primary: Action) -> some View {
        Button {
            // A retry in flight ignores taps, VoiceOver's included, but keeps its ink fill: a grayed button
            // would read as unavailable.
            guard !primary.isBusy else { return }
            primary.perform()
        } label: {
            Text(verbatim: primary.title)
                .font(OpenClawType.headline)
                .opacity(primary.isBusy ? 0 : 1)
                .overlay {
                    if primary.isBusy {
                        ProgressView()
                            .tint(OpenClawBrand.prominentForeground)
                    }
                }
        }
        .openClawProminentButton()
        .buttonBorderShape(.capsule)
        .controlSize(.large)
        .accessibilityIdentifier(primary.accessibilityIdentifier ?? "")
    }
}

/// The page's symbol set into the page on a muted disc, or the connecting spinner in the same place.
private struct UnavailableSymbolDisc: View {
    @ScaledMetric(relativeTo: .title) private var disc: CGFloat = 76
    let systemImage: String
    let isWorking: Bool

    var body: some View {
        ZStack {
            Circle()
                .fill(OpenClawBrand.surfaceMuted)
            if self.isWorking {
                ProgressView()
                    .tint(OpenClawBrand.textSecondary)
            } else {
                Image(systemName: self.systemImage)
                    .font(OpenClawType.title1)
                    .foregroundStyle(OpenClawBrand.textSecondary)
            }
        }
        // Accessibility text sizes grow the disc with the title, up to a size that still leaves room for it.
        .frame(width: min(self.disc, 96), height: min(self.disc, 96))
        .accessibilityHidden(true)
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
