import Foundation
import OpenClawKit
import SwiftUI

struct ChatSystemNoticeRow: View {
    let notice: ChatTranscriptRow.SystemNotice
    // periphery:ignore - Read and written through $isExpanded; Xcode 27 omits the projected-binding reference.
    @State private var isExpanded = false

    #if os(iOS)
    @Environment(\.openClawAssistantIdentity) private var identity
    private var column = ChatTranscriptIconColumn()

    var body: some View {
        if self.notice.collapsesBody {
            DisclosureGroup(isExpanded: self.$isExpanded) {
                Text(verbatim: self.notice.body)
                    .font(OpenClawChatTypography.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, self.column.width + self.column.spacing)
                    .overlay(alignment: .leading) {
                        Rectangle()
                            .fill(OpenClawChatTheme.divider)
                            .frame(width: 1)
                            .frame(width: self.column.width)
                            .accessibilityHidden(true)
                    }
            } label: {
                Text("Background task")
            }
            .disclosureGroupStyle(ChatInlineDisclosureStyle(header: .systemNotice))
        } else if self.notice.rendersMarkdown {
            self.markdownNotice
        } else if self.notice.kind == .generic {
            self.systemNotice
        } else {
            ChatToolRowLabel(symbol: "arrow.clockwise") {
                self.noticeText
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var markdownNotice: some View {
        VStack(alignment: .leading, spacing: 8) {
            ChatToolRowLabel(symbol: self.notice.systemImage) {
                Text(verbatim: self.notice.label)
            }
            VStack(alignment: .leading, spacing: 6) {
                if let prefix = self.notice.markdownPrefix {
                    Text(verbatim: prefix)
                        .font(OpenClawChatTypography.callout)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ChatMarkdownRenderer(
                    text: self.notice.markdownBody,
                    context: .assistant,
                    variant: .compact,
                    typography: .response,
                    textColor: OpenClawChatTheme.muted,
                    stripsTransport: self.notice.markdownStripsTransport)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, self.column.width + self.column.spacing)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
    }

    private var noticeText: Text {
        guard self.notice.kind == .restartRecovery else { return Text(verbatim: self.notice.body) }
        if let name = self.identity.recoveryName {
            return Text(verbatim: String(
                format: String(localized: "Gateway restarted mid-reply. %@ was asked to finish the response."),
                name))
        }
        return Text("Gateway restarted mid-reply. The agent was asked to finish the response.")
    }
    #else
    var body: some View {
        if self.notice.collapsesBody {
            DisclosureGroup(isExpanded: self.$isExpanded) {
                Text(self.notice.body)
                    .font(OpenClawChatTypography.footnote)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 8)
            } label: {
                ChatSystemLine(
                    systemImage: self.notice.systemImage,
                    label: self.notice.label,
                    metric: nil)
            }
            .foregroundStyle(.secondary)
            .tint(.secondary)
            .padding(.vertical, 4)
        } else if self.notice.rendersMarkdown {
            self.markdownNotice
        } else {
            self.systemNotice
        }
    }

    private var markdownNotice: some View {
        VStack(alignment: .leading, spacing: 6) {
            ChatSystemLine(
                systemImage: self.notice.systemImage,
                label: self.notice.label,
                metric: nil).labelContent
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let prefix = self.notice.markdownPrefix {
                Text(verbatim: prefix)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ChatMarkdownRenderer(
                text: self.notice.markdownBody,
                context: .assistant,
                variant: .compact,
                typography: .response,
                textColor: OpenClawChatTheme.muted,
                stripsTransport: self.notice.markdownStripsTransport)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 4)
    }
    #endif

    private var systemNotice: some View {
        VStack(spacing: 8) {
            ChatSystemLine(
                systemImage: self.notice.systemImage,
                label: self.notice.label,
                metric: nil)
            Text(self.notice.body)
                .font(OpenClawChatTypography.footnote)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        }
        .foregroundStyle(.secondary)
        .padding(.vertical, 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: "\(self.notice.label), \(self.notice.body)"))
    }
}

#if os(iOS)
/// The one disclosure for transcript rows inside the iOS List: a fixed header (label + rotating
/// chevron, 44 pt target) that never moves, with content easing in below it. A default
/// DisclosureGroup there turns into an outline row that the label tap does not toggle.
struct ChatInlineDisclosureStyle: DisclosureGroupStyle {
    enum Header {
        case plain, toolGroup, activity, reasoning, systemNotice

        var asset: String? {
            switch self {
            case .plain, .activity, .systemNotice: nil
            case .toolGroup: "wrench"
            case .reasoning: "brain"
            }
        }

        var symbol: String? {
            switch self {
            case .activity: "rectangle.stack"
            case .systemNotice: "cpu"
            case .plain, .toolGroup, .reasoning: nil
            }
        }
    }

    var header: Header = .plain

    func makeBody(configuration: Configuration) -> some View {
        ChatInlineDisclosure(
            configuration: configuration,
            header: self.header)
    }
}

private struct ChatInlineDisclosure: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openClawReadingPosition) private var readingPosition
    let configuration: DisclosureGroupStyleConfiguration
    let header: ChatInlineDisclosureStyle.Header

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                // The state changes inside the transaction, so the List row resizes with it and the
                // rows below slide instead of snapping. The reading position holds this header still.
                let animation: Animation = self.reduceMotion ? .easeInOut(duration: 0.2) : .snappy(duration: 0.25)
                let readingPosition = self.readingPosition
                readingPosition?.disclosureWillToggle()
                ChatScrollSignpost.disclosureToggle(animation) {
                    self.configuration.isExpanded.toggle()
                } completion: {
                    readingPosition?.disclosureDidSettle()
                }
            } label: {
                ChatToolRowLabel(
                    asset: self.header.asset,
                    symbol: self.header.symbol,
                    disclosure: .degrees(self.configuration.isExpanded ? 90 : 0))
                {
                    self.configuration.label
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isButton)
            .accessibilityValue(self.configuration.isExpanded ? Text("Expanded") : Text("Collapsed"))
            // Content enters below the header only; the clip keeps it from sliding over the header.
            VStack(alignment: .leading, spacing: 0) {
                if self.configuration.isExpanded {
                    self.configuration.content
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .transition(self.reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .top)))
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .clipped()
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }
}
#endif

struct ChatHistoryDividerRow: View {
    let divider: ChatTranscriptRow.HistoryDivider

