import Foundation
import OpenClawKit
import SwiftUI

/// Someone picked in the composer's "@" list, by profile and by the name inserted for them.
struct ChatMentionPick: Equatable, Sendable {
    let profileID: String
    let name: String
    let start: Int

    var token: String {
        "@" + self.name
    }

    func shifted(by offset: Int) -> Self {
        Self(profileID: self.profileID, name: self.name, start: self.start + offset)
    }

    static func mentions(in text: String, picks: [ChatMentionPick], offset: Int = 0) -> [OpenClawChatHumanMention] {
        guard !picks.isEmpty else { return [] }
        let units = Array(text.utf16)
        var previousEnd = 0
        return picks.compactMap { pick in
            let start = pick.start + offset
            let end = start + pick.token.utf16.count
            let mention = OpenClawChatHumanMention(profileId: pick.profileID, start: start, end: end)
            guard ChatHumanMentions.isValid(mention, in: units, after: previousEnd),
                  units[start..<end].elementsEqual(pick.token.utf16),
                  !self.continuesName(units[end...]) else { return nil }
            previousEnd = end
            return mention
        }
    }

    /// ui/src/lib/chat/human-mentions.ts `updateHumanMentions`: "@Sam" edited into "@Samson" names nobody.
    private static func continuesName(_ rest: ArraySlice<UInt16>) -> Bool {
        guard let next = String(decoding: rest.prefix(2), as: UTF16.self).unicodeScalars.first else { return false }
        return CharacterSet.alphanumerics.contains(next) || next == "_" || next == "-"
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

/// The "@" list above the composer: typing "@" and a name lists the people you can mention;
/// picking one inserts their name at the cursor. Names only: nothing about access shows here.
extension OpenClawChatViewModel {
    /// The draft up to the cursor; nil while text is selected.
    private var inputBeforeCursor: Substring? {
        guard let selection = self.sessionPresence.composerSelection else { return self.input[...] }
        guard selection.length == 0,
              let range = Range(NSRange(location: 0, length: selection.location), in: self.input)
        else { return nil }
        return self.input[range]
    }

    /// The "@query" being typed before the cursor, if any.
    var composerMentionQuery: String? {
        guard self.gatewayHasMultiplePeople, let text = self.inputBeforeCursor,
              let at = text.lastIndex(of: "@"), text[..<at].last?.isWhitespace != false else { return nil }
        let offset = at.utf16Offset(in: self.input)
        guard !self.composerMentionPicks.contains(where: {
            ($0.start..<$0.start + $0.token.utf16.count).contains(offset)
        }) else { return nil }
        let query = text[text.index(after: at)...]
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

    /// Replaces the "@query" with "@Name ", keeps the text after the cursor, and remembers who was picked.
    public func pickMention(_ candidate: OpenClawChatMentionCandidate) {
        guard let query = self.composerMentionQuery, let before = self.inputBeforeCursor else { return }
        let prefix = String(before.dropLast(query.count + 1))
        let rest = self.input[before.endIndex...]
        let pick = ChatMentionPick(
            profileID: candidate.profileId,
            name: candidate.displayName,
            start: prefix.utf16.count)
        let inserted = prefix + pick.token + " "
        let growth = inserted.utf16.count - before.utf16.count
        let picks = self.composerMentionPicks
        self.input = inserted + rest
        self.sessionPresence.composerSelection = NSRange(location: inserted.utf16.count, length: 0)
        self.sessionPresence.mentionPicks = picks.filter { $0.start < pick.start } + [pick] +
            picks.filter { $0.start > pick.start }.map { $0.shifted(by: growth) }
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
            Color.clear.frame(height: 0).task(id: query.map { [self.viewModel.sessionKey, $0] }) {
                self.viewModel.loadMentionCandidates()
            }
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
                            name: ChatHumanMentions.avatarName(candidate.displayName, profileID: candidate.profileId),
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
