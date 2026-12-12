import SwiftUI

enum ChatPeerAuthor: Hashable {
    case person(ChatMessageSender, hue: Int)
    case awaitingViewer(ChatMessageSender)
    case unattributed

    var sender: ChatMessageSender? {
        switch self {
        case let .person(sender, _), let .awaitingViewer(sender): sender
        case .unattributed: nil
        }
    }

    var name: String {
        self.sender?.name ?? String(localized: "Message")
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
/// Space between list cells (iOS): 18 pt when the author changes, 3 pt between one author's
/// messages, and the native spacing everywhere else.
struct ChatRowSpacing {
    private static let half = OpenClawChatView.Layout.messageSpacing / 2
    private static let runFrameInset: CGFloat = 4
    private var tops: [ChatAssistantListCell.ID: CGFloat] = [:]
    private var tightBottoms: Set<ChatAssistantListCell.ID> = []

    init(_ cells: [ChatAssistantListCell], peers: [UUID: ChatPeerPlacement]) {
        func author(_ cell: ChatAssistantListCell) -> String? {
            if cell.group.runID != nil { return "agent" }
            switch cell.part {
            case nil, .tool?: return "agent"
            case let .row(.message(message))?:
                switch message.role.lowercased() {
                case "user":
                    if let placement = peers[message.presentationID] {
                        return placement.author.sender?.key ?? "unattributed"
                    }
                    return "you"
                case "assistant": return "agent"
                default: return nil
                }
            case .row?: return nil
            }
        }
        for (previous, cell) in zip(cells, cells.dropFirst()) where !cell.joinsAbove && !previous.joinsBelow {
            guard let before = author(previous), let after = author(cell) else { continue }
            if before == after, before != "unattributed" {
                if before != "agent" {
                    self.tightBottoms.insert(previous.id)
                    self.tops[cell.id] = 3
                }
                continue
            }
            let frames = (previous.group.runID != nil ? Self.runFrameInset : 0) +
                (cell.group.runID != nil ? Self.runFrameInset : 0)
            self.tops[cell.id] = 18 - Self.half - frames
        }
    }

    func top(_ cell: ChatAssistantListCell) -> CGFloat {
        if cell.joinsAbove { return 0 }
        if cell.group.runID == nil, case let .row(.message(message))? = cell.part,
           message.role == "assistant", message.isForwardedTurnBoundary
        {
            return 0
        }
        return self.tops[cell.id] ?? Self.half
    }

    func bottom(_ cell: ChatAssistantListCell) -> CGFloat {
        cell.joinsBelow || self.tightBottoms.contains(cell.id) ? 0 : Self.half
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
                if placement.showsAuthor, case let .person(sender, hue) = placement.author {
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
            viewerProfileID: model.sessionPresence.viewerProfileID,
            isLocalSend: { model.isLocalChatSend($0) })
        #else
        [:]
        #endif
    }
}