    var body: some View {
        switch self.divider.kind {
        case .modelFallback:
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Image(systemName: self.divider.systemImage)
                    .font(OpenClawChatTypography.caption)
                    .accessibilityHidden(true)
                Text(verbatim: [self.divider.label, self.divider.metric].compactMap(\.self).joined(separator: " · "))
                    .font(OpenClawChatTypography.footnote)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(OpenClawChatTheme.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(self.accessibilityLabel)
        case .compaction, .reset:
            #if os(iOS)
            ChatSystemRules(spacing: 12, thickness: 0.5) {
                Text(self.caption)
                    .font(OpenClawChatTypography.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .padding(.vertical, 4)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([self.divider.label, self.divider.metric].compactMap(\.self).joined(separator: ", "))
            #else
            self.historyLine
            #endif
        case .projectMove:
            self.historyLine
        }
    }

    #if os(iOS)
    private var caption: AttributedString {
        var text = AttributedString(self.divider.label)
        text.font = OpenClawChatTypography.caption.weight(.medium)
        text.foregroundColor = OpenClawChatTheme.muted
        if let metric = self.divider.metric {
            text.append(AttributedString(" · \(metric)"))
        }
        return text
    }
    #endif

    private var historyLine: some View {
        VStack(spacing: 6) {
            ChatSystemLine(
                systemImage: self.divider.systemImage,
                label: self.divider.label,
                metric: self.divider.metric,
                keepsCase: self.divider.keepsCase)
            if let description = self.divider.description {
                Text(description)
                    .font(OpenClawChatTypography.caption)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
            }
        }
        .foregroundStyle(.secondary)
        .padding(.vertical, 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(self.accessibilityLabel)
    }

    private var accessibilityLabel: String {
        [self.divider.label, self.divider.metric, self.divider.description]
            .compactMap(\.self)
            .joined(separator: ", ")
    }
}

enum ChatUIConstants {
    #if os(iOS)
    static let bubbleCorner: CGFloat = 16
    /// The gap below a user bubble when it has a delivery status.
    static let userFooterSpacing: CGFloat = 4
    /// How far a reactions pill reaches into the user bubble. Less than the bubble's 14-point
    /// leading padding, so it never covers text.
    static let reactionOverlap: CGFloat = 8
    /// A user's attachments sit above the bubble, outside it, as in the Control UI: images 8 pt
    /// above the text (`--space-2`, ui/src/styles/chat/text.css:1578-1584), any other block one
    /// block gap away (`--chat-block-gap`, 14 px at the default size; text.css:1548-1575,
    /// base.css:311 and 322).
    static let userMediaToTextSpacing: CGFloat = 8
    static let userBlockSpacing: CGFloat = 14
    /// Several images become square tiles, three to a row (two for two or four images), 4 pt apart,
    /// at most 128 pt: `--chat-user-image-grid-size` in ui/src/styles/chat/message-layout.css:563-603.
    static let userImageTileMax: CGFloat = 128
    /// A user message (bubble and attachments) that has not been confirmed yet.
    static let pendingOpacity: Double = 0.5
    #else
    /// Web `--radius-md` (ui/src/styles/base.css:366) on the user bubble.
    static let bubbleCorner: CGFloat = 10
    #endif
    static let onboardingBubbleCorner: CGFloat = 18

    /// The images past the four a message shows.
    static func imagesNotShown(_ count: Int) -> String {
        count == 1 ? String(localized: "1 more image not shown")
            : String(format: String(localized: "%lld more images not shown"), Int64(count))
    }
}

#if os(iOS)
extension ChatColumnLayout {
    static let userImageTileGap: CGFloat = 4

    /// A gallery tile: three tiles and their gaps fit the user bubble's measure, at most 128 pt.
    var userImageTileSide: CGFloat {
        let gap = ChatColumnLayout.userImageTileGap
        return min(ChatUIConstants.userImageTileMax, ((self.bubbleAndMediaMaxWidth - 2 * gap) / 3).rounded(.down))
    }
}

/// What the transcript attaches to a user bubble: its long-press menu, its reactions pill, and
/// where it is on its way to the Gateway.
struct ChatUserBubbleAccessories {
    let confirmRewind: @MainActor () -> Void
    let menu: (Binding<Bool>) -> AnyView
    let reactions: () -> AnyView?
    var send: ChatUserSendPresentation?
}

/// The user bubble's long-press menu and reactions pill. The pill hangs on the bubble's lower-left
/// corner: it reaches `reactionOverlap` into the bubble and grows outward without moving the next message. Beside a
/// bubble as
/// wide as the column it grows inward instead. The menu lifts the bubble and its pill as one shape,
/// like Messages lifts a bubble with its tapback: never the entire row.
private struct ChatUserBubbleDecorations<Bubble: View>: View {
    @Environment(\.openClawChatColumn) private var column
    let bubble: Bubble
    let shape: ChatBubbleShape
    let accessories: ChatUserBubbleAccessories
    /// Another person's bubble leads, so its reactions hang off the trailing edge instead.
    @Environment(\.openClawChatPeer) private var peer
    @State private var bubbleWidth: CGFloat = 0
    @State private var pill: CGSize = .zero

    var body: some View {
        let reactions = self.accessories.reactions()
        let isReady = reactions != nil && self.bubbleWidth > 0 && self.pill != .zero
        let reach = isReady
            ? min(
                self.pill.width - ChatUIConstants.reactionOverlap,
                max(0, self.column.columnWidth - self.bubbleWidth)) : 0
        let drop = isReady ? ChatUIConstants.userFooterSpacing : 0
        let edge: Edge.Set = self.peer == nil ? .leading : .trailing
        self.bubble
            .background {
                if reactions != nil {
                    Color.clear
                        .onGeometryChange(for: CGFloat.self, of: \.size.width) { self.bubbleWidth = $0 }
                        .allowsHitTesting(false)
                }
            }
            .padding(edge, reach)
            .padding(.bottom, drop)
            .overlay(alignment: self.peer == nil ? .bottomLeading : .bottomTrailing) {
                if let reactions {
                    reactions
                        .environment(\.openClawReactionPillOnUserBubble, true)
                        .fixedSize()
                        .onGeometryChange(for: CGSize.self, of: \.size) { self.pill = $0 }
                        .opacity(isReady ? 1 : 0)
                        .allowsHitTesting(isReady)
                        .accessibilityHidden(!isReady)
                }
            }
            .contentShape(
                .contextMenuPreview,
                ChatBubbleWithReactionsShape(
                    bubble: self.shape,
                    reach: reach,
                    drop: drop,
                    pill: isReady ? self.pill : .zero,
                    mirrored: self.peer != nil))
            .modifier(ChatUserBubbleMenu(accessories: self.accessories))
            .padding(edge, -reach)
            .padding(.bottom, -drop)
            .onChange(of: reactions != nil) { _, hasReactions in
                if !hasReactions {
                    self.bubbleWidth = 0
                    self.pill = .zero
                }
            }
    }
}

private struct ChatUserBubbleMenu: ViewModifier {
    let accessories: ChatUserBubbleAccessories
    @State private var isConfirmingRewind = false

    func body(content: Content) -> some View {
        content
            .chatActionContextMenu { self.accessories.menu(self.$isConfirmingRewind) }
            .confirmationDialog(
                "Rewind to before this message?",
                isPresented: self.$isConfirmingRewind,
                titleVisibility: .visible)
            {
                Button("Rewind", role: .destructive, action: self.accessories.confirmRewind)
            } message: {
                Text("It returns to the composer. Later messages leave this chat.")
                    .font(OpenClawChatTypography.body)
            }
    }
}
#endif

struct ChatAgentAvatar: View {
    let text: String?
    let name: String?
    let tint: Color?
    var size: CGFloat = 30
    var image: OpenClawPlatformImage?

    var body: some View {
        self.artwork
            .overlay(
                Circle()
                    .strokeBorder(Color.white.opacity(0.18), lineWidth: 1))
            .shadow(color: (self.tint ?? OpenClawChatTheme.accent).opacity(0.18), radius: 8, y: 4)
            .accessibilityLabel(self.name.map {
                String(
                    format: String(localized: "%@ avatar"),
                    $0)
            } ?? String(localized: "Agent avatar"))
    }

    @ViewBuilder
    private var artwork: some View {
        if let image {
            OpenClawPlatformImageFactory.image(image)
                .resizable()
                .scaledToFill()
                .frame(width: self.size, height: self.size)
                .clipShape(Circle())
        } else {
            self.badge
        }
    }

    private var badge: some View {
        Text(self.displayText)
            .font(OpenClawChatTypography.avatar(size: self.fontSize))
            .foregroundStyle(.white)
            .minimumScaleFactor(0.6)
            .lineLimit(1)
            .frame(width: self.size, height: self.size)
            .background(
                Circle()
                    .fill(
                        LinearGradient(
                            colors: [
                                (self.tint ?? OpenClawChatTheme.accent).opacity(0.95),
                                Color(red: 38 / 255.0, green: 40 / 255.0, blue: 43 / 255.0),
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing)))
    }

    private var displayText: String {
        if let text = self.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            return String(text.prefix(3))
        }
        if let name = self.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            let words = name.split(whereSeparator: { $0.isWhitespace || $0 == "-" || $0 == "_" }).prefix(2)
            let initials = words.compactMap(\.first).map(String.init).joined()
            if !initials.isEmpty {
                return initials.uppercased()
            }
        }
        return "OC"
    }

    private var fontSize: CGFloat {
        self.displayText.count > 2 ? self.size * 0.34 : self.size * 0.42
    }
}

/// The transcript's assistant avatar. It reads the identity itself, so a name or emoji that
/// arrives from the Gateway redraws the avatars and not the rows around them.
struct ChatAssistantAvatar: View {
    @Environment(\.openClawAssistantIdentity) private var identity
    var size: CGFloat = 30

    var body: some View {
        ChatAgentAvatar(
            text: self.identity.avatarText,
            name: self.identity.name,
            tint: self.identity.avatarTint,
            size: self.size,
            image: self.identity.avatarImage)
    }
}

/// How the transcript names and draws the assistant. Only `ChatAssistantAvatar` and the speaker
/// label read it; rows never take it as an input.
struct ChatAssistantIdentity: Equatable {
    var name: String?
    var recoveryName: String?
    var avatarText: String?
    var avatarTint: Color?
    var avatarImage: OpenClawPlatformImage?
}

extension EnvironmentValues {
    @Entry var openClawAssistantIdentity = ChatAssistantIdentity()
    @Entry var openClawChatUserAccent: Color?
    @Entry var openClawQueueContinues = false
    @Entry var openClawChatGateway: ChatGatewayResources?
}

/// Gateway state and loaders that only media, widget and source-favicon leaves use. Rows reach it
/// through the environment, so a health flip or a source-context refresh updates those leaves and
/// never changes a row's inputs. Equal per owner: the getters read observable state when a leaf
/// calls them from its body, so each leaf observes only what it reads.
typealias ChatImageDisplay = @MainActor @Sendable (
    String,
    OpenClawChatImageVariant,
    @escaping @MainActor @Sendable (OpenClawChatImageUpdate) async -> Void) async -> Bool

struct ChatGatewayResources: Equatable {
    let owner: ObjectIdentifier
    /// Media artifacts and widget resources resolve only over a healthy connection.
    let isResolverReady: @MainActor () -> Bool
    /// The source context while it allows favicon fetches; favicon loads restart when it changes.
    let faviconContext: @MainActor () -> OpenClawChatSourceContext?
    let loadFavicon: @MainActor @Sendable (String) async -> CGImage?
    let resolveWidgetResource: @MainActor @Sendable (
        String,
        OpenClawChatWidgetResource?) async -> OpenClawChatWidgetResource?
    let loadMedia: @MainActor @Sendable (
        String,
        OpenClawChatMediaKind,
        OpenClawChatPlaybackMode?) async throws -> OpenClawChatLoadedMedia?

    var loadImageThumbnail: @MainActor @Sendable (String) async throws -> OpenClawChatMediaData? = { _ in nil }

    var allowsYouTubePlayback: @MainActor @Sendable () async -> Bool = { false }

    var displayImage: ChatImageDisplay?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.owner == rhs.owner
    }
}

/// Reads the accent itself, so a Gateway accent change repaints user bubbles without re-running them.
struct ChatUserBubbleSurface: View {
    @Environment(\.openClawChatUserAccent) private var accent
    @Environment(\.openClawChatPeer) private var peer
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        OpenClawChatTheme.userBubbleSurface(in: self.colorScheme, accent: self.accent, author: self.peer)
    }
}

/// The user bubble; the onboarding style adds a sender tail on the trailing edge.
struct ChatBubbleShape: InsettableShape {
    let cornerRadius: CGFloat
    var hasTail = false
    var insetAmount: CGFloat = 0

    private let tailWidth: CGFloat = 7
    private let tailBaseHeight: CGFloat = 9

    func inset(by amount: CGFloat) -> ChatBubbleShape {
        var copy = self
        copy.insetAmount += amount
        return copy
    }

    func path(in rect: CGRect) -> Path {
        let rect = rect.insetBy(dx: self.insetAmount, dy: self.insetAmount)
        return self.hasTail
            ? self.tailPath(in: rect, radius: self.cornerRadius)
            : Path(roundedRect: rect, cornerRadius: self.cornerRadius, style: .continuous)
    }

    private func tailPath(in rect: CGRect, radius r: CGFloat) -> Path {
        let bubbleMinX = rect.minX
        let bubbleMaxX = rect.maxX - self.tailWidth
        let bubbleMinY = rect.minY
        let bubbleMaxY = rect.maxY
        let available = max(4, bubbleMaxY - bubbleMinY - 2 * r)
        let baseH = min(self.tailBaseHeight, available)
        let baseBottomY = bubbleMaxY - max(r * 0.45, 6)
        let baseTopY = baseBottomY - baseH
        let midY = (baseTopY + baseBottomY) / 2

        var path = Path()
        path.move(to: CGPoint(x: bubbleMinX + r, y: bubbleMinY))
        path.addLine(to: CGPoint(x: bubbleMaxX - r, y: bubbleMinY))
        path.addQuadCurve(
            to: CGPoint(x: bubbleMaxX, y: bubbleMinY + r),
            control: CGPoint(x: bubbleMaxX, y: bubbleMinY))
        path.addLine(to: CGPoint(x: bubbleMaxX, y: baseTopY))
        path.addCurve(
            to: CGPoint(x: bubbleMaxX + self.tailWidth, y: midY),
            control1: CGPoint(x: bubbleMaxX + self.tailWidth * 0.2, y: baseTopY + baseH * 0.05),
            control2: CGPoint(x: bubbleMaxX + self.tailWidth * 0.95, y: midY - baseH * 0.15))
        path.addCurve(
            to: CGPoint(x: bubbleMaxX, y: baseBottomY),
            control1: CGPoint(x: bubbleMaxX + self.tailWidth * 0.95, y: midY + baseH * 0.15),
            control2: CGPoint(x: bubbleMaxX + self.tailWidth * 0.2, y: baseBottomY - baseH * 0.05))
        path.addQuadCurve(
            to: CGPoint(x: bubbleMaxX - r, y: bubbleMaxY),
            control: CGPoint(x: bubbleMaxX, y: bubbleMaxY))
        path.addLine(to: CGPoint(x: bubbleMinX + r, y: bubbleMaxY))
        path.addQuadCurve(
            to: CGPoint(x: bubbleMinX, y: bubbleMaxY - r),
            control: CGPoint(x: bubbleMinX, y: bubbleMaxY))
        path.addLine(to: CGPoint(x: bubbleMinX, y: bubbleMinY + r))
        path.addQuadCurve(
            to: CGPoint(x: bubbleMinX + r, y: bubbleMinY),
            control: CGPoint(x: bubbleMinX, y: bubbleMinY))
        return path
    }
}

@MainActor
struct ChatMessageBubble: View, @MainActor Equatable {
    @Environment(\.openClawChatColumn) private var column
    @Environment(\.openClawAssistantRunContent) private var isRunContent
    @Environment(\.openClawChatDesktopLayout) private var isDesktopLayout
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    /// Another person wrote this message; it leads and takes their color.
    @Environment(\.openClawChatPeer) var chatPeer
    @Environment(\.openClawChatForwardedRun) private var isForwardedRun
    @State private var previewFits = false
    @State private var sourceHeight: CGFloat?
    let message: OpenClawChatMessage
    var liveToolCalls: [OpenClawChatPendingToolCall] = []
    var metadata: ChatMessageMetadata?
    var sourcePreviews: [ChatSourcePreview] = []
    let style: OpenClawChatView.Style
    let markdownVariant: ChatMarkdownVariant
    let displayOptions: OpenClawChatDisplayOptions
    let showsAssistantAvatar: Bool
    let contextWindowTokens: Int?
    let userMessageExpanded: Bool
    let onToggleUserMessageExpanded: @MainActor () -> Void
    let inlineWidgetScope: ChatInlineWidgetScope
    let mediaPlaybackAllowed: @MainActor @Sendable () -> Bool
    #if os(iOS)
    /// Compared by send phase only: SwiftUI diffs this Equatable view with `==` even without the
    /// render gate, so a phase left out of it would keep a confirmed message dimmed.
    var userBubbleAccessories: ChatUserBubbleAccessories?
    @Environment(\.openClawQueueContinues) private var queueContinues
    @Environment(\.openClawChatPluginTile) private var pluginTile
    @Environment(\.chatInlineVideos) private var inlineVideos
    @Environment(\.openClawReadingPosition) private var readingPosition
    @Environment(\.locale) private var locale
    @Environment(\.timeZone) private var timeZone

