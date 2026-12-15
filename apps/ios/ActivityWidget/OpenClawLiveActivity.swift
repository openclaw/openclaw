import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

/// The agent's avatar, one status mark and one line, in the Dynamic Island, on the Lock Screen and
/// in StandBy.
struct OpenClawLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: OpenClawActivityAttributes.self) { context in
            let model = Model(context: context)
            OpenClawActivityLockScreenView(
                presentation: model.presentation,
                avatar: model.avatar,
                badge: model.badge,
                samples: model.samples,
                controls: model.controls)
                .activityBackgroundTint(OpenClawActivityPalette.lockBackground)
                .activitySystemActionForegroundColor(OpenClawActivityPalette.ink)
                .widgetURL(model.link)
        } dynamicIsland: { context in
            let model = Model(context: context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    OpenClawActivityAvatar(
                        image: model.avatar,
                        badge: model.badge,
                        size: OpenClawActivityMetrics.expandedAvatar,
                        dims: model.presentation.dimsAvatar)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    OpenClawActivityExpandedBodyView(
                        presentation: model.presentation,
                        samples: model.samples,
                        controls: model.controls)
                }
            } compactLeading: {
                OpenClawActivityAvatar(
                    image: model.avatar,
                    badge: model.badge,
                    size: OpenClawActivityMetrics.compactAvatar,
                    dims: model.presentation.dimsAvatar)
            } compactTrailing: {
                OpenClawActivityMarkView(mark: model.presentation.compactMark, samples: model.samples)
            } minimal: {
                OpenClawActivityAvatar(
                    image: model.avatar,
                    badge: model.badge,
                    size: OpenClawActivityMetrics.compactAvatar,
                    dims: model.presentation.dimsAvatar,
                    tone: model.presentation.minimalTone)
            }
            // The board's insets: 20 pt at the sides, 12 above the avatar, 18 below the last row.
            // The system's larger defaults would push two rows of buttons past the 160 pt limit.
            .contentMargins(.horizontal, 20, for: .expanded)
            .contentMargins(.top, 12, for: .expanded)
            .contentMargins(.bottom, 18, for: .expanded)
            .widgetURL(model.link)
            .keylineTint(model.presentation.minimalTone.map(OpenClawActivityPalette.tone))
        }
    }
}

/// Everything one render needs, read once from the context.
private struct Model {
    let presentation: OpenClawActivityPresentation
    let avatar: UIImage?
    let badge: String
    let samples: [Double]
    let sessionKey: String
    let link: URL?
    let state: OpenClawActivityAttributes.ContentState

    init(context: ActivityViewContext<OpenClawActivityAttributes>) {
        self.sessionKey = context.attributes.sessionKey
        self.state = context.state
        self.presentation = OpenClawActivityPresentation(state: context.state, isStale: context.isStale)
        self.avatar = OpenClawActivityAvatarStore.image(named: context.state.avatarFile)
        self.badge = context.state.badge ?? Self.initials(context.attributes.agentName)
        self.samples = (context.state.voiceSamples ?? []).map { Double($0) / 255 }
        self.link = OpenClawActivityLink.url(sessionKey: context.attributes.sessionKey)
    }

    private static func initials(_ name: String) -> String {
        let words = name.split { $0.isWhitespace || $0 == "-" || $0 == "_" }
        let value = words.prefix(2).compactMap(\.first).map(String.init).joined()
        return value.isEmpty ? "OC" : value.uppercased()
    }

    var controls: OpenClawActivityControls<AnyView, AnyView, AnyView, AnyView> {
        let state = self.state
        let link = self.link
        return OpenClawActivityControls(
            action: { action in
                switch action {
                case .deny, .allowOnce:
                    let decision: OpenClawActivityDecision = action == .deny ? .deny : .allowOnce
                    return AnyView(Button(intent: OpenClawActivityApprovalIntent(
                        approvalID: state.approvalID ?? "",
                        decision: decision))
                    {
                        OpenClawActivityButtonLabel(title: action.title, primary: action.isPrimary)
                    }
                    .buttonStyle(.plain))
                case let .option(number, _):
                    return AnyView(Button(intent: OpenClawActivityAnswerIntent(
                        questionID: state.questionID ?? "",
                        optionNumber: number))
                    {
                        OpenClawActivityButtonLabel(title: action.title, primary: action.isPrimary)
                    }
                    .buttonStyle(.plain))
                case .review, .answer:
                    // Review and Answer open the session, where the request waits.
                    let label = OpenClawActivityButtonLabel(title: action.title, primary: true)
                    guard let link else { return AnyView(label) }
                    return AnyView(Link(destination: link) { label })
                }
            },
            mute: { isMuted, size in
                AnyView(Button(intent: OpenClawActivityMuteIntent()) {
                    OpenClawActivityRoundButtonLabel(kind: .mute(on: isMuted), size: size)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isMuted ? Text("Unmute") : Text("Mute")))
            },
            endCall: { size in
                AnyView(Button(intent: OpenClawActivityEndCallIntent()) {
                    OpenClawActivityRoundButtonLabel(kind: .endCall, size: size)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("End call")))
            },
            stop: {
                AnyView(Button(intent: OpenClawActivityStopWorkIntent(sessionKey: self.sessionKey)) {
                    OpenClawActivityStopLabel()
                }
                .buttonStyle(.plain))
            })
    }
}
