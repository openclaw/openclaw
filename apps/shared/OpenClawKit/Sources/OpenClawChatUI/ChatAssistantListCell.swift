import Foundation

/// A native List cell's identity is its content, not the transient run-group
/// ancestry. Trimming an input may change grouping but must not replace surviving rows.
struct ChatAssistantListCell: Identifiable {
    enum ID: Hashable {
        case row(UUID)
        case continuation(UUID, Int, Int)
        case tool(String?, String)
        case live
    }

    private(set) var id: ID
    private(set) var page: ChatReplyPage?
    let group: ChatAssistantRunGroup
    private(set) var position: Int
    private let partIndex: Int
    private(set) var hasLaterAnswer = false
    private(set) var isSettlingAnswer = false

    var part: ChatAssistantRunGroup.Part? {
        self.partIndex < self.group.parts.count ? self.group.parts[self.partIndex] : nil
    }

    var joinsAbove: Bool {
        self.group.runID != nil && self.partIndex > 0
    }

    var joinsBelow: Bool {
        self.group.runID != nil && self.partIndex + 1 < self.group.cellCount
    }

    /// The messages and tool calls the cell shows. An older page can re-identify a surviving cell:
    /// an activity run is named by its first call, and a tool result merges into its call's row.
    /// The reading position finds the cell again by what it still shows.
    var readingMembers: Set<String> {
        guard case let .row(row)? = self.part else { return [] }
        switch row {
        case let .message(message): return Self.readingMembers(of: [message])
        case let .completedWork(work): return Self.readingMembers(of: work.messages)
        default: return ["row:\(row.id)"]
        }
    }

    private static func readingMembers(of messages: [OpenClawChatMessage]) -> Set<String> {
        var members = Set<String>()
        for message in messages {
            members.insert("message:\(message.presentationID)")
            if let call = message.toolCallId { members.insert("call:\(call)") }
            for block in message.content where block.isToolCall || block.isToolResult {
                if let call = block.id { members.insert("call:\(call)") }
            }
        }
        return members
    }

    private static func rowID(_ row: ChatTranscriptRow) -> ID {
        #if os(iOS)
        if case let .completedWork(work) = row, work.isActivityRun, let first = work.messages.first,
           let run = first.workRunID, let call = first.content.first(where: \.isToolCall)?.id
        {
            return .tool(run, call)
        }
        #endif
        return .row(row.id)
    }

    /// One native reader keeps its last flat list. Settling a trailing live group changes only
    /// that group's chrome and actions; an overlapping run or history edit still uses full grouping.
    @MainActor
    final class History {
        private struct Snapshot {
            let owner: ObjectIdentifier
            let target: OpenClawChatSessionTarget
            let generation: UInt64
            var sessionID: String?
            let rows: [ChatTranscriptRow]
            let liveRunID: String?
            let hasLive: Bool
            let search: Bool
            let virtualized: Bool
            let replyLines: [UUID: ChatReplyLine]
            let streamedRun: String?
            let hasLiveText: Bool
            let cells: [ChatAssistantListCell]
        }

        private var last: Snapshot?
        private(set) var revision: UInt64 = 0

        /// The cells last projected, as the List shows them.
        var cells: [ChatAssistantListCell] {
            self.last?.cells ?? []
        }