    private var clock: ChatMessageClock? {
        guard self.isUser || self.message.role.lowercased() == "assistant" else { return nil }
        return ChatMessageClock(
            timestamp: self.isUser ? self.message.timestamp : self.metadata?.timestamp,
            locale: self.locale,
            timeZone: self.timeZone)
    }
    #endif

    var canUseIOSRenderGate: Bool {
        guard self.message.role.lowercased() == "assistant" else { return false }
        return !self.message.content.contains { content in
            content.isInlineAttachment || (content.type ?? "").lowercased() == "canvas"
        }
    }

    /// Row content only. Gateway state (resolver readiness, the source context, the assistant's
    /// identity, the user accent) reaches the leaves that draw it through the environment.
    static func == (lhs: Self, rhs: Self) -> Bool {
        // The iOS gate excludes media rows, so `mediaPlaybackAllowed` cannot affect its subtree.
        // Comparing closure identity would defeat the gate because ChatView rebuilds them each pass.
        guard self.styleValue(lhs.style) == self.styleValue(rhs.style) else { return false }
        #if os(iOS)
        guard lhs.userBubbleAccessories?.send?.phase == rhs.userBubbleAccessories?.send?.phase else { return false }
        #endif
        return lhs.message == rhs.message &&
            lhs.liveToolCalls == rhs.liveToolCalls &&
            lhs.metadata == rhs.metadata &&
            lhs.sourcePreviews == rhs.sourcePreviews &&
            lhs.markdownVariant.rawValue == rhs.markdownVariant.rawValue &&
            lhs.displayOptions.rawValue == rhs.displayOptions.rawValue &&
            lhs.showsAssistantAvatar == rhs.showsAssistantAvatar &&
            lhs.contextWindowTokens == rhs.contextWindowTokens &&
            lhs.userMessageExpanded == rhs.userMessageExpanded &&
            lhs.inlineWidgetScope == rhs.inlineWidgetScope
    }

    private static func styleValue(_ style: OpenClawChatView.Style) -> UInt8 {
        switch style {
        case .standard: 0
        case .onboarding: 1
        }
    }

