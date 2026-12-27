import SwiftUI
#if os(iOS)
import UIKit
#endif

/// Each activity pill opens its own sheet.
enum ChatActivitySheet: Identifiable, Hashable {
    case goal
    case progress
    case subagents
    case swarm(String)
    case pullRequest(String, showsList: Bool = false)
    case suggestion(String)

    var id: Self {
        self
    }
}

#if os(iOS)
/// The row of activity pills directly above the phone composer (ui/src/pages/chat/components/chat-activity-pills.tsx).
/// It exists only while there is activity; it never wraps, and scrolls sideways when the pills outgrow it.
struct ChatActivityPillRow<ProgressMenu: View>: View {
    let viewModel: OpenClawChatViewModel
    @Binding var failedGoal: ChatGoalPillTarget?
    let pills: [ChatActivityPill]
    let status: OpenClawChatStatus?
    let sheetIsOpen: Bool
    let pullRequests: [ChatActivityPullRequest]
    let visibilityScope: String
    let progressMenu: () -> ProgressMenu
    @Environment(\.openURL) private var openURL
    let onOpen: (ChatActivityPill.Kind) -> Void
    @Environment(\.openClawChatComposerPanels) private var panels
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openClawChatColumn) private var column
    @State private var position = ScrollPosition()
    @State private var fadesLeading = false
    @State private var fadesTrailing = false

    var body: some View {
        let isRestoredDraft = self.status?.id == OpenClawChatStatus.restoredDraftID
        let hasActivities = self.viewModel.replyTarget != nil || !self.pills.isEmpty
        VStack(alignment: .leading, spacing: ChatActivityPillMetrics.spacing) {
            if !isRestoredDraft || hasActivities {
                self.scrollingPills(status: isRestoredDraft ? nil : self.status)
            }
            if isRestoredDraft, let status = self.status {
                ChatStatusStripFace(status: status, hasActivityRow: hasActivities)
                    .frame(width: self.column.columnWidth)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .clipped()
            }
        }
        .fixedSize(horizontal: false, vertical: isRestoredDraft && hasActivities)
        // The open effort bar floats over this band; the pills step aside until it closes.
        .opacity(self.panels?.panel == .effort ? 0 : 1)
        .allowsHitTesting(self.panels?.panel != .effort)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text("Chat activity"))
        .accessibilityIdentifier("chat-activity-pills")
    }

    private func scrollingPills(status: OpenClawChatStatus?) -> some View {
        let animation: Animation? = self.reduceMotion ? nil : .smooth(duration: 0.2)
        let hasNeighbors = !self.pills.isEmpty || status != nil
        let replyWidth = max(0, self.column.columnWidth - (hasNeighbors ? ChatActivityPillMetrics.fade : 0))
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ChatActivityPillMetrics.spacing) {
                if let target = self.viewModel.replyTarget {
                    ChatReplyPill(target: target, onCancel: self.viewModel.clearReplyTarget)
                        .frame(maxWidth: replyWidth)
                        .transition(.move(edge: .leading).combined(with: .opacity))
                }
                if let status {
                    ChatStatusStripFace(status: status)
                        .frame(maxWidth: self.column.columnWidth)
                        .transition(.opacity)
                }
                ForEach(self.pills) { pill in
                    if pill.isPassive {
                        ChatActivityPillNotice(pill: pill).transition(.opacity)
                    } else {
                        let button = ChatActivityPillButton(
                            pill: pill,
                            canWave: !self.sheetIsOpen && self.panels?.panel == nil) { self.onOpen(pill.kind) }
                                .transition(.opacity)
                        if case let .pullRequest(id) = pill.kind,
                           let pr = self.pullRequests.first(where: { $0.id == id })
                        {
                            button.contextMenu {
                                Section {
                                    ChatPRHideActions(id: id, linked: self.pullRequests, scope: self.visibilityScope)
                                }
                                if let url = URL(string: pr.url) {
                                    Section {
                                        Button { UIPasteboard.general.url = url } label: {
                                            Label("Copy link", systemImage: "link")
                                        }
                                        Button { self.openURL(url) } label: {
                                            Label("Open on GitHub", systemImage: "arrow.up.right.square")
                                        }
                                    }
                                }
                            }
                            .menuOrder(.fixed)
                            .tint(.primary)
                        } else if pill.kind == .progress {
                            button.contextMenu(menuItems: self.progressMenu)
                                .menuOrder(.fixed)
                                .tint(.primary)
                        } else if pill.kind == .goal, let target = ChatGoalPillTarget(self.viewModel) {
                            button.modifier(ChatGoalPillMenu(
                                viewModel: self.viewModel, target: target, failedGoal: self.$failedGoal))
                                .id(target)
                        } else { button }
                    }
                }
            }
            .animation(animation, value: status?.id)
            .animation(animation, value: self.pills)
            .animation(animation, value: self.viewModel.replyTarget?.selectionID)
        }
        .scrollPosition(self.$position)
        .onChange(of: self.viewModel.replyTarget?.selectionID) { _, selection in
            if selection != nil { self.position.scrollTo(edge: .leading) }
        }
        .scrollClipDisabled(false)
        .onScrollGeometryChange(for: [Bool].self) { geometry in
            let offset = geometry.contentOffset.x + geometry.contentInsets.leading
            return [offset > 1, offset + geometry.containerSize.width < geometry.contentSize.width - 1]
        } action: { _, edges in
            self.fadesLeading = edges[0]
            self.fadesTrailing = edges[1]
        }
        // A fade only on the side that has more pills, as the web strip does.
        .mask {
            HStack(spacing: 0) {
                LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing)
                    .frame(width: self.fadesLeading ? ChatActivityPillMetrics.fade : 0)
                Rectangle()
                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: self.fadesTrailing ? ChatActivityPillMetrics.fade : 0)
            }
        }
    }
}

