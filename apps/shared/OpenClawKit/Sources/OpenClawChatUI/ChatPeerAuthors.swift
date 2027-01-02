import SwiftUI

enum ChatPeerAuthor: Hashable {
    case person(ChatMessageSender, hue: Int)
    case awaitingViewer(ChatMessageSender)
    case agent(id: String, name: String)
    case unattributed

    var sender: ChatMessageSender? {
        switch self {
        case let .person(sender, _), let .awaitingViewer(sender): sender
        case .agent, .unattributed: nil
        }
    }

    var name: String {
        if case let .agent(_, name) = self { return name }
        return self.sender?.name ?? String(localized: "Message")
    }
}

/// Where a person's message sits in their run of messages: their avatar and name top the run.
struct ChatPeerPlacement: Hashable {
    let author: ChatPeerAuthor
    let showsAuthor: Bool
}

extension EnvironmentValues {
    /// Set on another person's message: its bubble leads and takes their color.
    @Entry var openClawChatPeer: ChatPeerAuthor?
}

enum ChatPeerAuthorship {
    static func placements(
        in rows: [ChatTranscriptRow],
        viewerProfileID: String?,
        agentName: (String) -> String = { $0 },
        isLocalSend: (UUID) -> Bool = { _ in false }) -> [UUID: ChatPeerPlacement]
    {
        let viewerKey = viewerProfileID.map { "profile:\($0)" }
        var previousKey: String?
        var placements: [UUID: ChatPeerPlacement] = [:]
        for row in rows {
            guard case let .message(message) = row, message.role.lowercased() == "user" else {
                previousKey = nil
                continue
            }
            if let id = message.openingAgentID {
                placements[message.presentationID] = ChatPeerPlacement(
                    author: .agent(id: id, name: agentName(id)), showsAuthor: true)
                previousKey = nil
                continue
            }
            let sender = message.chatSender
            guard let sender, let viewerKey else {
                if !isLocalSend(message.id) {
                    let author = sender.map(ChatPeerAuthor.awaitingViewer) ?? .unattributed
                    placements[message.presentationID] = ChatPeerPlacement(author: author, showsAuthor: false)
                }
                previousKey = nil
                continue
            }
            guard sender.key != viewerKey else {
                previousKey = nil
                continue
            }
            let source = message.sourceMetadata
            let seed = ChatPayloadDecoding.trimmedNonEmptyString(source?.senderId)
                ?? source?.senderIdentity?.dictionaryValue?["id"]?.stringValue ?? sender.name
            placements[message.presentationID] = ChatPeerPlacement(
                author: .person(sender, hue: OpenClawChatParticipantColors.hue(for: seed)),
                showsAuthor: previousKey != sender.key)
            previousKey = sender.key
        }
        return placements
    }
}

#if os(iOS)
struct ChatOpeningAgentAvatar: View {
    @Environment(OpenClawChatViewModel.self) private var model: OpenClawChatViewModel?
    let id: String
    let size: CGFloat

    var body: some View {
        if let image = self.model?.agentPresentation?(self.id)?.image {
            ChatAgentAvatar(text: nil, name: nil, tint: nil, size: self.size, image: image)
                .accessibilityHidden(true)
        } else {
            OpenClawSubagentAvatar(key: self.id, size: self.size)
        }
    }
}

/// Space between list cells (iOS): 18 pt when the author changes, 3 pt between one author's
/// messages, and the native spacing everywhere else.
struct ChatRowSpacing {
    private static let half = OpenClawChatView.Layout.messageSpacing / 2
    /// Space above the transcript's first cell.
    static let firstTop = Self.half
    private static let runFrameInset: CGFloat = 4
    private let cells: [ChatAssistantListCell]
    private let peers: [UUID: ChatPeerPlacement]
    private let forwarded: [UUID: ChatForwardedPlacement]

    init(
        _ cells: [ChatAssistantListCell],
        peers: [UUID: ChatPeerPlacement],
        forwarded: [UUID: ChatForwardedPlacement] = [:])
    {
        self.cells = cells
        self.peers = peers
        self.forwarded = forwarded
    }

    private func author(_ cell: ChatAssistantListCell) -> String? {
        if cell.group.runID != nil { return "agent" }
        switch cell.part {
        case nil, .tool?: return "agent"
        case let .row(.message(message))?:
            switch message.role.lowercased() {
            case "user":
                if let placement = self.peers[message.presentationID] {
                    return placement.author.sender?.key ?? "unattributed"
                }
                return "you"
            case "assistant": return "agent"
            default: return nil
            }
        case .row?: return nil
        }
    }

