import OpenClawChatUI
import SwiftUI

private enum SidebarTitleCenter: AlignmentID {
    static func defaultValue(in dimensions: ViewDimensions) -> CGFloat {
        dimensions[VerticalAlignment.center]
    }
}

extension VerticalAlignment {
    static let sidebarTitleCenter = VerticalAlignment(SidebarTitleCenter.self)
}

/// Value equality isolates the session button from unrelated roster changes.
/// Question buttons stay outside this boundary; the approval label is a row input.
/// Actions must use the tapped session and reference or @State-backed state; equality excludes closures.
struct RootSidebarSessionButton: View, Equatable {
    @Environment(NodeAppModel.self) private var appModel
    /// Branded fonts are fixed-size fonts resolved when the body runs, and equality skips the body on a
    /// Dynamic Type change from the parent. Reading the size here re-runs the row when the text size changes.
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let node: ChatSessionSidebarModel.Node
    let isSelected: Bool
    let mainSessionKey: String
    let categories: [String]
    let isConnected: Bool
    var needsApproval: Bool = false
    let open: (OpenClawChatSessionEntry) -> Void
    let performMutation: (String?, @escaping CommandSessionActionsModifier.Mutation) -> Void
    let fork: (OpenClawChatSessionEntry) -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.node == rhs.node && lhs.isSelected == rhs.isSelected &&
            lhs.mainSessionKey == rhs.mainSessionKey && lhs.categories == rhs.categories &&
            lhs.isConnected == rhs.isConnected && lhs.needsApproval == rhs.needsApproval
    }

    /// The phone's second line is what the agent is doing right now, and only while it works: an idle
    /// row is its title alone, and the repository and branch never show. The Mac keeps the shared rule.
    nonisolated static func activityLine(for session: OpenClawChatSessionEntry, isWorking: Bool) -> String? {
        guard isWorking else { return nil }
        return ChatSessionSidebarModel.subtitle(for: session, workSubtitle: nil)
    }

    var body: some View {
        _ = self.dynamicTypeSize
        let session = self.node.session
        let isSelected = self.isSelected
        let mark = SessionRowActivityMark(session: session)
        return Button {
            self.open(session)
        } label: {
            HStack(alignment: .sidebarTitleCenter, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: SessionPresentation.title(session))
                        .font(OpenClawType.subheadMedium)
                        .foregroundStyle(OpenClawSidebarPalette.textStrong)
                        .lineLimit(1)
                        .alignmentGuide(.sidebarTitleCenter) { $0[VerticalAlignment.center] }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let subtitle = Self.activityLine(for: session, isWorking: mark == .working) {
                        Text(verbatim: subtitle)
                            .font(OpenClawType.caption2Medium)
                            .foregroundStyle(OpenClawSidebarPalette.muted)
                            .lineLimit(1)
                    }
                }

                RootSidebarRowIndicators(mark: mark, needsApproval: self.needsApproval)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.horizontal, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(isSelected ? OpenClawSidebarPalette.selection : Color.clear, in: RoundedRectangle(
            cornerRadius: OpenClawProMetric.controlRadius,
            style: .continuous))
        .overlay(alignment: .leading) {
            OpenClawSessionColorStripe(color: session.color)
        }
        .commandSessionActions(
            session: session,
            mainSessionKey: self.mainSessionKey,
            categories: self.categories,
            isEnabled: self.isConnected,
            canArchive: ChatSessionSidebarModel.canArchiveSession(
                session,
                mainSessionKey: self.mainSessionKey),
            canDelete: ChatSessionSidebarModel.canDeleteSession(
                key: session.key,
                mainSessionKey: self.mainSessionKey),
            performMutation: self.performMutation,
            fork: { self.fork(session) },
            preview: {
                AnyView(RootSidebarSessionPreview(session: session, appModel: self.appModel))
            })
        .accessibilityValue(RootSidebar.sessionAccessibilityValue(
            isPinned: session.pinned == true,
            isUnread: session.unread == true,
            isWorking: mark == .working))
    }
}

extension EnvironmentValues {
    @Entry var sessionActivityRingsVisible = true
}

/// All states reserve the same space, with the unread dot and running ring centered in it.
struct SessionRowActivityIndicator: View {
    let mark: SessionRowActivityMark

    var body: some View {
        Color.clear
            .frame(width: 14, height: 14)
            .overlay {
                switch self.mark {
                case .working:
                    SessionRowWorkingRing()
                case .unread:
                    Circle()
                        .fill(OpenClawSidebarPalette.accent)
                        .frame(width: 7, height: 7)
                case .none:
                    EmptyView()
                }
            }
            .accessibilityHidden(true)
    }
}

/// Session lists retain offscreen rows, and the drawer stays mounted behind the chat.
private struct SessionRowWorkingRing: View {
    @Environment(\.sessionActivityRingsVisible) private var ringsVisible
    @State private var inViewport = false