enum ChatActivityPillMetrics {
    /// A little fuller than the web's 36 px pill, as Victor asked; it grows with Dynamic Type and never
    /// shrinks below `minimumHeight`, so smaller text sizes keep a full pill.
    static let height: CGFloat = 40
    static let minimumHeight: CGFloat = 38
    static let spacing: CGFloat = 8
    static let fade: CGFloat = 20
    /// The smallest face, 38 pt, grows to a 44 pt target with this much room above and below.
    static let hitOutset: CGFloat = 3
    /// The progress and swarm pills' labels stop here and fade, as the web caps progress at 224 px.
    static let progressLabelWidth: CGFloat = 176
    /// The pills' faces sit 8 pt above the composer's surface, as the status strip and the effort bar do:
    /// the dock's 6 pt spacing and the composer's 4 pt inset, less the 4 pt hit outset and 2 pt.
    static let dockTop: CGFloat = 6 - hitOutset
    static let dockBottom: CGFloat = -2 - hitOutset
}

private struct ChatActivityPillButton: View {
    let pill: ChatActivityPill
    let canWave: Bool
    let action: () -> Void
    @ScaledMetric(relativeTo: .subheadline) private var height = ChatActivityPillMetrics.height
    @ScaledMetric(relativeTo: .subheadline) private var labelCap = ChatActivityPillMetrics.progressLabelWidth