    var body: some View {
        // View builders reject `_ = …`; `let _` is the only statement form they accept.
        // swiftlint:disable:next redundant_discardable_let
        let _ = ChatBehaviorProbe.countBody("bubble")
        if self.isUser {
            self.messageBody
                .contentShape(.accessibility, Rectangle())
                .accessibilityElement(children: .contain)
                // The speaker, as agent rows name theirs.
                .accessibilityLabel(self.chatPeer.map { Text(verbatim: $0.name) } ?? Text("You"))
                .accessibilityIdentifier("chat-user-message-body")
                #if os(iOS)
                .accessibilityValue(Text(verbatim: self.clock?.spoken ?? ""))
                .accessibilityValue(
                    Text("Sending") + Text(verbatim: self.clock.map { ", " + $0.spoken } ?? ""),
                    isEnabled: self.userBubbleAccessories?.send?.phase == .sending)
                .accessibilityValue(ChatUserMessageStatus.queuedLabel, isEnabled: self.queueContinues)
                #endif
                #if !os(iOS)
                // On iOS the text bubble and attachments are measured separately.
                .frame(maxWidth: self.column.bubbleAndMediaMaxWidth, alignment: .trailing)
                #endif
                .frame(maxWidth: .infinity, alignment: self.userEdge)
        } else {
            // Replies span the reading column; only the avatar gutter (wide panes) narrows them.
            HStack(alignment: .top, spacing: 8) {
                if self.showsAssistantAvatar, !self.isRunContent, !self.isForwardedRun {
                    ChatAssistantAvatar()
                        .padding(.top, 1)
                }

                Group {
                    let content = self.messageBody
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if self.message.isNestedToolActivity {
                        content
                    } else {
                        content.contentShape(.accessibility, Rectangle())
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("chat-assistant-message-body")
                #if os(iOS)
                .accessibilityValue(Text(verbatim: self.clock?.spoken ?? ""))
                #endif
                .assistantSpeakerLabel(
                    avatarHidden: !self.showsAssistantAvatar && !self.isRunContent)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var isUser: Bool {
        self.message.role.lowercased() == "user"
    }
}

#if os(iOS)
struct ChatCatalogCutoffLabel: View {
    var body: some View {
        ChatToolRowLabel(symbol: "text.append") {
            Text("Output truncated")
        }
    }
}

private struct ChatPluginReceiptRow: View {
    let name: String
    let failed: Bool
    let reason: String?
    private var column = ChatTranscriptIconColumn()

    private var title: AttributedString {
        let format = self.failed ? String(localized: "Install %@") : String(localized: "Installed %@")
        var title = AttributedString(String(format: format, self.name))
        if let range = title.range(of: self.name, options: .backwards) {
            title[range].inlinePresentationIntent = .stronglyEmphasized
        }
        return title
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                ChatToolRowLabel(asset: "plug") {
                    Text(self.title)
                }
                if self.failed {
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        Image(systemName: "exclamationmark.circle")
                            .accessibilityHidden(true)
                        Text("Failed")
                    }
                    .font(OpenClawChatTypography.footnoteSemiBold)
                    .foregroundStyle(OpenClawChatTheme.danger)
                    .layoutPriority(1)
                }
            }
            if self.failed, let reason {
                Text(verbatim: reason)
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, self.column.width + self.column.spacing)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
#endif

enum ChatUserMessageDisclosurePolicy {
    static let collapsedLineLimit = 12
    static let collapsedCharacterLimit = 700
    static let forwardedLineLimit = 2

    static func forwardedPreview(_ text: String) -> String? {
        guard self.prefix(text, lines: 6, characters: 200) != nil else { return nil }
        return self.prefix(text) ?? text
    }

    static func collapsedPreview(_ text: String) -> String? {
        guard let original = self.prefix(text) else { return nil }
        if self.hasDisclosure(original) { return self.prefix(text, finishWord: true) }
        let candidate = self.prefix(
            text,
            lines: self.collapsedLineLimit + 1,
            characters: self.collapsedCharacterLimit * 2,
            finishWord: true) ?? text
        guard self.hasDisclosure(candidate),
              let start = candidate.range(of: "<details", options: .caseInsensitive)?.lowerBound
        else { return candidate }
        let lead = candidate[..<start].trimmingCharacters(in: .whitespacesAndNewlines)
        return lead.utf16.count >= original.utf16.count ? lead : self.prefix(text, finishWord: true)
    }

    static func hasDisclosure(_ excerpt: String) -> Bool {
        guard excerpt.localizedCaseInsensitiveContains("<details") else { return false }
        func listHasDisclosure(_ list: ChatMarkdownList) -> Bool {
            list.items.contains { item in
                item.content.contains { content in
                    switch content {
                    case let .markdown(markdown): self.hasDisclosure(markdown)
                    case let .list(nested): listHasDisclosure(nested)
                    case .code: false
                    }
                }
            }
        }
        func containsDisclosure(_ blocks: [ChatMarkdownBlock]) -> Bool {
            blocks.contains { block in
                switch block {
                case .disclosure: true
                case let .list(list): listHasDisclosure(list)
                case let .quote(nested): containsDisclosure(nested)
                default: false
                }
            }
        }
        return containsDisclosure(ChatMarkdownBlockSegmenter.segments(markdown: excerpt, isComplete: true))
    }

    static func accessiblePreview(_ prefix: String, shown: String, source: String) -> String {
        if shown.hasPrefix(prefix) { return ChatMarkdownPreprocessor.accessibleExcerpt(prefix, from: shown) }
        if prefix.hasPrefix(shown) { return shown }
        let candidate = String(decoding: source.utf16.prefix(self.collapsedCharacterLimit * 2 + 4096), as: UTF16.self)
        return ChatMarkdownPreprocessor.accessibleExcerpt(prefix, from: candidate, labelOnly: true)
    }

    static func hasPartialTail(_ preview: String, in text: String) -> Bool {
        guard preview.utf16.count == self.collapsedCharacterLimit * 2,
              let next = text.dropFirst(preview.count).first else { return false }
        guard !next.isWhitespace else { return false }
        return ChatMarkdownPreprocessor.lastPreviewLink(in: preview)?.range.upperBound != preview.endIndex
    }

    static func prefix(
        _ text: String,
        lines lineLimit: Int = Self.collapsedLineLimit,
        characters: Int = Self.collapsedCharacterLimit,
        finishWord: Bool = false) -> String?
    {
        let units = text.utf16
        var end = units.startIndex
        var lines = 1
        for _ in 0..<characters {
            guard end < units.endIndex else { return nil }
            if units[end] == 0x0A {
                if lines == lineLimit { break }
                lines += 1
            }
            units.formIndex(after: &end)
        }
        guard end < text.endIndex else { return nil }
        while String.Index(end, within: text) == nil {
            units.formIndex(before: &end)
        }
        if finishWord {
            let excerpt = text[..<end]
            let space = excerpt.lastIndex(where: \.isWhitespace) ?? text.startIndex
            let link = ChatMarkdownPreprocessor.lastPreviewLink(in: String(excerpt), continuation: text[end...])
            if let link, link.range.upperBound > end {
                let lead = text[..<link.range.lowerBound]
                if lead.utf16.count < self.collapsedCharacterLimit || lead.allSatisfy(\.isWhitespace) {
                    guard !link.label.isEmpty else { return String(excerpt) }
                    let fallback = (String(lead) + link.label).trimmingCharacters(in: .whitespacesAndNewlines)
                    return self.prefix(fallback, lines: lineLimit, characters: characters) ?? fallback
                }
                end = link.range.lowerBound
            } else if !text[end].isWhitespace {
                let boundary = max(space, link?.range.upperBound ?? text.startIndex)
                if boundary > text.startIndex, characters == self.collapsedCharacterLimit || units.distance(
                    from: units.startIndex,
                    to: boundary) >= self.collapsedCharacterLimit
                {
                    end = boundary
                }
            }
        }
        return String(text[..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Fades a collapsed message into its bubble across the last visible line, from the bottom up.
/// A line limit counts rendered lines, so it holds for any width, text size or Markdown.
private struct ChatPreviewFade: ViewModifier {
    let isCollapsed: Bool
    let lineLimit: Int?
    let sourceHeight: CGFloat?
    let hasPartialTail: Bool
    @Binding var fits: Bool

    @ScaledMetric(relativeTo: .body) private var expectedHeight: CGFloat = 40
    @State private var measuredHeight: CGFloat?

    func body(content: Content) -> some View {
        if self.isCollapsed {
            content
                .fixedSize(horizontal: false, vertical: true)
                .overlayPreferenceValue(Text.LayoutKey.self) { layouts in
                    GeometryReader { proxy in
                        let lines = Self.lines(layouts, in: proxy)
                        let last = self.lastLine(lines, height: proxy.size.height)
                        let hidden = proxy.size.height - last.upperBound
                        let lineHeight = last.upperBound - last.lowerBound
                        VStack(spacing: 0) {
                            Color.clear.frame(height: max(0, last.lowerBound))
                            LinearGradient(colors: [.clear, .white], startPoint: .top, endPoint: .bottom)
                                .frame(height: last.upperBound - last.lowerBound)
                            Color.white
                        }
                        .opacity(self.fits ? 0 : 1)
                        .onChange(of: last.upperBound, initial: true) { _, bottom in
                            if abs(bottom - (self.measuredHeight ?? 0)) > 0.5 { self.measuredHeight = bottom }
                        }
                        .onChange(
                            of: hidden <= lineHeight * (self.lineLimit == nil ? 1.5 : 1),
                            initial: true)
                        { _, fits in
                            self.fits = fits
                        }
                    }
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .blendMode(.destinationOut)
                }
                .compositingGroup()
                .frame(height: self.fits ? nil : self.measuredHeight ?? self.sourceHeight, alignment: .top)
                .clipped()
                .contentShape(Rectangle())
        } else {
            content
        }
    }

    private func lastLine(_ lines: [ClosedRange<CGFloat>], height: CGFloat) -> ClosedRange<CGFloat> {
        if let lineLimit {
            return lines.prefix(lineLimit).last ?? 0...min(height, self.expectedHeight)
        }
        let limit = self.hasPartialTail && lines.count > 1 ? lines[lines.count - 2].upperBound : height
        let bottom = min(self.sourceHeight ?? height, limit)
        if let last = lines.last(where: { ($0.lowerBound + $0.upperBound) / 2 <= bottom }),
           bottom - last.upperBound < last.upperBound - last.lowerBound
        {
            return last
        }
        return max(0, bottom - self.expectedHeight / 2)...bottom
    }

    private static func lines(_ layouts: Text.LayoutKey.Value, in proxy: GeometryProxy) -> [ClosedRange<CGFloat>] {
        let extents = layouts.flatMap { text in
            let top = proxy[text.origin].y
            return text.layout.map { line in
                let bounds = line.typographicBounds.rect
                return (top + bounds.minY)...(top + bounds.maxY)
            }
        }
        return extents.sorted { $0.lowerBound < $1.lowerBound }.reduce(into: []) { lines, next in
            if let last = lines.last, (next.lowerBound + next.upperBound) / 2 < last.upperBound {
                lines[lines.count - 1] = last.lowerBound...max(last.upperBound, next.upperBound)
            } else {
                lines.append(next)
            }
        }
    }
}

extension ChatMessageBubble {
    @ViewBuilder
    private var messageBody: some View {
        let text = self.primaryText
        let textColor = self.textColor
        let shouldRenderBubble = self.shouldRenderBubble
        let toolActivityItems = self.toolActivityItems
        #if os(iOS)
        let spacing: CGFloat = toolActivityItems.isEmpty ? 6 : 0
        #else
        let spacing: CGFloat = 6
        #endif

        VStack(alignment: .leading, spacing: spacing) {
            if shouldRenderBubble {
                if self.isUser {
                    #if os(iOS)
                    let bubbleText = self.userBubbleText(text)
                    let hasBubble = !bubbleText.isEmpty
                    let send = self.userBubbleAccessories?.send
                    VStack(alignment: self.userColumn, spacing: ChatUIConstants.userFooterSpacing) {
                        if !self.visibleInlineAttachments.isEmpty {
                            self.userAttachments(hasBubble: hasBubble)
                                .modifier(ChatClockAnchor(clock: hasBubble ? nil : self.clock, isMediaOnly: true))
                                .padding(.bottom, hasBubble ? self.userAttachmentsToTextSpacing : 0)
                        }
                        if let items = self.message.sourceMetadata?.appContext {
                            let gap = ChatUIConstants.userMediaToTextSpacing - ChatUIConstants.userFooterSpacing
                            ChatSubmittedAppContext(items: items, alignment: self.userColumn)
                                .frame(maxWidth: self.column.bubbleAndMediaMaxWidth, alignment: self.userEdge)
                                .padding(.bottom, hasBubble ? gap : 0)
                        }
                        if hasBubble {
                            self.userBubble(text: bubbleText, textColor: textColor)
                                .background(ChatReadingBubbleMarker(textInset: self.bubblePadding))
                                .frame(maxWidth: self.column.bubbleAndMediaMaxWidth, alignment: self.userEdge)
                                .opacity(send?.isPending == true ? ChatUIConstants.pendingOpacity : 1)
                        }
                        if let status = ChatUserMessageStatus(send: send, queueContinues: self.queueContinues) {
                            status
                                .padding(.trailing, self.style == .onboarding ? 8 : 0)
                        }
                    }
                    #else
                    self.userBubble(text: text, textColor: textColor)
                    #endif
                } else if self.isForwardedRun {
                    self.messageContent(
                        text: ChatMessageVisibleText.visibleText(in: self.message),
                        textColor: textColor)
                        .padding(self.bubblePadding)
                        .background(OpenClawChatTheme.assistantBubble)
                        .clipShape(self.bubbleShape)
                        .frame(maxWidth: self.column.bubbleAndMediaMaxWidth, alignment: .leading)
                } else {
                    // Assistant replies are plain text on the column, like the web chat.
                    self.messageContent(text: text, textColor: textColor)
                        .padding(.vertical, 5)
                }
            }

            #if os(iOS)
            if self.message.role == "assistant", self.message.content.contains(where: { $0.displayName != nil }) {
                ForEach(self.message.content.indices, id: \.self) { index in
                    let block = self.message.content[index]
                    if let name = block.displayName {
                        ChatPluginReceiptRow(name: name, failed: block.status == "error", reason: block.error)
                    }
                }
            }
            #endif

            if !toolActivityItems.isEmpty {
                ChatToolActivityList(items: toolActivityItems)
            }

            #if os(iOS)
            if self.message.presentationOwnsFooter, self.message.isCatalogTruncated {
                ChatCatalogCutoffLabel()
            }
            #endif

            if !shouldRenderBubble {
                self.footer
            }
        }
    }

    private func userBubble(text: String, textColor: Color) -> some View {
        let bubble = self.messageContent(text: text, textColor: textColor)
            .padding(self.bubblePadding)
            .background { ChatUserBubbleSurface() }
            .clipShape(self.bubbleShape)
            .overlay {
                if self.style == .onboarding {
                    // A mitred join keeps the tail's point sharp inside the bubble's bounds.
                    self.bubbleShape.strokeBorder(
                        Color.white.opacity(0.12),
                        style: StrokeStyle(lineWidth: 0.5, lineJoin: .miter))
                }
            }
        #if os(iOS)
        return Group {
            if let accessories = self.userBubbleAccessories {
                ChatUserBubbleDecorations(bubble: bubble, shape: self.bubbleShape, accessories: accessories)
            } else {
                bubble
            }
        }
        .padding(.trailing, self.style == .onboarding ? 8 : 0)
        #else
        return bubble.padding(.trailing, self.style == .onboarding ? 8 : 0)
        #endif
    }

    private var textColor: Color {
        if self.isDesktopLayout {
            return OpenClawChatTheme.desktopText(in: self.colorScheme, contrast: self.colorSchemeContrast)
        }
        // The user bubble is a quiet accent tint, so both roles read in the label ink.
        return OpenClawChatTheme.assistantText
    }

    private func messageContent(text: String, textColor: Color) -> some View {
        #if !os(iOS)
        let attachments = self.visibleInlineAttachments
        let omittedImageAttachmentCount = self.omittedImageAttachmentCount
        #endif
        return VStack(alignment: .leading, spacing: 10) {
            if self.isUser || self.isForwardedRun {
                VStack(alignment: .leading, spacing: 4) {
                    self.collapsibleText(text: text, textColor: textColor)
                }
            } else {
                #if os(iOS)
                if self.message.content.contains(where: { $0.isInlineAttachment || $0.pluginRecommendation != nil }) {
                    self.assistantMediaContent(text: text, color: textColor)
                } else {
                    self.assistantText(text, color: textColor)
                }
                #else
                self.assistantText(text, color: textColor)
                #endif
            }

            if !self.sourcePreviews.isEmpty {
                ChatSourcePreviewsView(sources: self.sourcePreviews)
            }

            #if os(macOS)
            if let previewURL = self.linkPreviewURL {
                ChatLinkPreview(url: previewURL)
            }
            #endif

            #if !os(iOS)
            if !attachments.isEmpty {
                let imageGallery = ChatImageViewerItem.gallery(in: attachments)
                ForEach(attachments.indices, id: \.self) { idx in
                    AttachmentRow(
                        att: attachments[idx],
                        imageGallery: imageGallery,
                        isUser: self.isUser,
                        textColor: textColor,
                        playbackAllowed: self.mediaPlaybackAllowed)
                }
            }

            if omittedImageAttachmentCount > 0 {
                Text(ChatUIConstants.imagesNotShown(omittedImageAttachmentCount))
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
            }

            #endif

            ForEach(self.inlineWidgets.indices, id: \.self) { idx in
                let preview = self.inlineWidgets[idx]
                let widgetID = ChatInlineWidgetID(
                    scope: self.inlineWidgetScope, row: self.message.presentationID, index: idx, viewID: preview.viewId)
                #if os(iOS)
                if let video = preview.youTubeVideo {
                    ChatYouTubeCard(
                        video: video,
                        title: preview.title,
                        sandbox: preview.sandbox,
                        playbackAllowed: self.mediaPlaybackAllowed)
                        .id(video)
                } else {
                    ChatInlineWidgetView(preview: preview, widgetID: widgetID).id(widgetID)
                }
                #else
                ChatInlineWidgetView(preview: preview, widgetID: widgetID).id(widgetID)
                #endif
            }

            #if !os(iOS)
            self.footer
            #endif
        }
        .textSelection(.enabled)
        .foregroundStyle(textColor)
        #if os(iOS)
        .modifier(ChatClockAnchor(clock: self.clock, isMediaOnly: text.isEmpty && !self.inlineAttachments.isEmpty))
        #endif
    }

    private func assistantText(_ text: String, color: Color) -> some View {
        ChatAssistantTextBody(
            text: text,
            markdownVariant: self.markdownVariant,
            includesThinking: self.displayOptions.contains(.reasoning),
            textColor: color)
    }

    #if os(iOS)
    private func assistantMediaContent(text: String, color: Color) -> some View {
        let parts = ChatAssistantMediaContent.ordered(
            in: self.message, text: text, includeThinking: self.displayOptions.contains(.reasoning))
        let gallery = ChatImageViewerItem.gallery(in: self.message.content)
        var counts: [AssistantTextSegment.Kind: Int] = [:]
        let offsets = parts.indices.map { index in
            defer {
                if index < parts.count - 1, case let .text(prose) = parts[index] {
                    counts.merge(
                        AssistantTextSegment.codeCounts(
                            in: prose, includesThinking: self.displayOptions.contains(.reasoning)),
                        uniquingKeysWith: +)
                }
            }
            return counts
        }
        return ForEach(parts.indices, id: \.self) { index in
            switch parts[index] {
            case let .text(prose):
                self.assistantText(prose, color: color)
                    .environment(\.openClawChatFragmentCodeOffsets, offsets[index])
            case let .plugin(id, name):
                self.pluginTile?(id, name)
            case let .attachments(range):
                let carousel = self.message.role.lowercased() == "assistant" && range.count > 1 &&
                    self.message.content[range].allSatisfy { AttachmentRow.rendersImage($0, sentPhotos: false) }
                let side = min(224, self.column.bubbleAndMediaMaxWidth)
                let rows = ForEach(range, id: \.self) { index in
                    AttachmentRow(
                        att: self.message.content[index],
                        imageGallery: gallery,
                        isUser: false,
                        textColor: color,
                        playbackAllowed: self.mediaPlaybackAllowed,
                        imageTileSide: carousel ? side : nil)
                }
                if carousel {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 8) { rows }
                            .scrollTargetLayout()
                    }
                    .contentMargins(.horizontal, self.column.margin, for: .scrollContent)
                    .padding(.horizontal, -self.column.margin)
                    .frame(height: side)
                    .scrollTargetBehavior(.viewAligned)
                    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                } else {
                    rows
                }
            }
        }
    }
    #endif

    private func messageMarkdown(_ text: String, textColor: Color, includeMentions: Bool) -> some View {
        ChatMarkdownRenderer(
            text: ChatHumanMentions.markdown(
                text,
                mentions: includeMentions ? self.message.sourceMetadata?.humanMentions : nil),
            context: self.isUser ? .user : .assistant,
            variant: self.markdownVariant,
            typography: .response,
            textColor: textColor)
            .chatMarkdownFileLinks()
    }

    @ViewBuilder
    private func collapsibleText(text: String, textColor: Color) -> some View {
        let preview = self.isForwardedRun
            ? ChatUserMessageDisclosurePolicy.forwardedPreview(text)
            : ChatUserMessageDisclosurePolicy.collapsedPreview(text)
        let collapsed = preview != nil && !self.userMessageExpanded
        let shown = collapsed ? preview ?? text : text
        let fits = self.previewFits && shown == text

        let interactive = collapsed && !self.isForwardedRun && ChatUserMessageDisclosurePolicy.hasDisclosure(shown)
        let rendered = self.messageMarkdown(shown, textColor: textColor, includeMentions: shown == text)
            .modifier(ChatPreviewFade(
                isCollapsed: collapsed,
                lineLimit: self.isForwardedRun ? ChatUserMessageDisclosurePolicy.forwardedLineLimit : nil,
                sourceHeight: self.isForwardedRun || interactive ? nil : self.sourceHeight,
                hasPartialTail: collapsed && shown != text &&
                    ChatUserMessageDisclosurePolicy.hasPartialTail(shown, in: text),
                fits: Binding(get: { fits }, set: { self.previewFits = $0 })))
        if collapsed, !interactive, !self.isForwardedRun, let prefix = ChatUserMessageDisclosurePolicy.prefix(text) {
            let accessible = fits ? text : ChatUserMessageDisclosurePolicy.accessiblePreview(
                prefix,
                shown: shown,
                source: text)
            let excerpt = self.messageMarkdown(prefix, textColor: textColor, includeMentions: false)
            rendered
                .background {
                    excerpt
                        .fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(
                            for: CGFloat.self,
                            of: { $0.size.height.rounded(.up) },
                            action: { self.sourceHeight = $0 })
                        .hidden()
                }
                .accessibilityRepresentation {
                    self.messageMarkdown(accessible, textColor: textColor, includeMentions: fits)
                }
                .environment(
                    \.openClawChatFaviconHosts,
                    fits ? nil : ChatMarkdownInlineChips.faviconHosts(in: accessible))
        } else {
            rendered
        }

        if preview != nil, self.userMessageExpanded || !fits {
            Button {
                #if os(iOS)
                // Growing the row should not skip the visible paragraphs. When shrinking it,
                // let the list clamp to its new end instead of holding a now-removed paragraph.
                let position = self.userMessageExpanded ? nil : self.readingPosition
                position?.disclosureWillToggle()
                ChatScrollSignpost.disclosureToggle(nil, self.onToggleUserMessageExpanded) {
                    position?.disclosureDidSettle()
                }
                #else
                withAnimation(.easeOut(duration: 0.16), self.onToggleUserMessageExpanded)
                #endif
            } label: {
                // Grow the tap target, not the visible gap or the bubble's bottom inset.
                HStack(spacing: 2) {
                    Text(String(localized: self.userMessageExpanded ? "Show less" : "Show more"))
                    Image(systemName: self.userMessageExpanded ? "chevron.up" : "chevron.down")
                        .imageScale(.small)
                        .fontWeight(.semibold)
                }
                .font(OpenClawChatTypography.footnote)
                .foregroundStyle(.secondary)
                .padding(EdgeInsets(top: 18, leading: 0, bottom: 10, trailing: 0))
                .contentShape(Rectangle())
                .padding(EdgeInsets(top: -18, leading: 0, bottom: -10, trailing: 0))
            }
            .buttonStyle(.plain)
            .accessibilityValue(String(
                localized: self.userMessageExpanded ? "Expanded" : "Collapsed"))
            .accessibilityIdentifier(
                self.isUser ? "chat-user-message-disclosure-toggle" : "chat-forwarded-message-disclosure-toggle")
        }
    }

    @ViewBuilder
    private var footer: some View {
        #if os(iOS)
        if self.isUser {
            ChatUserMessageStatus(send: self.userBubbleAccessories?.send, queueContinues: self.queueContinues)
        }
        #else
        let usage = self.usagePresentation
        if self.metadata != nil || usage != nil {
            ChatMessageFooter(metadata: self.metadata, usage: usage)
        }
        #endif
    }

    private var shouldRenderBubble: Bool {
        guard !self.message.isToolResult else { return false }
        return !self.primaryText.isEmpty ||
            !self.inlineAttachments.isEmpty ||
            !self.inlineWidgets.isEmpty ||
            self.message.hasRecommendation
    }

    private var toolActivityItems: [ChatToolActivityItem] {
        guard self.displayOptions.contains(.toolActivity) else { return [] }
        return ChatToolActivity.items(message: self.message, liveTools: self.liveToolCalls)
    }

    #if os(macOS)
    private var linkPreviewURL: URL? {
        let role = self.message.role.lowercased()
        guard role == "user" || role == "assistant",
              let url = chatFirstPreviewURL(in: self.primaryText),
              role != "assistant" || !self.sourcePreviews.contains(where: { $0.represents(url) })
        else { return nil }
        return url
    }
    #endif

    private var primaryText: String {
        ChatMessageVisibleText.displayText(
            in: self.message,
            includeThinking: self.displayOptions.contains(.reasoning))
    }

    private var inlineAttachments: [OpenClawChatMessageContent] {
        self.message.content.filter(\.isInlineAttachment)
    }

    private var visibleInlineAttachments: [OpenClawChatMessageContent] {
        var imageCount = 0
        return self.inlineAttachments.filter { attachment in
            guard attachment.mediaKind == .image else { return true }
            defer { imageCount += 1 }
            return imageCount < 4
        }
    }

    private var omittedImageAttachmentCount: Int {
        max(0, self.inlineAttachments.filter { $0.mediaKind == .image }.count - 4)
    }

    private var inlineWidgets: [OpenClawChatCanvasPreview] {
        guard self.message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "assistant"
        else { return [] }
        return self.message.content.compactMap { content in
            guard (content.type ?? "").lowercased() == "canvas",
                  content.preview?.isInlinePreview == true
            else { return nil }
            return content.preview
        }
    }

    private var usagePresentation: ChatMessageUsagePresentation? {
        ChatMessageUsagePresentation.make(
            message: self.message,
            contextWindowTokens: self.contextWindowTokens)
    }

    /// Web user bubble geometry (ui/src/styles/chat/startup-layout.css:309-316): 16pt at
    /// desktop widths, tightened on phone columns where every point of line length counts.
    private var bubblePadding: EdgeInsets {
        if self.style == .onboarding {
            return EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12)
        }
        return self.column.columnWidth < 600
            ? EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14)
            : EdgeInsets(top: 16, leading: 16, bottom: 16, trailing: 16)
    }

    private var bubbleShape: ChatBubbleShape {
        // SwiftUI already mirrors Shape paths in RTL on the supported OS versions.
        self.style == .onboarding
            ? ChatBubbleShape(cornerRadius: ChatUIConstants.onboardingBubbleCorner, hasTail: true)
            : ChatBubbleShape(cornerRadius: ChatUIConstants.bubbleCorner)
    }
}

#if os(iOS)
/// A user's attachments, above the bubble and outside it, aligned to the trailing edge as in the
/// Control UI at phone width: one image at its own preview size, several as square tiles, other
/// files as cards.
extension ChatMessageBubble {
    /// The bubble's text. An attachment-only send from an older build carries its wire fallback,
    /// which the person did not write, so it draws no bubble.
    fileprivate func userBubbleText(_ text: String) -> String {
        OpenClawChatViewModel.isLegacyAttachmentOnlyText(text, in: self.message) ? "" : text
    }

    fileprivate var userAttachmentsToTextSpacing: CGFloat {
        let others = self.visibleInlineAttachments.filter { !AttachmentRow.rendersImage($0) }
        let lastIsCard = others.indices.last.map { index in
            ChatInlineVideoSource(others[index], local: self.sentVideo(in: others, at: index)) == nil
        } ?? false
        let last = lastIsCard ? ChatUIConstants.userBlockSpacing : ChatUIConstants.userMediaToTextSpacing
        return last - ChatUIConstants.userFooterSpacing
    }

    /// Each part lifts on its own with the message's menu: a press on the attachments lifts them, a
    /// press on the bubble lifts the bubble. Without a bubble, the reactions pill hangs on the
    /// attachments instead.
    @ViewBuilder
    fileprivate func userAttachments(hasBubble: Bool) -> some View {
        let shape = ChatBubbleShape(cornerRadius: ChatUIConstants.bubbleCorner)
        let group = self.userAttachmentGroup
        if let accessories = self.userBubbleAccessories {
            if hasBubble {
                group
                    .contentShape(.contextMenuPreview, shape)
                    .modifier(ChatUserBubbleMenu(accessories: accessories))
            } else {
                ChatUserBubbleDecorations(bubble: group, shape: shape, accessories: accessories)
            }
        } else {
            group
        }
    }

    /// A photo still preparing in a message on its way out has no bytes yet; it takes a photo's place.
    private func rendersUserImage(_ att: OpenClawChatMessageContent) -> Bool {
        AttachmentRow.rendersImage(att) || self.userBubbleAccessories?.send != nil && att.mediaKind == .image
    }

    private var userAttachmentGroup: some View {
        let album = ChatMessagePhotoAlbum(self.inlineAttachments)
        let attachments = album == nil ? self.visibleInlineAttachments : self.inlineAttachments
        let images = attachments.filter(self.rendersUserImage)
        let others = attachments.filter { !self.rendersUserImage($0) }
        return VStack(alignment: self.userColumn, spacing: ChatUIConstants.userBlockSpacing) {
            if let album {
                ChatMessagePhotoGrid(album: album)
                    .id(album.pages.map(\.previewID))
                    .id(self.inlineWidgetScope)
                    .opacity(self.userBubbleAccessories?.send?.isPending == true ? ChatUIConstants.pendingOpacity : 1)
                    .overlay {
                        if let send = self.userBubbleAccessories?.send { ChatAttachmentSendOverlay(send: send) }
                    }
            } else if images.count == 1 {
                self.userAttachmentRow(images[0])
            } else if images.count > 1 {
                self.userImageTiles(images)
            }
            ForEach(others.indices, id: \.self) { index in
                let att = others[index]
                let local = self.sentVideo(in: others, at: index)
                let isVideo = ChatInlineVideoSource(att, local: local) != nil
                self.userAttachmentRow(att, localVideo: local)
                    .frame(maxWidth: isVideo ? nil : self.column.bubbleAndMediaMaxWidth, alignment: self.userEdge)
            }
            if album == nil, self.omittedImageAttachmentCount > 0 {
                Text(ChatUIConstants.imagesNotShown(self.omittedImageAttachmentCount))
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func sentVideo(in attachments: [OpenClawChatMessageContent], at index: Int) -> OpenClawPendingAttachment? {
        guard attachments[index].mediaKind == .video else { return nil }
        return self.inlineVideos?.attachment(
            messageKey: self.message.idempotencyKey,
            index: attachments[..<index].filter { $0.mediaKind == .video }.count)
    }

    /// Three tiles to a row, two for two or four images; the last row keeps to the trailing edge.
    /// The rows fit the text bubble's measure, as every attachment above the bubble does.
    private func userImageTiles(_ images: [OpenClawChatMessageContent]) -> some View {
        let gap = ChatColumnLayout.userImageTileGap
        let columns = images.count == 2 || images.count == 4 ? 2 : 3
        let side = self.column.userImageTileSide
        let rows = stride(from: 0, to: images.count, by: columns).map {
            Array(images[$0..<min($0 + columns, images.count)])
        }
        return VStack(alignment: self.userColumn, spacing: gap) {
            ForEach(rows.indices, id: \.self) { row in
                HStack(spacing: gap) {
                    ForEach(rows[row].indices, id: \.self) { index in
                        let photo = rows[row][index]
                        self.userAttachmentRow(photo, tileSide: side)
                            .id(ChatUserImageSource.pageID(photo))
                    }
                }
            }
        }
    }

    private func userAttachmentRow(
        _ att: OpenClawChatMessageContent, tileSide: CGFloat? = nil, localVideo: OpenClawPendingAttachment? = nil)
        -> some View
    {
        let send = self.userBubbleAccessories?.send
        let isImage = self.rendersUserImage(att) || ChatInlineVideoSource(att, local: localVideo) != nil
        return AttachmentRow(
            att: att,
            imageGallery: ChatImageViewerItem.gallery(in: self.visibleInlineAttachments, sentPhotos: true),
            isUser: true,
            textColor: self.textColor,
            playbackAllowed: self.mediaPlaybackAllowed,
            imageTileSide: tileSide,
            messageAttachments: self.visibleInlineAttachments,
            localVideo: localVideo,
            isSending: send != nil)
            .opacity(send?.isPending == true ? ChatUIConstants.pendingOpacity : 1)
            .overlay(alignment: isImage ? .center : .trailing) {
                if let send {
                    ChatAttachmentSendOverlay(send: send)
                        .padding(.trailing, isImage ? 0 : 4)
                }
            }
    }
}
#endif

/// The media leaf: it reads resolver readiness from the Gateway resources, so a health flip
/// updates attachments and not the row that holds them.
private struct AttachmentRow: View {
    @Environment(\.openClawChatDesktopLayout) private var isDesktopLayout
    @Environment(\.openClawChatColumn) private var column
    @Environment(\.openClawChatGateway) private var gateway

    let att: OpenClawChatMessageContent
    let imageGallery: [ChatImageViewerItem]
    let isUser: Bool
    let textColor: Color
    let playbackAllowed: @MainActor @Sendable () -> Bool
    var imageTileSide: CGFloat?
    /// A user message's attachments, so the viewer can load any of its sent photos, not only this one.
    var messageAttachments: [OpenClawChatMessageContent] = []
    #if os(iOS)
    var localVideo: OpenClawPendingAttachment?
    /// The message is on its way out, so a photo without bytes is still preparing.
    var isSending = false
    #endif

    /// Whether a user's attachment draws as an image (a managed artifact, or a sent photo) rather
    /// than a card.
    static func rendersImage(_ att: OpenClawChatMessageContent, sentPhotos: Bool = true) -> Bool {
        #if os(iOS)
        if sentPhotos, ChatUserImageSource.isRenderable(att) { return true }
        #endif
        return att.mediaKind == .image && self.fetchableArtifactId(att) != nil
    }

    var body: some View {
        #if os(iOS)
        if let reason = self.att.attachmentFailureReason {
            ChatResourceTile(name: self.attachmentLabel) {
                Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
            } detail: {
                EmptyView()
            } trailing: {
                Text(reason)
                    .font(OpenClawChatTypography.caption)
                    .lineLimit(1)
                    .layoutPriority(1)
            }
            .truncationMode(.middle)
            .accessibilityElement(children: .combine)
        } else if self.att.mediaKind == .video {
            if let video = ChatInlineVideoSource(att, local: localVideo) {
                ChatInlineVideo(
                    source: video,
                    title: self.attachmentLabel,
                    maxWidth: self.column.bubbleAndMediaMaxWidth,
                    resolverReady: video.local != nil || self.gateway?.isResolverReady() == true,
                    playbackAllowed: self.playbackAllowed,
                    load: {
                        guard let id = video.artifactID else { return nil }
                        return try await self.loadMedia(id, .video, self.att.playback ?? .transcode)
                    }, fallback: { self.videoFileCard })
                    .id(video.local?.id.uuidString ?? video.artifactID)
            } else {
                self.videoFileCard
            }
        } else if self.isUser, self.isSending, self.att.mediaKind == .image,
                  !ChatUserImageSource.isRenderable(self.att)
        {
            // Still preparing: the photo's box, still, until the bytes arrive.
            ChatMediaImageAttachment(
                artifactId: "pending:\(self.att.fileName ?? "")",
                label: String(localized: "Photo"),
                width: nil,
                height: nil,
                tileSide: self.imageTileSide,
                maxWidth: self.column.bubbleAndMediaMaxWidth,
                loadingLabel: String(localized: "Loading photo"),
                resolverReady: false,
                load: { _ in nil })
        } else if self.isUser, let image = ChatUserImageSource(att) {
            ChatMediaImageAttachment(
                artifactId: image.loadID,
                // A sent photo's name is the picker's ("photo-1A2B.jpg"), not something to read aloud.
                label: self.nonEmptyAlt ?? String(localized: "Photo"),
                width: self.att.width,
                height: self.att.height,
                tileSide: self.imageTileSide,
                maxWidth: self.column.bubbleAndMediaMaxWidth,
                memoryAlias: image.memoryAlias,
                loadingLabel: String(localized: "Loading photo"),
                resolverReady: image.local != nil || self.gateway?.isResolverReady() == true,
                gallery: self.imageGallery,
                load: { id in
                    if let local = image.local { return .data(local) }
                    return try await self.loadMedia(id, .image, nil)
                },
                viewerLoad: { [messageAttachments] id in
                    // The viewer pages through the message's photos with this one loader. The bytes
                    // the phone holds are the original; otherwise it asks for the upload as is
                    // (`.native`), not the transcript's thumbnail.
                    let page = messageAttachments.first { ChatUserImageSource.pageID($0) == id }
                    let local = page.flatMap(ChatUserImageSource.init)?
                        .local ?? (id == image.loadID ? image.local : nil)
                    if let local { return .data(local) }
                    return try await self.loadMedia(id, .image, .native)
                })
        } else {
            self.gatewayMedia
        }
        #else
        self.gatewayMedia
        #endif
    }

    #if os(iOS)
    @ViewBuilder private var videoFileCard: some View {
        if let id = Self.fetchableArtifactId(att) {
            ChatFileAttachment(
                artifactId: id,
                label: self.attachmentLabel,
                fileName: self.att.fileName ?? self.attachmentLabel,
                mimeType: self.att.mimeType ?? "",
                resolverReady: self.gateway?.isResolverReady() == true,
                load: { try await self.loadMedia($0, .file, nil) })
        } else {
            self.fallbackRow
        }
    }
    #endif

    @ViewBuilder private func fileRow(artifactID: String?) -> some View {
        #if os(iOS)
        let inbound = self.isUser ? OpenClawChatInboundMedia.canonicalSource(self.att.url) : nil
        let source: ChatDocumentAttachment.Source? = if self.isUser, let bytes = self.att.content?.stringValue {
            .inline(bytes)
        } else {
            (artifactID ?? inbound).map(ChatDocumentAttachment.Source.remote)
        }
        ChatDocumentAttachment(
            name: self.att.fileName?.trimmedNonEmpty ?? self.attachmentLabel,
            mimeType: self.att.mimeType ?? "",
            sizeBytes: self.att.sizeBytes,
            source: source,
            resolverReady: self.gateway?.isResolverReady() == true,
            load: { try await self.loadMedia($0, .file, nil) })
            .id(artifactID ?? inbound ?? self.att.fileName)
        #else
        if let artifactID {
            ChatFileAttachment(
                artifactId: artifactID,
                label: self.attachmentLabel,
                fileName: self.att.fileName ?? self.attachmentLabel,
                mimeType: self.att.mimeType ?? "",
                resolverReady: self.gateway?.isResolverReady() == true,
                load: { try await self.loadMedia($0, .file, nil) })
        } else {
            self.fallbackRow
        }
        #endif
    }

    @ViewBuilder
    private var gatewayMedia: some View {
        if let artifactId = Self.fetchableArtifactId(self.att), let kind = self.att.mediaKind {
            let resolverReady = self.gateway?.isResolverReady() == true
            switch kind {
            case .file:
                self.fileRow(artifactID: artifactId)
            case .image:
                ChatMediaImageAttachment(
                    artifactId: artifactId,
                    label: self.attachmentLabel,
                    width: self.att.width,
                    height: self.att.height,
                    tileSide: self.imageTileSide,
                    maxWidth: self.column.bubbleAndMediaMaxWidth,
                    resolverReady: resolverReady,
                    gallery: self.imageGallery,
                    load: { try await self.loadMedia($0, .image, nil) },
                    viewerLoad: { try await self.loadMedia($0, .image, .native) })
            case .audio:
                // A busy Gateway inspector can omit playback metadata. Let its
                // playback route inspect on demand rather than assume native support.
                ChatMediaAudioAttachment(
                    artifactId: artifactId,
                    label: self.attachmentLabel,
                    durationSeconds: self.att.durationSeconds,
                    resolverReady: resolverReady,
                    playbackAllowed: self.playbackAllowed,
                    load: { try await self.loadMedia($0, .audio, self.att.playback ?? .transcode) })
            case .video:
                #if os(iOS)
                self.videoFileCard
                #else
                ChatMediaVideoAttachment(
                    artifactId: artifactId,
                    label: self.attachmentLabel,
                    width: self.att.width,
                    height: self.att.height,
                    resolverReady: resolverReady,
                    playbackAllowed: self.playbackAllowed,
                    load: { try await self.loadMedia($0, .video, self.att.playback ?? .transcode) })
                #endif
            }
        } else if self.att.mediaKind == .file {
            self.fileRow(artifactID: nil)
        } else {
            self.fallbackRow
        }
    }

    private func loadMedia(
        _ artifactId: String,
        _ kind: OpenClawChatMediaKind,
        _ playback: OpenClawChatPlaybackMode?) async throws -> OpenClawChatLoadedMedia?
    {
        guard let gateway else { return nil }
        return try await gateway.loadMedia(artifactId, kind, playback)
    }

    private var fallbackRow: some View {
        HStack(spacing: 8) {
            OpenClawChatPickerAttachmentMetadata.glyph(
                mimeType: self.att.mimeType ?? "",
                fileName: self.att.fileName ?? "")
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(self.isAudio && self.att.durationSeconds != nil && self.att.url == nil
                    ? String(localized: "Voice note") : self.attachmentLabel)
                    .font(OpenClawChatTypography.footnote)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .foregroundStyle(self.textColor)
                if let reason = self.att.attachmentFailureReason {
                    Text(reason).font(OpenClawChatTypography.caption)
                } else if let sizeBytes = self.att.sizeBytes {
                    Text(ByteCountFormatter.string(fromByteCount: Int64(sizeBytes), countStyle: .file))
                        .font(OpenClawChatTypography.caption)
                        .foregroundStyle(self.textColor.opacity(self.isDesktopLayout ? 0.9 : 0.72))
                }
            }
            if self.isAudio, let durationSeconds = self.att.durationSeconds {
                Text(openClawVoiceNoteDurationLabel(durationSeconds))
                    .font(OpenClawChatTypography.footnote)
                    .foregroundStyle(self.textColor.opacity(self.isDesktopLayout ? 0.9 : 0.72))
            }
            Spacer()
        }
        .padding(10)
        .background(self.fallbackRowSurface)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        // Name and size read as one card.
        .accessibilityElement(children: .combine)
    }

    private var fallbackRowSurface: Color {
        #if os(iOS)
        // A user's cards sit on the canvas above the bubble, in the image placeholder's ink.
        if self.isUser { return OpenClawChatTheme.assistantText.opacity(0.07) }
        #endif
        return self.isUser
            ? Color.white.opacity(self.isDesktopLayout ? 0.04 : 0.2)
            : Color.black.opacity(0.04)
    }

    private var isAudio: Bool {
        self.att.mediaKind == .audio
    }

    private static func fetchableArtifactId(_ att: OpenClawChatMessageContent) -> String? {
        guard let kind = att.mediaKind else { return nil }
        let value = att.artifactId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return !value.isEmpty && kind.acceptsManagedArtifactID(value) ? value : nil
    }

    private var nonEmptyAlt: String? {
        let alt = self.att.alt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return alt.isEmpty ? nil : alt
    }

    private var attachmentLabel: String {
        let values = [self.att.alt, self.att.fileName]
        return values.lazy
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty } ?? String(localized: "Attachment")
    }
}

struct ChatSpeechStatusChip: View {
    let isPreparing: Bool
    let onStop: () -> Void

    var body: some View {
        #if os(iOS)
        let status = self.isPreparing ? String(localized: "Preparing audio") : String(localized: "Speaking")
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: self.isPreparing ? "speaker.wave.2" : "speaker.wave.2.fill")
                if self.isPreparing {
                    Text(status).chatTextShimmer(true)
                } else {
                    Text(status)
                }
            }
            .font(OpenClawChatTypography.callout)
            .foregroundStyle(OpenClawChatTheme.muted)
            .accessibilityHidden(true)
            Button(action: self.onStop) {
                Text(self.isPreparing ? String(localized: "Cancel") : String(localized: "Stop"))
                    .font(OpenClawChatTypography.display(size: 15, weight: .semibold, relativeTo: .subheadline))
                    .foregroundStyle(.primary)
                    .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(status)
            .accessibilityIdentifier("chat-speech-action")
            .padding(.vertical, -10)
        }
        #else
        Button(action: self.onStop) {
            HStack(spacing: 4) {
                Image(systemName: self.isPreparing ? "hourglass" : "speaker.wave.2.fill")
                    .font(.system(size: 10, weight: .semibold))
                if self.isPreparing {
                    Text("Preparing audio…")
                        .font(OpenClawChatTypography.caption)
                } else {
                    Text("Speaking…")
                        .font(OpenClawChatTypography.caption)
                }
            }
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(self.isPreparing
            ? "Preparing audio, tap to cancel"
            : "Speaking, tap to stop")
        .padding(.leading, 8)
        #endif
    }
}

/// Status footer for a user bubble awaiting durable delivery or confirmation.
@MainActor
struct ChatOutboxStatusLabel: View {
    // iOS shows delivery issues under the user message instead.
    #if os(iOS)
    static let isShownUnderMessages = false
    #else
    static let isShownUnderMessages = true
    #endif

    let state: OpenClawChatOutboxMessageState
    var queueMode: OpenClawChatQueueMode?

    var body: some View {
        let presentation = self.presentation
        HStack(spacing: 4) {
            Image(systemName: presentation.iconName)
                .font(.system(size: 10, weight: .semibold))
            if let modeTitle {
                Text(modeTitle)
                    .font(OpenClawChatTypography.caption)
                Text("·")
                    .font(OpenClawChatTypography.caption)
                    .accessibilityHidden(true)
            }
            Text(presentation.title)
                .font(OpenClawChatTypography.caption)
        }
        .foregroundStyle(self.state.isFailed ? AnyShapeStyle(OpenClawChatTheme.danger) : AnyShapeStyle(.secondary))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            Text(presentation.accessibilityText)
                .font(OpenClawChatTypography.caption))
        .accessibilityValue(Text(self.modeTitle ?? LocalizedStringResource("")))
    }

    private var modeTitle: LocalizedStringResource? {
        switch self.queueMode {
        case .steer: "Steer"
        case .followup: LocalizedStringResource("Queue next")
        case nil: nil
        }
    }

    private var presentation: (
        title: LocalizedStringResource,
        iconName: String,
        accessibilityText: LocalizedStringResource)
    {
        switch self.state {
        case .queued:
            ("Queued", "clock", "Queued, waiting to send")
        case .sending:
            ("Sending…", "arrow.up.circle", "Sending")
        case .confirming:
            ("Confirming…", "checkmark.circle", "Sent, waiting for chat history confirmation")
        case let .failed(reason) where reason == OpenClawChatSQLiteTranscriptCache.outboxUnconfirmedError:
            ("Delivery unknown", "questionmark.circle", "Delivery unconfirmed, touch and hold to retry or delete")
        case let .failed(reason):
            if let dropped = ChatDroppedInput(error: reason) {
                (dropped.title, "exclamationmark.circle", dropped.title)
            } else {
                ("Not sent", "exclamationmark.circle", "Not sent, touch and hold to retry or delete")
            }
        }
    }
}

/// Defers action construction until SwiftUI evaluates this body, instead of eagerly assembling actions
/// in every parent-row update. SwiftUI owns when menu content is evaluated.
struct ChatDeferredContent<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        self.content()
    }
}

struct ChatStreamingAssistantText {
    let sourceText: String
    let includesThinking: Bool
    let segments: [AssistantTextSegment]

    init(sourceText: String, includesThinking: Bool) {
        self.sourceText = sourceText
        self.includesThinking = includesThinking
        self.segments = AssistantTextParser.segments(from: sourceText, includeThinking: includesThinking)
    }

    /// Item source is already inside a parsed assistant segment; do not interpret
    /// assistant tags again or discard its inherited reasoning typography.
    init(markdown: String, kind: AssistantTextSegment.Kind) {
        self.sourceText = markdown
        self.includesThinking = kind == .thinking
        self.segments = [AssistantTextSegment(id: 0, kind: kind, text: markdown)]
    }
}

@MainActor
struct ChatStreamingAssistantBubble: View {
    @State private var markdownPreparation = ChatStreamingAssistantTextBody.MarkdownPreparation()
    @Environment(\.openClawAssistantRunContent) private var isRunContent
    @Environment(\.openClawChatDesktopLayout) private var isDesktopLayout
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    let text: ChatStreamingAssistantText
    let markdownVariant: ChatMarkdownVariant
    let showsAssistantAvatar: Bool

    var body: some View {
        // swiftlint:disable:next redundant_discardable_let
        let _ = ChatBehaviorProbe.countBody("live")
        HStack(alignment: .top, spacing: 8) {
            if self.showsAssistantAvatar, !self.isRunContent {
                ChatAssistantAvatar()
                    .padding(.top, 1)
            }

            VStack(alignment: .leading, spacing: 10) {
                ChatStreamingAssistantTextBody(
                    text: self.text,
                    markdownVariant: self.markdownVariant,
                    textColor: self.isDesktopLayout
                        ? OpenClawChatTheme.desktopText(in: self.colorScheme, contrast: self.colorSchemeContrast)
                        : OpenClawChatTheme.assistantText,
                    preparation: self.markdownPreparation)
            }
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusable(false)
            .contentShape(.accessibility, Rectangle())
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat-streaming-assistant-body")
            .assistantSpeakerLabel(avatarHidden: !self.showsAssistantAvatar && !self.isRunContent)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension ChatStreamingAssistantBubble: @MainActor Equatable {
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.text.sourceText == rhs.text.sourceText &&
            lhs.text.includesThinking == rhs.text.includesThinking &&
            lhs.markdownVariant == rhs.markdownVariant &&
            lhs.showsAssistantAvatar == rhs.showsAssistantAvatar
    }
}

extension AssistantTextSegment.Kind {
    var markdownTypography: ChatMarkdownRenderer.Typography {
        switch self {
        case .response: .response
        case .thinking: .thinking
        }
    }
}

#if os(iOS)
extension EnvironmentValues {
    /// Set inside an opened Worked row, which is already the one tap that reveals its reasoning.
    @Entry var openClawChatReasoningInline = false
}

private struct ChatReasoningDisclosure<Content: View>: View {
    let defaultColor: Color
    @ViewBuilder let content: (Color) -> Content
    @Environment(\.openClawChatReasoningInline) private var inline
    private var iconColumn = ChatTranscriptIconColumn()

    init(defaultColor: Color, @ViewBuilder content: @escaping (Color) -> Content) {
        self.defaultColor = defaultColor
        self.content = content
    }

    var body: some View {
        if self.inline {
            self.content(self.defaultColor)
        } else {
            self.disclosure
        }
    }

    private var disclosure: some View {
        DisclosureGroup {
            self.content(Color(uiColor: .secondaryLabel))
                .padding(.leading, self.iconColumn.width + self.iconColumn.spacing)
                .overlay(alignment: .leading) {
                    Capsule()
                        .fill(Color(uiColor: .separator))
                        .frame(width: 2)
                        .frame(width: self.iconColumn.width)
                        .accessibilityHidden(true)
                }
        } label: {
            Text("Reasoning")
        }
        .disclosureGroupStyle(ChatInlineDisclosureStyle(header: .reasoning))
    }
}
#endif

extension AssistantTextSegment {
    static func codeCounts(in text: String, includesThinking: Bool) -> [Kind: Int] {
        guard ChatMarkdownBlock.mayHoldCode(text) else { return [:] }
        return AssistantTextParser.segments(from: text, includeThinking: includesThinking).reduce(into: [:]) {
            $0[$1.kind, default: 0] += ChatMarkdownBlock.codeCount(in: $1.text)
        }
    }
}

extension AssistantTextSegment.Kind {
    @MainActor @ViewBuilder
    fileprivate func render(
        defaultColor: Color,
        isListItem: Bool = false,
        @ViewBuilder content: @escaping (Color) -> some View) -> some View
    {
        #if os(iOS)
        if self == .thinking, !isListItem {
            ChatReasoningDisclosure(defaultColor: defaultColor, content: content)
        } else {
            content(defaultColor)
        }
        #else
        content(defaultColor)
        #endif
    }
}

private struct ChatAssistantTextBody: View {
    let text: String
    let markdownVariant: ChatMarkdownVariant
    let includesThinking: Bool
    let textColor: Color
    #if os(iOS)
    @Environment(\.openClawChatFragmentCodeOffsets) private var offsets
    #endif

    var body: some View {
        let segments = AssistantTextParser.segments(from: self.text, includeThinking: self.includesThinking)
        return VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(segments.enumerated()), id: \.element.id) { entry in
                let segment = entry.element
                segment.kind.render(defaultColor: self.textColor) { color in
                    ChatMarkdownRenderer(
                        text: segment.text,
                        context: .assistant,
                        variant: self.markdownVariant,
                        typography: segment.kind.markdownTypography,
                        textColor: color,
                        isComplete: true)
                        .chatMarkdownFileLinks()
                }
                #if os(iOS)
                .environment(\.openClawChatCodeIsReasoning, segment.kind == .thinking)
                    .environment(
                        \.openClawChatCodeOffset,
                        self.offsets[segment.kind, default: 0] + segments[..<entry.offset]
                            .filter { $0.kind == segment.kind }
                            .reduce(0) { $0 + ChatMarkdownBlock.codeCount(in: $1.text) })
                #endif
            }
        }
    }
}

@MainActor
struct ChatStreamingAssistantTextBody: View {
    private let inputSnapshot: Snapshot
    private let isListItem: Bool
    let markdownVariant: ChatMarkdownVariant
    let textColor: Color

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var snapshot: Snapshot
    @State private var revealState: ChatStreamingRevealState
    @State private var revealLocation: Snapshot.ProseLocation?
    @State private var pendingUntil: TimeInterval?

    init(
        text: ChatStreamingAssistantText,
        markdownVariant: ChatMarkdownVariant,
        textColor: Color,
        preparation: MarkdownPreparation? = nil,
        isListItem: Bool = false)
    {
        self.isListItem = isListItem
        self.markdownVariant = markdownVariant
        self.textColor = textColor

        let now = Date.timeIntervalSinceReferenceDate
        let snapshot = Snapshot(text: text, preparation: preparation)
        // State retains its old value across updates. Reuse this prepared input
        // when applying the delta instead of parsing the same Markdown again.
        self.inputSnapshot = snapshot
        let location = snapshot.lastProseLocation
        let revealState = location.map {
            step(state: ChatStreamingRevealState(), input: snapshot.prose(at: $0).revealInput, now: now)
        } ?? ChatStreamingRevealState()
        self._snapshot = State(initialValue: snapshot)
        self._revealState = State(initialValue: revealState)
        self._revealLocation = State(initialValue: location)
        self._pendingUntil = State(initialValue: revealState.latestDeadline)
    }

    var body: some View {
        self.render()
            .onChange(of: self.inputSnapshot.sourceText) { _, _ in
                self.updateSnapshot()
            }
            .onChange(of: self.inputSnapshot.includesThinking) { _, _ in
                self.updateSnapshot()
            }
            .onChange(of: self.reduceMotion) { _, reduceMotion in
                self.pendingUntil = reduceMotion ? nil : self.futureDeadline()
            }
            .onAppear {
                if self.snapshot.sourceText != self.inputSnapshot.sourceText ||
                    self.snapshot.includesThinking != self.inputSnapshot.includesThinking
                {
                    self.updateSnapshot()
                }
            }
            .task(id: self.pendingUntil) {
                guard let pendingUntil = self.pendingUntil else { return }
                let delay = max(0, pendingUntil - Date.timeIntervalSinceReferenceDate)
                if delay > 0 {
                    try? await Task.sleep(for: .seconds(delay))
                }
                guard !Task.isCancelled, self.pendingUntil == pendingUntil else { return }
                self.pendingUntil = nil
            }
    }

    private func render() -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(self.snapshot.segments.enumerated()), id: \.offset) { entry in
                let segment = entry.element
                let reveal = self.reveal(segmentIndex: entry.offset)
                segment.kind.render(defaultColor: self.textColor, isListItem: self.isListItem) { color in
                    ChatMarkdownRenderer(
                        snapshot: segment.markdown,
                        context: .assistant,
                        variant: self.markdownVariant,
                        typography: segment.kind.markdownTypography,
                        textColor: color,
                        reveal: reveal)
                        .chatMarkdownFileLinks()
                }
                #if os(iOS)
                .transformEnvironment(\.openClawChatCodeIsReasoning) {
                        if !self.isListItem { $0 = segment.kind == .thinking }
                    }
                    .chatCodeOffset(self.snapshot.segments[..<entry.offset]
                        .filter { $0.kind == segment.kind }
                        .reduce(0) { $0 + $1.markdown.blocks.reduce(0) { $0 + $1.codeCount } })
                #endif
            }
        }
    }

