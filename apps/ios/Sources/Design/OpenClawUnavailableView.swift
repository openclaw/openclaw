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

/// The one look for a page that can't show its content: a drawn artwork, a title that names the cause, a line of
/// help and at most one prominent action plus one lighter one. Empty, offline, error and connecting states all
/// use it, so they read the same everywhere in the app.
struct OpenClawUnavailableView: View {
    struct Action {
        let title: String
        var accessibilityIdentifier: String?
        /// Working on it: a spinner replaces the title inside the same capsule, so nothing moves.
        var isBusy = false
        let perform: @MainActor () -> Void
    }

    /// The link between this iPhone and the computer, drawn for Gateway states instead of the page's symbol.
    enum Link {
        case notSetUp
        case down
        case retrying
    }

    let systemImage: String
    let title: String
    var message: String?
    var primary: Action?
    var secondary: Action?
    /// Waiting on the Gateway: a spinner takes the symbol's place and the title turns quiet without changing size.
    var isWorking = false
    /// Gateway states draw this iPhone and the computer instead of the page's symbol.
    var link: Link?

    var body: some View {
        ViewThatFits(in: .vertical) {
            self.content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // Sit on the optical center, a little above the middle.
                .padding(.bottom, 56)
            ScrollView {
                self.content
                    .padding(.vertical, 32)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            UnavailableArtwork(systemImage: self.systemImage, isWorking: self.isWorking, link: self.link)
                .padding(.bottom, 28)
            Text(verbatim: self.title)
                .font(OpenClawType.title2SemiBold)
                .foregroundStyle(self.isWorking ? OpenClawBrand.textSecondary : OpenClawBrand.textStrong)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            if let message {
                Text(verbatim: message)
                    .font(OpenClawType.callout)
                    .foregroundStyle(OpenClawBrand.textSecondary)
                    .multilineTextAlignment(.center)
                    .lineSpacing(2)
                    .padding(.top, 10)
            }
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
                        .padding(.top, 6)
                        .accessibilityIdentifier(secondary.accessibilityIdentifier ?? "")
                    }
                }
                .padding(.top, 30)
            }
        }
        .frame(maxWidth: 340)
        .padding(.horizontal, 28)
        .fixedSize(horizontal: false, vertical: true)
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
                .padding(.horizontal, 8)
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

/// The artwork above the title: the page's symbol drawn like an app icon, or, for a Gateway state, this iPhone
/// and the computer with the link between them.
private struct UnavailableArtwork: View {
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .title) private var tile: CGFloat = 104
    @ScaledMetric(relativeTo: .title) private var sceneTile: CGFloat = 84
    @ScaledMetric(relativeTo: .caption) private var chip: CGFloat = 30
    let systemImage: String
    let isWorking: Bool
    let link: OpenClawUnavailableView.Link?

    var body: some View {
        Group {
            if let link {
                self.scene(link)
            } else {
                self.iconTile(symbol: self.systemImage, size: min(self.tile, 132), showsSpinner: self.isWorking)
            }
        }
        .accessibilityHidden(true)
    }

    /// A tile drawn like an app icon: a top-lit surface, a hairline edge and a gentle lift off the page.
    private func iconTile(
        symbol: String,
        size: CGFloat,
        showsSpinner: Bool,
        glyphScale: CGFloat = 0.48,
        glyphOpacity: Double = 1) -> some View
    {
        let shape = RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
        return ZStack {
            shape.fill(LinearGradient(
                colors: [OpenClawBrand.surfaceRaised, OpenClawBrand.surfaceMuted],
                startPoint: .top,
                endPoint: .bottom))
            shape.strokeBorder(OpenClawBrand.border, lineWidth: 1)
            if self.colorScheme == .dark {
                // Dark mode has no shadow to lift the tile, so a faint top edge catches the light instead.
                shape.strokeBorder(
                    LinearGradient(
                        colors: [OpenClawBrand.textStrong.opacity(0.10), .clear],
                        startPoint: .top,
                        endPoint: .center),
                    lineWidth: 1)
            }
            if showsSpinner {
                ProgressView()
                    .controlSize(.large)
                    .tint(OpenClawBrand.textSecondary)
            } else {
                Image(systemName: symbol)
                    .resizable()
                    .scaledToFit()
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(OpenClawBrand.textStrong)
                    .opacity(glyphOpacity)
                    .frame(width: size * glyphScale, height: size * glyphScale)
            }
        }
        .frame(width: size, height: size)
        .shadow(color: self.lift.opacity(0.10), radius: size * 0.16, y: size * 0.08)
        .shadow(color: self.lift.opacity(0.06), radius: 1.5, y: 1)
    }

    /// The shadow ink: dark text in light mode, none in dark mode, where the lighter surface already lifts it.
    private var lift: Color {
        self.colorScheme == .dark ? Color.clear : OpenClawBrand.textStrong
    }

    /// This iPhone and the computer, with the link between them down, being retried, or not made yet. A link
    /// that is down dims the computer, the side that can't be reached.
    private func scene(_ link: OpenClawUnavailableView.Link) -> some View {
        let size = min(self.sceneTile, 108)
        return HStack(spacing: 0) {
            self.iconTile(symbol: "iphone", size: size, showsSpinner: false, glyphScale: 0.52)
            HStack(spacing: 6) {
                self.dots
                self.statusChip(link)
                self.dots
            }
            .padding(.horizontal, 10)
            .frame(minWidth: max(size, 84))
            self.iconTile(
                symbol: "desktopcomputer",
                size: size,
                showsSpinner: false,
                glyphScale: 0.46,
                glyphOpacity: link == .down ? 0.55 : 1)
        }
    }

    private var dots: some View {
        HStack(spacing: 5) {
            ForEach(0..<3, id: \.self) { _ in
                Circle()
                    .fill(OpenClawBrand.textTertiary)
                    .frame(width: 3, height: 3)
            }
        }
    }

    private func statusChip(_ link: OpenClawUnavailableView.Link) -> some View {
        let size = min(self.chip, 38)
        return ZStack {
            Circle()
                .fill(OpenClawBrand.surfaceRaised)
            Circle()
                .strokeBorder(OpenClawBrand.border, lineWidth: 1)
            switch link {
            case .down:
                Image(systemName: "xmark")
                    .font(OpenClawType.captionBold)
                    .foregroundStyle(OpenClawBrand.textSecondary)
            case .retrying:
                ProgressView()
                    .controlSize(.small)
                    .tint(OpenClawBrand.textSecondary)
            case .notSetUp:
                Image(systemName: "plus")
                    .font(OpenClawType.captionBold)
                    .foregroundStyle(OpenClawBrand.textSecondary)
            }
        }
        .frame(width: size, height: size)
        .shadow(color: self.lift.opacity(0.10), radius: 4, y: 2)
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
                    perform: start),
                link: .notSetUp)
        } else {
            let status = self.status(state)
            if status == .reconnecting {
                OpenClawUnavailableView(
                    systemImage: self.systemImage,
                    title: String(format: String(localized: "Connecting to %@…"), host),
                    secondary: settings,
                    isWorking: true,
                    link: .retrying)
            } else if let status, status != .notConnected, status != .unreachable {
                // A rejected connection (sign in, approve this iPhone, verify the certificate) says what the
                // chat's strip says; Connection Settings is where each of those is fixed.
                OpenClawUnavailableView(
                    systemImage: self.systemImage,
                    title: status.strip(host: host, waitBeforeShowing: .zero, recovery: nil, retry: {}).text,
                    primary: settings,
                    link: .down)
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
                    secondary: settings,
                    link: .down)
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