    var body: some View {
        Button(action: self.action) {
            Group {
                if case .pullRequest = self.pill.kind {
                    ChatPullRequestPillFace(pill: self.pill)
                } else {
                    HStack(spacing: 8) {
                        self.leadingMark
                        self.label
                        if let count = self.pill.count {
                            Text(verbatim: count)
                                .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                                .monospacedDigit()
                                .foregroundStyle(OpenClawChatTheme.muted)
                                .fixedSize()
                        }
                    }
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: max(ChatActivityPillMetrics.minimumHeight, self.height))
            .modifier(ChatActivityPillSurface())
            .padding(.vertical, ChatActivityPillMetrics.hitOutset)
            .contentShape(Rectangle())
        }
        .buttonStyle(ChatActivityPillPressStyle())
        .accessibilityLabel(Text(verbatim: self.pill.accessibilityLabel))
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier(Self.identifier(self.pill.kind))
    }

    static func identifier(_ kind: ChatActivityPill.Kind) -> String {
        switch kind {
        case .subagents: "chat-activity-pill-subagents"
        case let .swarm(id): "chat-activity-pill-swarm-\(id)"
        case .goal: "chat-activity-pill-goal"
        case .progress: "chat-activity-pill-progress"
        case let .pullRequest(id): "chat-activity-pill-pr-\(id)"
        case let .suggestion(id): "chat-activity-pill-suggestion-\(id)"
        }
    }

    @ViewBuilder
    private var leadingMark: some View {
        if !self.pill.avatarKeys.isEmpty {
            ChatSubagentAvatarStack(keys: self.pill.avatarKeys, canWave: self.canWave)
        } else if let person = self.pill.person {
            ChatActivityPillPersonMark(person: person)
        } else if case .swarm = self.pill.kind {
            ChatSubagentBotGlyph()
                .stroke(.secondary, style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                .frame(width: 18, height: 18)
                .accessibilityHidden(true)
        } else if let symbol = self.pill.symbol {
            ChatActivityCutoutGlyph(badge: self.pill.badge) { self.glyph(symbol) }
                .accessibilityHidden(true)
        }
    }

    private func glyph(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
            .foregroundStyle(Self.color(self.pill.labelTone == .attention ? .attention : .muted))
            .accessibilityHidden(true)
    }

    private var capsLabel: Bool {
        switch self.pill.kind {
        case .progress, .swarm: self.pill.count != nil
        default: false
        }
    }

    @ViewBuilder
    private var label: some View {
        let text = Text(verbatim: self.pill.label)
            .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
            .lineLimit(1)
            .fixedSize()
        if self.pill.shimmers {
            ChatActivityVisibleMotion { visible in
                text.chatTextShimmer(visible)
            }
        } else if self.capsLabel {
            let text = text.foregroundStyle(Self.color(self.pill.labelTone))
            // A step title is a label, not a sentence; past its width it fades into the pill, never "…".
            ChatActivityFadingLabel(cap: self.labelCap) { text }
        } else {
            text.foregroundStyle(Self.color(self.pill.labelTone))
        }
    }

    static func color(_ tone: ChatActivityPill.Tone) -> Color {
        switch tone {
        case .neutral: OpenClawChatTheme.assistantText
        case .muted: OpenClawChatTheme.muted
        case .attention: Color(uiColor: .systemOrange)
        case .problem: Color(uiColor: .systemRed)
        }
    }
}

/// A one-line label that keeps its natural width up to a cap and fades at the cap instead of truncating.
private struct ChatActivityFadingLabel<Content: View>: View {
    let cap: CGFloat
    @ViewBuilder let content: () -> Content
    @State private var natural: CGFloat = 0

    var body: some View {
        let overflows = self.natural > self.cap
        self.content()
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { self.natural = $0 }
            .frame(width: overflows ? self.cap : nil, alignment: .leading)
            .clipped()
            .mask {
                HStack(spacing: 0) {
                    Rectangle()
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: overflows ? ChatActivityPillMetrics.fade : 0)
                }
            }
    }
}

/// A pill's status: the product's ring spinner while work runs, otherwise a small glyph in the state's ink.
/// It draws no plate of its own, so it sits on whatever surface holds it (glass, material, a sheet).
struct ChatActivityStatusMark: View {
    let badge: ChatActivityPill.Badge
    /// The mark's box; symbols and the ring scale from it.
    var size: CGFloat = 10

    var body: some View {
        Group {
            switch self.badge.mark {
            case .spinner:
                OpenClawRingSpinner(lineWidth: self.size >= 14 ? 1.75 : 1.5)
                    .foregroundStyle(OpenClawChatTheme.assistantText)
                    .padding(self.size >= 14 ? 1.5 : 0.5)
            case let .symbol(name):
                Image(systemName: name)
                    .font(.system(size: self.symbolSize(name), weight: self.size >= 14 ? .semibold : .bold))
                    .foregroundStyle(Self.ink(self.badge.tone))
            }
        }
        .frame(width: self.size, height: self.size)
    }

    private func symbolSize(_ name: String) -> CGFloat {
        let scale: CGFloat = switch name {
        case "clock", "exclamationmark.triangle.fill": 0.9
        case "stop.fill": 0.62
        default: 0.8
        }
        return (self.size * scale).rounded()
    }

