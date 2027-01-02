import ActivityKit
import SwiftUI
import UIKit

/// Settings › Live Activities. The page shows the feature before asking for it: the island runs
/// through a turn on its own, the Lock Screen card follows, and the switch sits right below.
struct LiveActivitySettingsScreen: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @AppStorage(LiveActivityPreference.key) private var enabled = false
    @State private var systemAllows = ActivityAuthorizationInfo().areActivitiesEnabled

    var body: some View {
        List {
            Section {
                VStack(spacing: 20) {
                    LiveActivityFeaturePreview(
                        avatar: self.appModel.chatPresentation.presentationAgentAvatar ??
                            LiveActivityManager.shared.avatar,
                        badge: self.appModel.chatPresentation.presentationAgentBadge)
                    VStack(spacing: 6) {
                        Text("Follow the agent outside the app")
                            .font(OpenClawType.title3SemiBold)
                            .foregroundStyle(OpenClawBrand.textStrong)
                        // swiftlint:disable line_length
                        Text(
                            "The Dynamic Island and Lock Screen show what the agent is doing, when it needs you, and its reply when it's done.")
                            // swiftlint:enable line_length
                                .font(OpenClawType.subhead)
                                .foregroundStyle(SettingsInk.secondary)
                    }
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 12)
                }
                .frame(maxWidth: .infinity)
                .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 8, trailing: 0))
                .listRowBackground(Color.clear)
            }

            Section {
                Toggle(isOn: self.$enabled) {
                    Text("Live Activities").font(SettingsType.label)
                }
                .tint(OpenClawBrand.switchOn)
                .accessibilityIdentifier("LiveActivities.Toggle")
            } footer: {
                self.footer
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .navigationTitle("Live Activities")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: self.enabled) { _, _ in
            // Off ends any activity right away; on shows the current work, if there is any.
            LiveActivityManager.shared.preferenceChanged()
        }
        .onChange(of: self.scenePhase) { _, phase in
            guard phase == .active else { return }
            self.systemAllows = ActivityAuthorizationInfo().areActivitiesEnabled
        }
        .accessibilityIdentifier("LiveActivities.Screen")
    }

    @ViewBuilder private var footer: some View {
        if self.enabled, !self.systemAllows {
            VStack(alignment: .leading, spacing: 6) {
                SettingsFootnote("Live Activities are off for OpenClaw in iOS Settings.")
                Button {
                    if let url = URL(string: UIApplication.openSettingsURLString) { self.openURL(url) }
                } label: {
                    Text("Open iOS Settings").font(SettingsType.footnote)
                }
                .buttonStyle(.borderless)
            }
        } else {
            // swiftlint:disable line_length
            SettingsFootnote(
                "On the Lock Screen, Deny and Allow once work after you unlock iPhone. Always allow is only in the app.")
            // swiftlint:enable line_length
        }
    }
}

/// The island running through a turn on its own: thinking, a tool step, an approval, then the
/// reply. The Lock Screen card below follows the same state. With Reduce Motion it holds one frame.
struct LiveActivityFeaturePreview: View {
    var avatar: UIImage?
    var badge: String
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var beat = Beat.tool
    @State private var expanded = false
    @State private var wave = 0

    /// The design canvas: an iPhone's width, scaled to the row.
    private static let canvas = CGSize(width: 393, height: 348)

    enum Beat: CaseIterable {
        case thinking
        case search
        case tool
        case approval
        case finished

        var state: OpenClawActivityAttributes.ContentState {
            let caption = String(localized: "Fix login redirect")
            switch self {
            case .thinking:
                return .init(phase: .thinking, caption: caption, line: String(localized: "Thinking"), stepID: 0)
            case .search:
                return .init(
                    phase: .working,
                    caption: caption,
                    line: String(localized: "Searching the code"),
                    lockLine: String(localized: "Searching"),
                    stepID: 1)
            case .tool:
                return .init(
                    phase: .working,
                    caption: caption,
                    line: String(localized: "Running pnpm test"),
                    lockLine: String(localized: "Running commands"),
                    previousLine: String(localized: "Searching the code"),
                    previousLockLine: String(localized: "Searching"),
                    stepID: 2)
            case .approval:
                return .init(
                    phase: .approval,
                    caption: caption,
                    lockLine: String(localized: "Clean and rebuild"),
                    command: "rm -rf dist && pnpm build",
                    approvalID: "preview",
                    allowedDecisions: OpenClawActivityDecision.allCases.map(\.rawValue),
                    stepID: 3)
            case .finished:
                return .init(
                    phase: .finished,
                    caption: caption,
                    reply: String(localized: "Fixed. The redirect now keeps the return URL, and all 42 tests pass."),
                    stepID: 4)
            }
        }
    }

