import SwiftUI

/// Someone else who wrote in a shared chat, as their messages show them.
struct ChatPeerAuthor: Hashable {
    let key: String
    let name: String
    let hue: Int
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
    /// Messages other people wrote, keyed by row (ui/src/pages/chat/components/chat-message-group-frame.ts:
    /// a peer group has a recorded sender who is not you). Only on a Gateway several people sign in to,
    /// and only once it names you: until then every message stays where it always was.
    static func placements(in rows: [ChatTranscriptRow], viewerProfileID: String?) -> [UUID: ChatPeerPlacement] {
        guard let viewerProfileID else { return [:] }
        let you = "profile:\(viewerProfileID)"
        var authors: [(UUID, ChatPeerAuthor?)] = []
        for row in rows {
            guard case let .message(message) = row, message.role.lowercased() == "user" else {
                authors.append((UUID(), nil))
                continue
            }
            guard let sender = message.chatSender, sender.key != you else {
                authors.append((message.presentationID, nil))
                continue
            }
            let source = message.sourceMetadata
            let seed = ChatPayloadDecoding.trimmedNonEmptyString(source?.senderId)
                ?? source?.senderIdentity?.dictionaryValue?["id"]?.stringValue ?? sender.name
            authors.append((
                message.presentationID,
                ChatPeerAuthor(key: sender.key, name: sender.name, hue: OpenClawChatParticipantColors.hue(for: seed))))
        }
        var placements: [UUID: ChatPeerPlacement] = [:]
        for (index, (id, author)) in authors.enumerated() {
            guard let author else { continue }
            let previous = index > 0 ? authors[index - 1].1 : nil
            placements[id] = ChatPeerPlacement(author: author, showsAuthor: previous?.key != author.key)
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
                case "user": return peers[message.presentationID]?.author.key ?? "you"
                case "assistant": return "agent"
                default: return nil
                }
            case .row?: return nil
            }
        }
        for (previous, cell) in zip(cells, cells.dropFirst()) where !cell.joinsAbove && !previous.joinsBelow {
            guard let before = author(previous), let after = author(cell) else { continue }
            if before == after, before != "agent" {
                self.tightBottoms.insert(previous.id)
                self.tops[cell.id] = 3
                continue
            }
            guard before != after else { continue }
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
                if placement.showsAuthor {
                    HStack(spacing: 6) {
                        OpenClawChatPersonInitials(
                            name: placement.author.name,
                            hue: placement.author.hue,
                            size: self.avatarSize)
                        Text(verbatim: placement.author.name)
                            .font(OpenClawChatTypography.footnoteSemiBold)
                            .foregroundStyle(OpenClawChatParticipantColors.name(
                                hue: placement.author.hue,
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
    /// The chat's peer messages, or none: a Gateway only one person signs in to keeps every message as yours.
    @MainActor
    static func placements(in rows: [ChatTranscriptRow], model: OpenClawChatViewModel) -> [UUID: ChatPeerPlacement] {
        #if os(iOS)
        guard model.gatewayHasMultiplePeople else { return [:] }
        return self.placements(in: rows, viewerProfileID: model.sessionPresence.viewerProfileID)
        #else
        [:]
        #endif
    }
}