    /// Neutral and muted marks stay in the pill's secondary ink; color is kept for the outcome itself.
    static func ink(_ tone: ChatActivityPill.Tone) -> Color {
        switch tone {
        case .neutral, .muted: OpenClawChatTheme.muted
        case .attention: ChatPRInk.amber
        case .problem: ChatPRInk.red
        }
    }
}

private enum ChatActivityCutoutMetrics {
    static let mark: CGFloat = 10
    /// The ring of the glyph cut away around the mark.
    static let gap: CGFloat = 1.5
    /// The mark's center sits this far inside the glyph's lower trailing corner.
    static let inset = CGSize(width: -1, height: -1.5)
}

/// The task glyph with its status tucked into the lower trailing corner, as the Control UI's composite icon. A
/// ring of the glyph is cut away around the mark instead of painting a plate behind it.
private struct ChatActivityCutoutGlyph<Glyph: View>: View {
    let badge: ChatActivityPill.Badge?
    @ViewBuilder let glyph: () -> Glyph
    private typealias Metrics = ChatActivityCutoutMetrics

    var body: some View {
        if let badge = self.badge {
            self.glyph()
                .mask {
                    GeometryReader { proxy in
                        ZStack(alignment: .topLeading) {
                            Rectangle().padding(-6)
                            Circle()
                                .frame(width: Metrics.mark + 2 * Metrics.gap, height: Metrics.mark + 2 * Metrics.gap)
                                .position(
                                    x: proxy.size.width + Metrics.inset.width,
                                    y: proxy.size.height + Metrics.inset.height)
                                .blendMode(.destinationOut)
                        }
                        .compositingGroup()
                    }
                }
                .overlay {
                    GeometryReader { proxy in
                        Group {
                            if badge.mark == .spinner {
                                ChatActivityVisibleMotion { visible in
                                    Color.clear
                                        .frame(width: Metrics.mark, height: Metrics.mark)
                                        .overlay {
                                            if visible { ChatActivityStatusMark(badge: badge, size: Metrics.mark) }
                                        }
                                }
                            } else {
                                ChatActivityStatusMark(badge: badge, size: Metrics.mark)
                            }
                        }
                        .position(
                            x: proxy.size.width + Metrics.inset.width,
                            y: proxy.size.height + Metrics.inset.height)
                    }
                }
                .padding(.trailing, 3)
        } else {
            self.glyph()
        }
    }
}

/// The horizontal stack retains clipped pills; the effort bar also hides the whole strip.
private struct ChatActivityVisibleMotion<Content: View>: View {
    @Environment(\.openClawChatComposerPanels) private var panels
    @State private var inViewport = false
    @ViewBuilder let content: (Bool) -> Content

    var body: some View {
        self.content(self.inViewport && self.panels?.panel != .effort)
            .onScrollVisibilityChange(threshold: 0.01) { self.inViewport = $0 }
    }
}

/// The person a pill is about, as the same colored initials the chat shows beside their messages.
private struct ChatActivityPillPersonMark: View {
    let person: OpenClawSessionPerson
    @ScaledMetric(relativeTo: .subheadline) private var size: CGFloat = 20

    var body: some View {
        OpenClawChatPersonInitials(
            name: self.person.displayName,
            hue: OpenClawChatParticipantColors.hue(for: self.person.id),
            size: self.size)
    }
}

/// The composer's own surface, as a capsule: glass on iOS 26, a material before it.
/// A pill that reports status and opens nothing: same face and place as the others, no button.
private struct ChatActivityPillNotice: View {
    let pill: ChatActivityPill
    @ScaledMetric(relativeTo: .subheadline) private var height = ChatActivityPillMetrics.height

    var body: some View {
        HStack(spacing: 8) {
            if let person = self.pill.person {
                ChatActivityPillPersonMark(person: person)
            } else if let symbol = self.pill.symbol {
                Image(systemName: symbol)
                    .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
                    .foregroundStyle(OpenClawChatTheme.muted)
            }
            Text(verbatim: self.pill.label)
                .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
                .foregroundStyle(ChatActivityPillButton.color(self.pill.labelTone))
                .lineLimit(1)
                .fixedSize()
            if let detail = self.pill.count {
                Text(verbatim: detail)
                    .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: max(ChatActivityPillMetrics.minimumHeight, self.height))
        .modifier(ChatActivityPillSurface())
        .padding(.vertical, ChatActivityPillMetrics.hitOutset)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: self.pill.accessibilityLabel))
        .accessibilityIdentifier(ChatActivityPillButton.identifier(self.pill.kind))
    }
}

private struct ChatActivityPillSurface: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.glassEffect(.regular.interactive(), in: .capsule)
        } else {
            content
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(OpenClawChatTheme.composerBorder, lineWidth: 1))
        }
    }
}

private struct ChatActivityPillPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
#endif