        func project(
            rows: [ChatTranscriptRow],
            model: OpenClawChatViewModel,
            liveRunID: String?,
            hasLive: Bool,
            search: Bool,
            markdown: ChatCompletedMarkdownCache? = nil,
            replyLines: [UUID: ChatReplyLine] = [:],
            hasLiveText: Bool = false) -> [ChatAssistantListCell]
        {
            let owner = ObjectIdentifier(model), target = model.currentSessionTarget, sessionID = model.sessionId
            let previous = self.last.flatMap {
                $0.owner == owner && $0.target == target && $0.generation == model.sessionGeneration &&
                    $0.search == search && $0.virtualized == (markdown != nil) ? $0 : nil
            }
            let reusable = previous.flatMap { $0.replyLines.keys == replyLines.keys ? $0 : nil }
            if let previous = reusable, previous.sessionID == sessionID || previous.sessionID == nil,
               previous.hasLive == hasLive, previous.hasLiveText == hasLiveText,
               previous.liveRunID == liveRunID, previous.rows == rows
            {
                if previous.sessionID != sessionID { self.last?.sessionID = sessionID }
                return previous.cells
            }
            var next: [ChatAssistantListCell]
            if !hasLive, let previous = reusable, previous.sessionID == sessionID,
               let settled = self.settled(previous, rows: rows)
            {
                next = settled
            } else {
                let groups = ChatAssistantRunGroup.build(
                    rows,
                    liveRunID: liveRunID,
                    hasLiveContent: hasLive,
                    searchActive: search)
                next = ChatAssistantListCell.cells(groups[...])
            }
            let streamedRun = (hasLiveText ? liveRunID : nil) ?? previous?.streamedRun
            if markdown != nil, hasLive, !hasLiveText, let streamedRun {
                ChatAssistantListCell.settleAnswer(in: &next, run: streamedRun)
            }
            #if os(iOS)
            let displayed = markdown.map {
                ChatAssistantListCell.paginate(next, cache: $0, keeping: streamedRun, replyLines: replyLines)
            } ?? next
            #else
            let displayed = next
            #endif
            self.last = Snapshot(
                owner: owner,
                target: target,
                generation: model.sessionGeneration,
                sessionID: sessionID,
                rows: rows,
                liveRunID: liveRunID,
                hasLive: hasLive,
                search: search,
                virtualized: markdown != nil,
                replyLines: replyLines,
                streamedRun: streamedRun,
                hasLiveText: hasLiveText,
                cells: displayed)
            self.revision &+= 1
            return displayed
        }

        private func settled(_ previous: Snapshot, rows: [ChatTranscriptRow]) -> [ChatAssistantListCell]? {
            guard previous.hasLive, let live = previous.cells.last, live.id == .live,
                  rows.count == previous.rows.count || rows.count == previous.rows.count + 1,
                  rows.starts(with: previous.rows) else { return nil }
            let extra = rows.count > previous.rows.count ? rows.last : nil
            if let extra {
                guard case .message = extra, !extra.startsTurn else { return nil }
            }
            var group = live.group
            if group.id == .live {
                // The live group had no matching input. A final for a different run can instead
                // belong to a historical group; don't guess its placement.
                if let extra {
                    let part = ChatAssistantRunGroup.Part.row(extra)
                    guard part.runID == nil || previous.search ||
                        (part.runID == previous.liveRunID && previous.liveRunID != nil) else { return nil }
                    group = ChatAssistantRunGroup(id: .row(extra.id), runID: nil, parts: [part])
                }
            } else {
                group.includesLive = false
                if let extra {
                    let part = ChatAssistantRunGroup.Part.row(extra)
                    guard part.runID == group.runID else { return nil }
                    group.parts.append(part)
                }
                if case let .run(_, _, segment) = group.id, segment > 0, group.answerID == nil { return nil }
            }
            var cells = previous.cells
            cells.removeLast(live.group.parts.count + 1)
            if group.id != .live { ChatAssistantListCell.append(group, to: &cells) }
            return cells
        }
    }

    static func settleAnswer(in cells: inout [Self], run: String) {
        guard let tail = cells.lastIndex(where: { $0.id == .live }),
              cells[tail].group.runID == run, let answer = cells[tail].group.answerID,
              let reply = cells[..<tail].lastIndex(where: { $0.id == .row(answer) })
        else { return }
        cells[tail].isSettlingAnswer = true
        cells[reply].isSettlingAnswer = true
    }