    private func reveal(segmentIndex: Int) -> ChatMarkdownProseReveal? {
        guard !self.reduceMotion, self.pendingUntil != nil,
              let location = self.revealLocation,
              location.segmentIndex == segmentIndex
        else { return nil }
        return ChatMarkdownProseReveal(
            blockIndex: location.blockIndex,
            state: self.revealState)
    }

    private func updateSnapshot() {
        let now = Date.timeIntervalSinceReferenceDate
        let nextSnapshot = self.inputSnapshot
        let nextLocation = nextSnapshot.lastProseLocation
        let nextRevealState = nextLocation.map { location in
            step(
                state: location == self.revealLocation ? self.revealState : ChatStreamingRevealState(),
                input: nextSnapshot.prose(at: location).revealInput,
                now: now)
        } ?? ChatStreamingRevealState()

        self.snapshot = nextSnapshot
        self.revealLocation = nextLocation
        self.revealState = nextRevealState
        self.pendingUntil = self.reduceMotion ? nil : self.futureDeadline(now: now, state: nextRevealState)
    }

    private func futureDeadline(
        now: TimeInterval = Date.timeIntervalSinceReferenceDate,
        state: ChatStreamingRevealState? = nil) -> TimeInterval?
    {
        guard let deadline = (state ?? self.revealState).latestDeadline, deadline > now else {
            return nil
        }
        return deadline
    }