    private func forwarded(_ cell: ChatAssistantListCell) -> ChatForwardedPlacement? {
        guard case let .row(.message(message))? = cell.part else { return nil }
        return self.forwarded[message.presentationID]
    }

    func top(_ cell: ChatAssistantListCell) -> CGFloat {
        if case .row(.sentMessages)? = cell.part { return OpenClawChatView.Layout.messageSpacing + Self.half }
        if cell.joinsAbove { return 0 }
        if self.forwarded(cell)?.showsSource == false { return Self.half }
        if cell.group.runID == nil, case let .row(.message(message))? = cell.part,
           message.role == "assistant", message.isForwardedTurnBoundary
        {
            return cell.position > 0 ? OpenClawChatView.Layout.messageSpacing : 0
        }
        guard cell.position > 0 else { return Self.firstTop }
        let previous = self.cells[cell.position - 1]
        guard let before = self.author(previous), let after = self.author(cell) else { return Self.half }
        if before == after, before != "unattributed" { return before == "agent" ? Self.half : 3 }
        let frames = (previous.group.runID != nil ? Self.runFrameInset : 0) +
            (cell.group.runID != nil ? Self.runFrameInset : 0)
        return 24 - Self.half - frames
    }

    func bottom(_ cell: ChatAssistantListCell) -> CGFloat {
        switch cell.part {
        case .row(.pluginViews)?, .row(.sentMessages)?: return OpenClawChatView.Layout.messageSpacing + Self.half
        default: break
        }
        if cell.joinsBelow { return 0 }
        if self.forwarded(cell) != nil {
            let next = cell.position + 1 < self.cells.count ? self.forwarded(self.cells[cell.position + 1]) : nil
            // Plain replies pad their text; a bubble's own edge needs that room below it instead.
            return next?.showsSource == false ? Self.half : Self.half + 5
        }
        guard cell.position + 1 < self.cells.count,
              let before = self.author(cell), before != "agent", before != "unattributed",
              self.author(self.cells[cell.position + 1]) == before else { return Self.half }
        return 0
    }
}

/// Another person's message: a line with their avatar and name over the first bubble of the run.
/// The bubble keeps to the leading edge, with no avatar column beside it.
struct ChatPeerRow: ViewModifier {
    let placement: ChatPeerPlacement?
    @Environment(\.colorScheme) private var colorScheme
    /// About the height of the name's line, so the avatar sits level with it.
    @ScaledMetric(relativeTo: .footnote) private var avatarSize: CGFloat = 20

    func body(content: Content) -> some View {
        if let placement {
            VStack(alignment: .leading, spacing: 4) {
                if case let .agent(id, name) = placement.author {
                    HStack(spacing: 6) {
                        ChatOpeningAgentAvatar(id: id, size: self.avatarSize)
                        Text(verbatim: name)
                            .font(OpenClawChatTypography.footnoteSemiBold)
                            .foregroundStyle(OpenClawChatTheme.muted)
                            .lineLimit(1)
                    }
                } else if placement.showsAuthor, case let .person(sender, hue) = placement.author {
                    HStack(spacing: 6) {
                        OpenClawChatPersonInitials(
                            name: sender.name,
                            hue: hue,
                            size: self.avatarSize)
                        Text(verbatim: sender.name)
                            .font(OpenClawChatTypography.footnoteSemiBold)
                            .foregroundStyle(OpenClawChatParticipantColors.name(
                                hue: hue,
                                scheme: self.colorScheme))
                            .lineLimit(1)
                            .accessibilityIdentifier("chat-peer-name")
                    }
                    .accessibilityIdentifier("chat-peer-author")
                }
                content.environment(\.openClawChatPeer, placement.author)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            content
        }
    }
}
#endif

extension ChatMessageBubble {
    /// Your messages keep to the trailing edge; another person's lead.
    var userEdge: Alignment {
        self.chatPeer == nil ? .trailing : .leading
    }

    var userColumn: HorizontalAlignment {
        self.chatPeer == nil ? .trailing : .leading
    }
}

extension ChatPeerAuthorship {
    @MainActor
    static func placements(in rows: [ChatTranscriptRow], model: OpenClawChatViewModel) -> [UUID: ChatPeerPlacement] {
        #if os(iOS)
        return self.placements(
            in: rows,
            viewerProfileID: model.transcriptViewerProfileID,
            agentName: model.openingAgentName,
            isLocalSend: { model.isLocalChatSend($0) })
        #else
        [:]
        #endif
    }
}