    static func cells(_ groups: ArraySlice<ChatAssistantRunGroup>) -> [Self] {
        var cells: [Self] = []
        var lastAnswers: [String: Int] = [:]
        cells.reserveCapacity(groups.reduce(0) { $0 + $1.cellCount })
        for group in groups {
            if case let .run(run, _, segment) = group.id, segment > 0, group.includesLive || group.answerID != nil {
                lastAnswers[run] = segment
            }
            self.append(group, to: &cells)
        }
        if !lastAnswers.isEmpty {
            for index in cells.indices {
                if case let .run(run, _, segment) = cells[index].group.id, segment < lastAnswers[run, default: 0] {
                    cells[index].hasLaterAnswer = true
                }
            }
        }
        return cells
    }

    #if os(iOS)
    @MainActor
    static func paginate(
        _ cells: [Self],
        cache: ChatCompletedMarkdownCache,
        keeping streamedRun: String? = nil,
        replyLines: [UUID: ChatReplyLine] = [:]) -> [Self]
    {
        var expanded: [Self] = []
        var remaining = 3
        var start = cells.endIndex
        while start > 0, remaining > 0, expanded.count < 8, cells[start - 1].page == nil {
            start -= 1
            let cell = cells[start]
            guard case let .row(.message(message)) = cell.part, message.role == "assistant" else {
                expanded.append(cell)
                continue
            }
            remaining -= 1
            guard case let .row(id) = cell.id, !cell.group.includesLive, message.isCompletedReply,
                  streamedRun == nil || message.workRunID != streamedRun,
                  message.rowDrawsOnlyText(replyLines: replyLines),
                  let pages = ChatReplyPage.pages(message, cache: cache)
            else {
                expanded.append(cell)
                continue
            }
            for page in pages.reversed() {
                var item = cell
                item.page = page
                item.id = page.first ? cell.id : .continuation(id, page.range.lowerBound, page.items?.lowerBound ?? 0)
                expanded.append(item)
            }
        }
        guard expanded.count > cells.count - start else { return cells }
        var result = Array(cells[..<start])
        for var cell in expanded.reversed() {
            cell.position = result.count
            result.append(cell)
        }
        return result
    }
    #endif

    private static func append(_ group: ChatAssistantRunGroup, to cells: inout [Self]) {
        for (index, part) in group.parts.enumerated() {
            let id: ID = switch part {
            case let .row(row): Self.rowID(row)
            case let .tool(tool): .tool(tool.runID, tool.id)
            }
            cells.append(Self(id: id, group: group, position: cells.count, partIndex: index))
        }
        if group.includesLive {
            cells.append(Self(id: .live, group: group, position: cells.count, partIndex: group.parts.count))
        }
    }
}

#if os(iOS)
extension OpenClawChatMessage {
    /// Pages draw a reply's text, menu and time, and its last page everything below the text. A row that also
    /// draws a line above the reply, other content or a view in its place keeps the whole reply in one cell.
    @MainActor
    fileprivate func rowDrawsOnlyText(replyLines: [UUID: ChatReplyLine]) -> Bool {
        replyLines[self.presentationID] == nil && !self.hasForwardedSource &&
            ChatHistoricalTextRowInputs.accepts(self.presentingYouTubeEmbeds(restoredFromCache: false)) &&
            !self.isCatalogTruncated && self.inlinePreviewID == nil && self.createdAutomations == nil
    }
}
#endif

struct ChatReplyPage {
    let snapshot: ChatMarkdownRenderSnapshot
    let range: Range<Int>
    let items: Range<Int>?
    let first: Bool
    let last: Bool

