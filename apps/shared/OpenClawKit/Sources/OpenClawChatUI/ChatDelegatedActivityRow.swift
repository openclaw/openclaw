#if os(iOS)
import SwiftUI
import UIKit

/// The transcript lines for work that came back into the turn: which subagents finished and how,
/// what woke the turn, and the pickup after a handoff. Each reads like a tool row: glyph, words,
/// then status and time right after them in the same neutral tone.
struct ChatDelegatedActivityRow: View {
    let activity: ChatDelegatedActivity
    let viewModel: OpenClawChatViewModel
    @Environment(\.openClawOpenChildChat) private var openChildChat
    @State private var expanded = false
    @State private var showsSubagents = false
    @State private var pendingChild: (key: String, name: String)?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch self.activity.kind {
            case let .completion(entries):
                self.completion(entries)
            case let .wake(source):
                ChatDelegatedLine(
                    icon: source == "exec" ? .asset("squareTerminal") : source == "restart"
                        ? .restart : .asset("bot"),
                    title: Self.wakeTitle(source),
                    detail: self.delay)
                    .padding(.vertical, 3)
            case let .resumed(yieldedAt, resumedAt):
                self.resumed(self.handoffSessions(from: yieldedAt, to: resumedAt))
            }
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: self.$showsSubagents, onDismiss: self.openPendingChild) {
            ChatActivitySheetView(
                viewModel: self.viewModel,
                sheet: .subagents,
                onOpenChild: { key, name in
                    self.pendingChild = (key, name)
                    self.showsSubagents = false
                },
                onHideProgress: {})
                .openClawSheetHeaderEdge()
        }
    }

    // MARK: - Completion

    /// One line per outcome. A lone child is named and opens its chat; several with the same outcome
    /// share a line that opens the Subagents sheet. Only the first line carries the wait.
    @ViewBuilder
    private func completion(_ entries: [ChatSubagentCompletion]) -> some View {
        let groups = Self.outcomeGroups(entries)
        ForEach(Array(groups.enumerated()), id: \.offset) { index, group in
            let status = Self.completionStatus(group.outcome)
            let detail = Self.joined(status, index == 0 ? self.delay : nil)
            let failed = group.outcome == "failed" || group.outcome == "timeout"
            if group.entries.count == 1, let child = group.entries.first {
                let name = self.name(of: child)
                Button { self.open(child.sessionKey, name: name) } label: {
                    ChatDelegatedLine(
                        icon: .avatar(child.sessionKey),
                        title: name,
                        chevron: .zero,
                        detail: detail,
                        marksFailure: failed)
                }
                .accessibilityHint(Text("Opens the subagent’s chat"))
                .accessibilityIdentifier("chat-subagent-completion")
            } else {
                Button { self.showsSubagents = true } label: {
                    ChatDelegatedLine(
                        icon: .asset("bot"),
                        title: String(format: String(localized: "%lld subagents"), group.entries.count),
                        chevron: .zero,
                        detail: detail,
                        marksFailure: failed)
                }
                .accessibilityHint(Text("Opens the subagents"))
                .accessibilityIdentifier("chat-subagent-completion-group")
            }
        }
    }

    private static func outcomeGroups(_ entries: [ChatSubagentCompletion])
        -> [(outcome: String?, entries: [ChatSubagentCompletion])]
    {
        var groups: [(outcome: String?, entries: [ChatSubagentCompletion])] = []
        for entry in entries {
            if let index = groups.firstIndex(where: { $0.outcome == entry.outcome }) {
                groups[index].entries.append(entry)
            } else {
                groups.append((outcome: entry.outcome, entries: [entry]))
            }
        }
        return groups
    }

    /// The Gateway's recorded outcome in words; an outcome it never defined says nothing.
    private static func completionStatus(_ outcome: String?) -> String? {
        switch outcome {
        case nil: String(localized: "Finished")
        case "failed": String(localized: "Failed")
        case "timeout": String(localized: "Timed out")
        case "killed": String(localized: "Stopped")
        case "interrupted": String(localized: "Interrupted")
        default: nil
        }
    }

    // MARK: - Wake

    private static func wakeTitle(_ source: String) -> String {
        switch source {
        case "exec": String(localized: "A background command finished")
        case "restart": String(localized: "The Gateway restarted")
        default: String(localized: "A subagent finished")
        }
    }

    // MARK: - Resumed

    private struct HandoffSession {
        let key: String
        let name: String
        let status: String
        let order: Int
    }

    @ViewBuilder
    private func resumed(_ sessions: [HandoffSession]) -> some View {
        if sessions.isEmpty {
            ChatDelegatedLine(icon: .asset("bot"), title: String(localized: "Resumed"), detail: self.delay)
                .padding(.vertical, 3)
        } else {
            let title = sessions.count == 1 ? String(localized: "Resumed · 1 session") :
                String(format: String(localized: "Resumed · %lld sessions"), sessions.count)
            Button {
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) { self.expanded.toggle() }
            } label: {
                ChatDelegatedLine(
                    icon: .asset("bot"),
                    title: title,
                    chevron: self.expanded ? .degrees(90) : .zero,
                    detail: self.delay)
            }
            .accessibilityValue(self.expanded ? Text("Expanded") : Text("Collapsed"))
            .accessibilityIdentifier("chat-handoff-resume")
            if self.expanded {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(sessions, id: \.key) { session in
                        Button { self.open(session.key, name: session.name) } label: {
                            ChatDelegatedLine(
                                icon: .avatar(session.key),
                                title: session.name,
                                chevron: .zero,
                                detail: session.status)
                        }
                        .accessibilityHint(Text("Opens the subagent’s chat"))
                    }
                }
                .padding(.leading, ChatDelegatedLine.railIndent)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(Color(uiColor: .separator))
                        .frame(width: 1)
                        .padding(.leading, ChatDelegatedLine.railIndent / 2)
                        .accessibilityHidden(true)
                }
            }
        }
    }

    /// The chat's direct subagents whose run overlapped the wait, from the chat's own child query
    /// (web listResumedHandoffSessions). Without both times, or before that query answers, it names none.
    private func handoffSessions(from yieldedAt: Double?, to resumedAt: Double?) -> [HandoffSession] {
        let children = self.viewModel.activityChildren
        guard let yieldedAt, let resumedAt, children.load != .pending else { return [] }
        let overlapping = children.rows.values.filter { row in
            let started = row.startedAt ?? row.createdAt ?? 0
            return started <= resumedAt &&
                (!ChatActivityChild.state(of: row).isFinished || (row.endedAt ?? 0) >= yieldedAt)
        }
        return ChatActivityChild.roster(Array(overlapping)).map { child in
            let row = children.rows[child.key]
            let paused = row?.subagentRunState == "paused" || row?.status == "paused"
            let (status, order): (String, Int) = switch child.state {
            case .waiting where paused: (String(localized: "Paused"), 0)
            case .failed: (String(localized: "Failed"), 1)
            case .timedOut: (String(localized: "Timed out"), 1)
            case .working, .queued, .waiting: (String(localized: "Running"), 2)
            case .stopped: (String(localized: "Stopped"), 3)
            case .done: (String(localized: "Done"), 4)
            }
            return HandoffSession(key: child.key, name: child.name, status: status, order: order * 10000 + child.order)
        }.sorted { $0.order < $1.order }
    }

    // MARK: - Shared

    private var delay: String? {
        guard let elapsed = self.activity.elapsed else { return nil }
        let duration = ChatWorkingDurationFormatter.compact(milliseconds: max(1000, elapsed))
        return String(format: String(localized: "%@ later"), duration)
    }

    private static func joined(_ parts: String?...) -> String? {
        let present = parts.compactMap(\.self)
        return present.isEmpty ? nil : present.joined(separator: " · ")
    }

    private func name(of child: ChatSubagentCompletion) -> String {
        if let label = ChatPayloadDecoding.trimmedNonEmptyString(child.label) { return label }
        if let row = self.viewModel.activityChildren.rows[child.sessionKey] {
            return ChatSessionSidebarModel.displayName(for: row)
        }
        return ChatSessionSidebarModel.displayName(forKey: child.sessionKey)
    }

    private func open(_ key: String, name: String) {
        if let openChildChat {
            openChildChat(key, name)
        } else {
            self.viewModel.switchSession(to: key)
        }
    }

    private func openPendingChild() {
        guard let child = self.pendingChild else { return }
        self.pendingChild = nil
        self.open(child.key, name: child.name)
    }
}