    /// Prefixes belong to the mounted live bubble, not to the transcript cache.
    @MainActor
    final class MarkdownPreparation {
        private struct Entry {
            var parser = ChatMarkdownBlockSegmenter.Streaming()
            var renderedPrefix: [ChatMarkdownRenderedBlock] = []
            var kind: AssistantTextSegment.Kind?
        }

        private var entries: [Entry] = []

        func resize(to count: Int) {
            if count < self.entries.count {
                self.entries.removeLast(self.entries.count - count)
            } else {
                self.entries.append(contentsOf: repeatElement(.init(), count: count - self.entries.count))
            }
        }

        func snapshot(for segment: AssistantTextSegment, index: Int) -> ChatMarkdownRenderSnapshot {
            if self.entries[index].kind != segment.kind {
                self.entries[index] = Entry(kind: segment.kind)
            }
            let snapshot = ChatMarkdownRenderSnapshot(
                text: segment.text,
                isComplete: false,
                preparesReveal: true,
                streamingSegments: { markdown in
                    let blocks = self.entries[index].parser.segments(markdown: markdown, isComplete: false)
                    let count = self.entries[index].parser.reusedPrefixCount
                    return (blocks, Array(self.entries[index].renderedPrefix.prefix(count)))
                })
            self.entries[index].renderedPrefix = snapshot.placedImages ? [] : Array(snapshot.blocks.prefix(
                snapshot.lastProseIndex ?? snapshot.blocks.count))
            return snapshot
        }
    }