    @MainActor
    static func pages(_ message: OpenClawChatMessage, cache: ChatCompletedMarkdownCache) -> [Self]? {
        let text = ChatMessageVisibleText.displayText(in: message, includeThinking: true)
        guard text.contains("\n") else { return nil }
        let segments = AssistantTextParser.segments(from: text)
        guard segments.count == 1, let segment = segments.first, segment.kind == .response else { return nil }
        let snapshot = ChatMarkdownPreparation().snapshot(
            text: segment.text,
            isComplete: true,
            defaultDisclosureSummary: ChatMarkdownRenderSnapshot.disclosureSummary,
            completed: cache)
        guard snapshot.isComplete, snapshot.images.isEmpty, !snapshot.placedImages,
              !snapshot.blocks.contains(where: \.holdsViewState) else { return nil }
        if snapshot.blocks.count == 1, case let .prose(prose) = snapshot.blocks[0], prose.inlineContent == nil {
            return self.paragraphs(prose.attributed, filePaths: snapshot.filePaths)
        }
        let ranges = ChatReplySlice.split(snapshot.blocks.map { block in
            if case let .list(list) = block { return list.items.count }
            return 0
        })
        guard ranges.count > 1 else { return nil }
        return ranges.enumerated().map { index, part in
            Self(
                snapshot: snapshot,
                range: part.blocks,
                items: part.items,
                first: index == 0,
                last: index == ranges.count - 1)
        }
    }

    @MainActor
    private static func paragraphs(_ text: AttributedString, filePaths: [String]) -> [Self]? {
        let breaks = text.characters.ranges(of: "\n\n")
        let budget = ChatReplySlice.budget
        guard breaks.count >= budget else { return nil }
        var end = text.endIndex
        var blocks = [ChatMarkdownRenderedBlock]()
        for index in stride(from: breaks.count - budget, through: 0, by: -budget) {
            let gap = breaks[index]
            blocks.append(.prose(ChatMarkdownProse(paragraphs: text[gap.upperBound..<end])))
            end = gap.lowerBound
        }
        blocks.append(.prose(ChatMarkdownProse(paragraphs: text[..<end])))
        let snapshot = ChatMarkdownRenderSnapshot(blocks: blocks.reversed(), filePaths: filePaths)
        return snapshot.blocks.indices.map { index in
            Self(
                snapshot: snapshot,
                range: index..<(index + 1),
                items: nil,
                first: index == 0,
                last: index == snapshot.blocks.count - 1)
        }
    }
}

struct ChatReplySlice: Equatable {
    static let budget = 12
    let blocks: Range<Int>
    let items: Range<Int>?

    static func split(_ counts: [Int]) -> [Self] {
        var result = [Self]()
        var end = counts.count
        var cost = 0
        for index in counts.indices.reversed() {
            let weight = max(counts[index], 1)
            if cost > 0, cost + weight > self.budget {
                result.append(Self(blocks: (index + 1)..<end, items: nil))
                end = index + 1
                cost = 0
            }
            if weight > self.budget {
                for hi in stride(from: weight, to: 0, by: -self.budget) {
                    result.append(Self(blocks: index..<(index + 1), items: max(0, hi - self.budget)..<hi))
                }
                end = index
            } else {
                cost += weight
            }
        }
        if end > 0 { result.append(Self(blocks: 0..<end, items: nil)) }
        return result.reversed()
    }
}

extension ChatMarkdownRenderedBlock {
    fileprivate var holdsViewState: Bool {
        switch self {
        case .disclosure: true
        case let .code(code): code.holdsViewState
        case let .list(list): list.holdsViewState
        case let .quote(blocks): blocks.contains(where: \.holdsViewState)
        case .image, .prose, .heading, .math, .table, .thematicBreak: false
        }
    }
}

extension ChatMarkdownList {
    fileprivate var holdsViewState: Bool {
        self.items.contains { item in
            item.content.contains { content in
                switch content {
                case .markdown: false
                case let .code(code): code.holdsViewState
                case let .list(list): list.holdsViewState
                }
            }
        }
    }
}

extension ChatCodeBlock {
    fileprivate var holdsViewState: Bool {
        self.language == "mermaid" || self.preview != nil
    }
}

extension ChatAssistantRunGroup {
    fileprivate var cellCount: Int {
        self.parts.count + (self.includesLive ? 1 : 0)
    }
}
