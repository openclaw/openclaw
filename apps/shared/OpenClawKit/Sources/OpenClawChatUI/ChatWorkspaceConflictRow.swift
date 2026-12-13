#if os(iOS)
import SwiftUI

struct ChatWorkspaceConflictRow: View {
    let conflict: ChatWorkspaceConflict
    @State private var showsPaths = false
    private var iconColumn = ChatTranscriptIconColumn()

    init(conflict: ChatWorkspaceConflict) {
        self.conflict = conflict
    }

    var body: some View {
        Button { self.showsPaths = true } label: {
            ChatToolRowLabel(disclosure: .zero) {
                HStack(alignment: .firstTextBaseline, spacing: self.iconColumn.spacing) {
                    Image(systemName: "exclamationmark.triangle")
                        .frame(width: self.iconColumn.width)
                        .accessibilityHidden(true)
                    Text(verbatim: Self.title(count: self.conflict.totalCount))
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(Text("Shows the conflicting paths"))
        .accessibilityIdentifier("chat-workspace-conflict")
        .sheet(isPresented: self.$showsPaths) {
            ChatWorkspaceConflictSheet(conflict: self.conflict)
        }
    }

    static func title(count: Int) -> String {
        count == 1 ? String(localized: "Cloud result applied with 1 conflict") :
            String(format: String(localized: "Cloud result applied with %lld conflicts"), count)
    }
}

extension ChatWorkspaceConflictSheet {
    fileprivate static func display(_ path: String) -> String {
        var result = ""
        for scalar in path.unicodeScalars {
            if scalar == "\\" {
                result += "\\\\"
            } else if scalar.value <= 0x1F || (0x7F...0x9F).contains(scalar.value) {
                result += String(format: "\\u{%04x}", scalar.value)
            } else {
                result.unicodeScalars.append(scalar)
            }
        }
        return result
    }
}

private struct ChatWorkspaceConflictSheet: View {
    let conflict: ChatWorkspaceConflict
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let paths = self.conflict.paths.prefix(5)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 8) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(paths.enumerated()), id: \.offset) { index, path in
                                if index > 0 { Divider().padding(.leading, 50) }
                                self.pathRow(path)
                            }
                        }
                        .chatSectionSurface()
                        Text(verbatim: Self.footer(remaining: self.conflict.totalCount - paths.count))
                            .font(OpenClawChatTypography.settingsFootnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 18)
                    }
                    ChatSection("Staged cloud result") {
                        ChatCopyButton(text: self.conflict.stagedResultRef, label: "Copy ref", symbolSize: 15)
                            .padding(.trailing, -14)
                    } content: {
                        Text(verbatim: self.conflict.stagedResultRef)
                            .font(OpenClawChatTypography.mono(size: 14, relativeTo: .footnote))
                            .textSelection(.enabled)
                            .chatReadingText()
                            .chatSectionSurface()
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem(identifier: "chat-workspace-conflict-close") { self.dismiss() }
                ToolbarItem(placement: .principal) { self.header(count: self.conflict.totalCount) }
            }
        }
        .openClawSheetHeaderEdge()
        .tint(.primary)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
        .accessibilityIdentifier("chat-workspace-conflict-sheet")
    }

    private func header(count: Int) -> some View {
        VStack(spacing: 1) {
            Text("Conflicts")
                .font(OpenClawChatTypography.headline)
            Text(verbatim: count == 1 ? String(localized: "1 path") : String(
                format: String(localized: "%lld paths"),
                count))
                .font(OpenClawChatTypography.caption)
                .foregroundStyle(OpenClawChatTheme.muted)
                .monospacedDigit()
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func pathRow(_ path: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: "doc.text")
                .foregroundStyle(.secondary)
                .frame(width: 20)
                .accessibilityHidden(true)
            Text(verbatim: Self.display(path))
                .font(OpenClawChatTypography.mono(size: 14, relativeTo: .footnote))
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 13)
        .frame(minHeight: 44)
    }

    private static let kept = String(
        localized: "Local versions were kept for these paths; other cloud changes were applied.")

    static func footer(remaining: Int) -> String {
        switch remaining {
        case 0: self.kept
        case 1: String(format: String(localized: "+1 more path. %@"), self.kept)
        default: String(format: String(localized: "+%lld more paths. %@"), remaining, self.kept)
        }
    }
}
#endif