    @MainActor
    private struct Snapshot {
        struct Segment {
            let kind: AssistantTextSegment.Kind
            let markdown: ChatMarkdownRenderSnapshot
        }

        struct ProseLocation: Equatable {
            let segmentIndex: Int
            let blockIndex: Int
        }

        let segments: [Segment]
        let lastProseLocation: ProseLocation?
        let sourceText: String
        let includesThinking: Bool

        init(text: ChatStreamingAssistantText, preparation: MarkdownPreparation?) {
            preparation?.resize(to: text.segments.count)
            var segments: [Segment] = []
            segments.reserveCapacity(text.segments.count)
            for (index, segment) in text.segments.enumerated() {
                let markdown = preparation?.snapshot(for: segment, index: index) ?? ChatMarkdownRenderSnapshot(
                    text: segment.text,
                    isComplete: false,
                    preparesReveal: true)
                segments.append(Segment(kind: segment.kind, markdown: markdown))
            }
            self.segments = segments
            self.sourceText = text.sourceText
            self.includesThinking = text.includesThinking
            self.lastProseLocation = segments.indices.reversed().compactMap { segmentIndex in
                segments[segmentIndex].markdown.lastProseIndex.map {
                    ProseLocation(segmentIndex: segmentIndex, blockIndex: $0)
                }
            }.first
        }

        func prose(at location: ProseLocation) -> ChatMarkdownProse {
            guard case let .prose(prose) = self.segments[location.segmentIndex]
                .markdown.blocks[location.blockIndex]
            else {
                preconditionFailure("Streaming reveal location must identify prose")
            }
            return prose
        }
    }
}

extension View {
    /// Without an avatar beside it, the reply's own container names the assistant for VoiceOver.
    /// The label is empty where the avatar is shown, so a size-class change keeps the view's identity.
    func assistantSpeakerLabel(avatarHidden: Bool) -> some View {
        self.modifier(ChatAssistantSpeakerLabel(avatarHidden: avatarHidden))
    }
}

/// Reads the assistant's name itself, so a name change relabels the container without re-running it.
private struct ChatAssistantSpeakerLabel: ViewModifier {
    @Environment(\.openClawAssistantIdentity) private var identity
    let avatarHidden: Bool

    func body(content: Content) -> some View {
        content.accessibilityLabel(Text(verbatim: self.avatarHidden ? self.identity.name ?? "" : ""))
    }
}