/// One activity line: glyph in the transcript's icon column, the words, an optional chevron,
/// then status and time right after them. Nothing sits at the far edge.
private struct ChatDelegatedLine: View {
    enum Icon {
        case asset(String)
        case restart
        case avatar(String)
    }

    static let railIndent: CGFloat = 20

    let icon: Icon
    let title: String
    var chevron: Angle?
    var detail: String?
    var marksFailure = false
    private var iconColumn = ChatTranscriptIconColumn()
    @ScaledMetric(relativeTo: .body) private var bodySize = OpenClawChatTypography.transcriptBodySize

    init(icon: Icon, title: String, chevron: Angle? = nil, detail: String? = nil, marksFailure: Bool = false) {
        self.icon = icon
        self.title = title
        self.chevron = chevron
        self.detail = detail
        self.marksFailure = marksFailure
    }

    var body: some View {
        let halfCap = OpenClawChatTypography.bodyUIFont.withSize(self.bodySize).capHeight / 2
        HStack(alignment: .firstTextBaseline, spacing: self.iconColumn.spacing) {
            self.glyph
                .frame(width: self.iconColumn.width, height: self.iconColumn.width)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + halfCap }
                .accessibilityHidden(true)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(verbatim: self.title)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let chevron {
                    Image(systemName: "chevron.right")
                        .font(.system(size: self.bodySize * 0.6, weight: .semibold))
                        .rotationEffect(chevron)
                        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + halfCap }
                        .accessibilityHidden(true)
                }
                if let detail {
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        if self.marksFailure {
                            Image(systemName: "exclamationmark.circle")
                                .font(.system(size: self.bodySize * 0.8))
                                .accessibilityHidden(true)
                        }
                        Text(verbatim: detail)
                    }
                    .fixedSize()
                    .layoutPriority(1)
                }
            }
            .font(OpenClawChatTypography.transcriptBody)
        }
        .foregroundStyle(Color(uiColor: .secondaryLabel))
        .frame(maxWidth: .infinity, minHeight: self.chevron == nil ? nil : 44, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var glyph: some View {
        switch self.icon {
        case let .asset(name):
            Image(decorative: name, bundle: .module)
                .renderingMode(.template)
                .resizable()
                .scaledToFit()
        case .restart:
            Image(systemName: "arrow.clockwise")
                .resizable()
                .scaledToFit()
                .fontWeight(.medium)
        case let .avatar(key):
            OpenClawSubagentAvatar(key: key, size: self.iconColumn.width)
        }
    }
}
#endif
