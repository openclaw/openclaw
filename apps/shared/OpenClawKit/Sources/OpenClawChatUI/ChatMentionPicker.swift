import Foundation
import OpenClawKit
import SwiftUI

/// Someone picked in the composer's "@" list, by profile and by the name inserted for them.
struct ChatMentionPick: Equatable, Sendable {
    let profileID: String
    let name: String

    /// UTF-16 spans of each picked "@Name" in the text being sent, in order. A pick whose name was
    /// edited away names nobody; "@Name" typed by hand without a pick stays text.
    static func mentions(in text: String, picks: [ChatMentionPick]) -> [OpenClawChatHumanMention] {
        let units = Array(text.utf16)
        var found: [OpenClawChatHumanMention] = []
        var taken: [Range<Int>] = []
        for pick in picks {
            let token = Array(("@" + pick.name).utf16)
            guard !token.isEmpty, token.count <= units.count else { continue }
            var start = 0
            while start + token.count <= units.count {
                let range = start..<(start + token.count)
                if Array(units[range]) == token, !taken.contains(where: { $0.overlaps(range) }),
                   start == 0 || !Self.isWordUnit(units[start - 1])
                {
                    taken.append(range)
                    found.append(OpenClawChatHumanMention(
                        profileId: pick.profileID,
                        start: range.lowerBound,
                        end: range.upperBound))
                    break
                }
                start += 1
            }
        }
        return found.sorted { $0.start < $1.start }
    }

    private static func isWordUnit(_ unit: UInt16) -> Bool {
        guard let scalar = Unicode.Scalar(unit) else { return true }
        return CharacterSet.alphanumerics.contains(scalar) || "_@.%+-".unicodeScalars.contains(scalar)
    }
}

/// Someone the Gateway lets you mention in this chat (`users.mentionable`).
public struct OpenClawChatMentionCandidate: Identifiable, Equatable, Sendable, Decodable {
    public let profileId: String
    public let displayName: String
    public var id: String {
        self.profileId
    }
}

/// The "@" list above the composer: typing "@" and a name at the end of the message lists the people
/// you can mention; picking one inserts their name. Names only: nothing about access shows here.
extension OpenClawChatViewModel {
    /// The "@query" being typed at the end of the composer, if any.
    var composerMentionQuery: String? {
        guard self.gatewayHasMultiplePeople, let at = self.input.lastIndex(of: "@") else { return nil }
        if at > self.input.startIndex {
            let before = self.input[self.input.index(before: at)]
            guard before.isWhitespace else { return nil }
        }
        let query = self.input[self.input.index(after: at)...]
        guard query.count <= 64, !query.contains(where: \.isNewline), query.split(separator: " ").count <= 1,
              !query.hasSuffix(" ")
        else { return nil }
        return String(query)
    }

    /// Reads who matches the query; the latest query wins.
    func loadMentionCandidates() {
        let presence = self.sessionPresence
        guard let query = self.composerMentionQuery else {
            presence.mentionTask?.cancel()
            if !presence.mentionCandidates.isEmpty { presence.mentionCandidates = [] }
            return
        }
        let session = self.currentSessionSnapshot()
        let transport = self.transport
        presence.mentionTask?.cancel()
        presence.mentionTask = Task { [weak presence] in
            // Typing pauses briefly before the list asks the Gateway.
            try? await Task.sleep(for: .milliseconds(120))
            guard !Task.isCancelled, let lease = await transport.acquireCollaborationRouteLease(),
                  lease.supports("users.mentionable") else { return }
            var params = ["sessionKey": AnyCodable(session.key), "query": AnyCodable(query)]
            if let agentID = session.deliveryAgentID { params["agentId"] = AnyCodable(agentID) }
            struct Result: Decodable { let users: [OpenClawChatMentionCandidate] }
            let request = OpenClawChatGatewayRequest(method: "users.mentionable", params: params, timeoutMs: 10000)
            guard let result = try? await lease.request(request, as: Result.self), !Task.isCancelled else { return }
            presence?.mentionCandidates = result.users.filter { $0.profileId != presence?.viewerProfileID }
        }
    }