    var body: some View {
        let presentation = OpenClawActivityPresentation(state: self.beat.state)
        GeometryReader { proxy in
            let scale = min(1, proxy.size.width / Self.canvas.width)
            self.screen(presentation)
                .frame(width: Self.canvas.width, height: Self.canvas.height)
                .scaleEffect(scale, anchor: .top)
                .frame(width: proxy.size.width, height: Self.canvas.height * scale, alignment: .top)
        }
        .aspectRatio(Self.canvas.width / Self.canvas.height, contentMode: .fit)
        .frame(maxWidth: Self.canvas.width)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            // swiftlint:disable line_length
            Text(
                "Preview: the Dynamic Island and Lock Screen show the agent thinking, running a command, asking for approval, and finishing."))
        // swiftlint:enable line_length
        .task(id: self.reduceMotion ? nil : self.scenePhase) { await self.run() }
    }

    private func screen(_ presentation: OpenClawActivityPresentation) -> some View {
        ZStack(alignment: .top) {
            self.wallpaper
            self.statusBar
            self.clock
                .opacity(self.expanded ? 0 : 1)
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                self.lockCard(presentation)
                    .padding(.horizontal, 11)
                    .padding(.bottom, 12)
            }
            self.island(presentation)
                .padding(.top, 11)
        }
        .clipShape(RoundedRectangle(cornerRadius: 34, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 34, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
        }
    }

    /// A dark Lock Screen, so the black island and the Lock Screen card read in light and dark mode.
    private var wallpaper: some View {
        LinearGradient(
            colors: [
                Color(red: 0.30, green: 0.26, blue: 0.23),
                Color(red: 0.16, green: 0.14, blue: 0.13),
                Color(red: 0.08, green: 0.07, blue: 0.07),
            ],
            startPoint: .top,
            endPoint: .bottom)
    }

    private var statusBar: some View {
        HStack(spacing: 6) {
            Spacer()
            Image(systemName: "wifi")
            Image(systemName: "battery.100percent")
        }
        .font(OpenClawActivityType.symbol(size: 14, weight: .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 36)
        .frame(height: 58)
        .opacity(self.expanded ? 0 : 1)
    }

    private var clock: some View {
        VStack(spacing: 0) {
            Text(Date.now, format: .dateTime.weekday(.wide).month(.wide).day())
                .font(OpenClawType.headline)
                .foregroundStyle(.white.opacity(0.85))
            Text(verbatim: "9:41")
                .font(OpenClawActivityType.clock(size: 76))
                .foregroundStyle(.white.opacity(0.92))
        }
        .padding(.top, 64)
    }

    private var controls: OpenClawActivityControls<AnyView, AnyView, AnyView, AnyView> {
        OpenClawActivityControls(
            action: { AnyView(OpenClawActivityButtonLabel(title: $0.title, primary: $0.isPrimary)) },
            mute: { AnyView(OpenClawActivityRoundButtonLabel(kind: .mute(on: $0), size: $1)) },
            endCall: { AnyView(OpenClawActivityRoundButtonLabel(kind: .endCall, size: $0)) },
            stop: { AnyView(OpenClawActivityStopLabel()) })
    }

    private func island(_ presentation: OpenClawActivityPresentation) -> some View {
        ZStack(alignment: .topLeading) {
            if self.expanded {
                VStack(alignment: .leading, spacing: 8) {
                    OpenClawActivityAvatar(image: self.avatar, badge: self.badge, size: 28)
                    OpenClawActivityExpandedBodyView(
                        presentation: presentation,
                        samples: [],
                        controls: self.controls,
                        spins: !self.reduceMotion)
                }
                .padding(.top, 12)
                .padding(.horizontal, 20)
                .padding(.bottom, 18)
                .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
            } else {
                HStack {
                    OpenClawActivityAvatar(image: self.avatar, badge: self.badge, size: 24)
                    Spacer(minLength: 0)
                    OpenClawActivityMarkView(
                        mark: presentation.compactMark,
                        wave: self.wave,
                        animates: !self.reduceMotion)
                }
                .padding(.horizontal, 6.33)
                .frame(height: 36.67)
                .transition(.opacity)
            }
        }
        .frame(width: self.expanded ? 371 : 200.67, alignment: .topLeading)
        .background(.black, in: RoundedRectangle(cornerRadius: self.expanded ? 44 : 18.34, style: .continuous))
        .environment(\.colorScheme, .dark)
    }

    private func lockCard(_ presentation: OpenClawActivityPresentation) -> some View {
        OpenClawActivityLockScreenView(
            presentation: presentation,
            avatar: self.avatar,
            badge: self.badge,
            samples: [],
            controls: self.controls,
            spins: !self.reduceMotion)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .fill(.ultraThinMaterial)
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .fill(Color(red: 24 / 255, green: 24 / 255, blue: 27 / 255).opacity(0.62))
            }
            .overlay {
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.16), lineWidth: 0.5)
            }
            .environment(\.colorScheme, .dark)
            .animation(.smooth(duration: 0.45), value: presentation)
    }

    /// One turn, on a loop. The island opens on its own for the approval and the reply.
    private func run() async {
        guard !self.reduceMotion else {
            self.beat = .tool
            self.expanded = false
            return
        }
        guard self.scenePhase == .active else { return }
        let script: [(Beat, Bool, Int)] = [
            (.thinking, false, 1800), (.search, false, 1500), (.tool, false, 1800),
            (.approval, true, 3000), (.tool, false, 1500), (.finished, true, 2700), (.finished, false, 1800),
        ]
        while !Task.isCancelled {
            for (beat, expanded, duration) in script {
                withAnimation(.spring(response: 0.5, dampingFraction: 0.82)) {
                    self.beat = beat
                    self.expanded = expanded
                }
                let works = beat == .thinking || beat == .search || beat == .tool
                let interval = works ? 1500 : duration
                for elapsed in stride(from: 0, to: duration, by: interval) {
                    if works { self.wave &+= 1 }
                    do { try await Task.sleep(for: .milliseconds(min(interval, duration - elapsed))) } catch { return }
                }
            }
        }
    }
}