    var body: some View {
        Color.clear
            .frame(width: 12, height: 12)
            .overlay {
                if self.ringsVisible, self.inViewport {
                    OpenClawRingSpinner(lineWidth: 1.5)
                        .foregroundStyle(OpenClawSidebarPalette.muted)
                }
            }
            .onScrollVisibilityChange(threshold: 0.01) { self.inViewport = $0 }
    }
}

struct RootSidebarRowIndicators: View {
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .footnote) private var outlineWidth: CGFloat = 2.0 / 3.0
    let mark: SessionRowActivityMark
    let needsApproval: Bool

    var body: some View {
        HStack(spacing: 6) {
            if self.needsApproval {
                let hand = Image(systemName: "hand.raised.fill")
                    .font(.system(.footnote, weight: .semibold))
                hand
                    .foregroundStyle(OpenClawBrand.sidebarApproval)
                    .background {
                        if self.colorScheme == .light {
                            // The outline defines the fingers without darkening the yellow or widening the row.
                            let width = min(self.outlineWidth, 1)
                            ZStack {
                                hand.offset(x: -width)
                                hand.offset(x: width)
                                hand.offset(y: -width)
                                hand.offset(y: width)
                            }
                            .foregroundStyle(OpenClawBrand.textStrong)
                        }
                    }
                    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                    // One element for the hand and its outline copies.
                    .accessibilityElement(children: .ignore)
                    .accessibilityAddTraits(.isImage)
                    .accessibilityLabel("Needs approval")
            }
            if !self.needsApproval || self.mark != .none {
                SessionRowActivityIndicator(mark: self.mark)
            }
        }
        .fixedSize()
    }
}

private struct RootSidebarSessionPreview: View {
    private enum LoadState {
        case loading
        case ready([OpenClawSessionPreviewItem])
        case unavailable
    }

    let session: OpenClawChatSessionEntry
    let appModel: NodeAppModel
    @State private var state: LoadState = .loading

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(verbatim: SessionPresentation.title(self.session))
                .font(OpenClawType.subheadSemiBold)
                .foregroundStyle(OpenClawBrand.textStrong)
                .lineLimit(2)

            switch self.state {
            case .loading:
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("Loading preview")
            case let .ready(items) where !items.isEmpty:
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    self.snippet(item)
                }
            case .ready:
                self.previewStatus("No messages yet")
            case .unavailable:
                self.previewStatus("Preview unavailable")
            }
        }
        .padding(14)
        .frame(width: 284, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(OpenClawBrand.canvas)
        .task { await self.load() }
    }

    private func previewStatus(_ title: LocalizedStringKey) -> some View {
        Text(title)
            .font(OpenClawType.footnote)
            .foregroundStyle(OpenClawBrand.textSecondary)
    }

    private func snippet(_ item: OpenClawSessionPreviewItem) -> some View {
        let isUser = item.role == "user"
        let text = (try? AttributedString(
            markdown: item.text,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(item.text)
        return Text(text)
            .font(OpenClawType.footnote)
            .foregroundStyle(OpenClawBrand.text)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
            .padding(.horizontal, isUser ? 9 : 0)
            .padding(.vertical, isUser ? 5 : 0)
            .background(isUser ? OpenClawBrand.accent.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 9))
            .padding(isUser ? .leading : .trailing, 22)
            .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    }

    private func load() async {
        let owner = self.appModel.chatViewModelOwnerID
        let gateway = self.appModel.operatorSession
        let target = OpenClawChatSessionTarget.resolve(
            self.session.key,
            selectedAgentID: self.appModel.chatDeliveryAgentId,
            overrideAgentID: self.session.agentId,
            policy: .scopeBareKeysToSelectedAgent)
        guard let gatewayID = self.appModel.chatTranscriptCacheGatewayID,
              let route = await gateway.currentRoute(ifGatewayID: gatewayID)
        else {
            self.state = .unavailable
            return
        }
        do {
            let data = try await gateway.request(
                OpenClawChatGatewayRequests.sessionPreview(sessionKey: target.sessionKey),
                ifCurrentRoute: route)
            let payload = try JSONDecoder().decode(OpenClawSessionsPreviewPayload.self, from: data)
            guard !Task.isCancelled, owner == self.appModel.chatViewModelOwnerID else { return }
            guard let result = payload.previews.first(where: { $0.key == target.sessionKey }),
                  result.status == "ok" || result.status == "empty"
            else {
                self.state = .unavailable
                return
            }
            let messages = result.items.filter {
                ($0.role == "user" || $0.role == "assistant") &&
                    !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
            self.state = result.status == "ok" && messages.isEmpty ? .unavailable : .ready(Array(messages.suffix(2)))
        } catch {
            if !Task.isCancelled { self.state = .unavailable }
        }
    }
}