    /// Replaces the "@query" with "@Name " and remembers who was picked.
    public func pickMention(_ candidate: OpenClawChatMentionCandidate) {
        guard let query = self.composerMentionQuery else { return }
        self.input = String(self.input.dropLast(query.count + 1)) + "@" + candidate.displayName + " "
        self.sessionPresence.mentionPicks.append(ChatMentionPick(
            profileID: candidate.profileId,
            name: candidate.displayName))
        self.sessionPresence.mentionCandidates = []
    }

    var composerMentionPicks: [ChatMentionPick] {
        self.sessionPresence.mentionPicks
    }
}

#if os(iOS)
/// The list of people to mention, above the composer.
struct ChatMentionPickerList: View {
    let viewModel: OpenClawChatViewModel
    /// How far down the screen the card ends, from the top of the screen.
    @State private var spaceAbove: CGFloat = .infinity
    /// Edges with more people past them; only those fade.
    @State private var hiddenEdges: Edge.Set = []
    /// The height of every row together; rows grow with the text size.
    @State private var contentHeight: CGFloat?

    /// Rows the card shows before it scrolls; the half row says there is more.
    static let visibleRows: CGFloat = 3.5
    private static let verticalPadding: CGFloat = 4
    private static let minimumRowHeight: CGFloat = 44

    /// Three and a half rows, but never more than half of the screen above the composer.
    private func height(rows: Int) -> CGFloat {
        let padding = Self.verticalPadding * 2
        let content = self.contentHeight ?? CGFloat(rows) * Self.minimumRowHeight + padding
        let rowHeight = max(Self.minimumRowHeight, (content - padding) / CGFloat(max(rows, 1)))
        return min(content, rowHeight * Self.visibleRows + padding, self.spaceAbove / 2)
    }

    var body: some View {
        let query = self.viewModel.composerMentionQuery
        // The query can become valid without a keystroke, once the chat knows several people are here.
        // An empty list draws nothing, so the load hangs off a view that is always there.
        ZStack {
            Color.clear.frame(height: 0).task(id: query) { self.viewModel.loadMentionCandidates() }
            self.list(query == nil ? [] : self.viewModel.sessionPresence.mentionCandidates)
        }
    }

    @ViewBuilder
    private func list(_ candidates: [OpenClawChatMentionCandidate]) -> some View {
        if !candidates.isEmpty {
            let shown = Array(candidates.prefix(5))
            ScrollView { self.rows(shown) }
                .scrollBounceBehavior(.basedOnSize)
                .scrollDismissesKeyboard(.never)
                .onScrollGeometryChange(for: Edge.Set.self) { geometry in
                    var edges: Edge.Set = []
                    if geometry.visibleRect.minY > 1 { edges.insert(.top) }
                    if geometry.visibleRect.maxY < geometry.contentSize.height - 1 { edges.insert(.bottom) }
                    return edges
                } action: { _, edges in self.hiddenEdges = edges }
                .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, height in
                    if height > 0 { self.contentHeight = height }
                }
                .onDisappear { self.hiddenEdges = [] }
                .mask { self.fade }
                .frame(height: self.height(rows: shown.count))
                .chatComposerSuggestionSurface()
                .padding(.horizontal, 4)
                .padding(.bottom, 6)
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: {
                    self.spaceAbove = $0
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(Text("People to mention"))
                .accessibilityIdentifier("chat-mention-picker")
        }
    }

    private var fade: some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                .frame(height: self.hiddenEdges.contains(.top) ? 12 : 0)
            Color.black
            LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                .frame(height: self.hiddenEdges.contains(.bottom) ? 16 : 0)
        }
    }

    private func rows(_ candidates: [OpenClawChatMentionCandidate]) -> some View {
        VStack(spacing: 0) {
            ForEach(candidates) { candidate in
                Button { self.viewModel.pickMention(candidate) } label: {
                    HStack(spacing: 10) {
                        OpenClawChatPersonInitials(
                            name: candidate.displayName,
                            hue: OpenClawChatParticipantColors.hue(for: candidate.profileId),
                            size: 28)
                        Text(verbatim: candidate.displayName).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
                    .frame(minHeight: Self.minimumRowHeight)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("chat-mention-\(candidate.profileId)")
            }
        }
        .padding(.vertical, Self.verticalPadding)
    }
}
#endif
