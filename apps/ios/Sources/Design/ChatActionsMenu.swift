import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// The chat header's "more" menu. Its chat items make the same writes as the row menus in the sidebar and on
/// the Sessions screen; the session roster follows them through its session events.
struct ChatActionsMenu: View {
    enum Item: Hashable {
        case newChat
        case share
        case sideChat
        case pin
        case rename
        case moveToGroup
        case hiddenPullRequests
        case contextUsage
        case archive
    }

    /// The menu's sections, in order. A chat the server doesn't have yet (a new chat before its first message)
    /// has nothing to pin, rename, move or archive. Rename and context usage live on the chat's info page when it
    /// has one.
    nonisolated static func sections(
        isMainChat: Bool,
        isSaved: Bool,
        hasInfoPage: Bool,
        hasContextUsage: Bool,
        canArchive: Bool,
        canShare: Bool = false,
        canSideChat: Bool = false) -> [[Item]]
    {
        let sections: [[Item]] = [
            (isMainChat ? [] : [.newChat]) + (isSaved && canSideChat ? [.sideChat] : []) +
                (isSaved && canShare ? [.share] : []),
            isSaved ? [.pin] + (isMainChat || !hasInfoPage ? [.rename] : []) + [.moveToGroup, .hiddenPullRequests] : [],
            !hasInfoPage && hasContextUsage ? [.contextUsage] : [],
            isSaved && canArchive ? [.archive] : [],
        ]
        return sections.filter { !$0.isEmpty }
    }

    /// The side rail shows Side Chat and Share as buttons while they fit, above a menu with everything else.
    /// New Chat has its own button there.
    nonisolated static func railLayout(
        _ sections: [[Item]],
        foldsActions: Bool) -> (buttons: [Item], menu: [[Item]])
    {
        let buttons = foldsActions ? [] : sections.joined().filter { $0 == .sideChat || $0 == .share }
        let menu = sections.map { $0.filter { $0 != .newChat && !buttons.contains($0) } }
        return (buttons, menu.filter { !$0.isEmpty })
    }

    private static let sideChatSymbol = "inset.filled.trailinghalf.rectangle"
    private static let shareSymbol = "person.badge.plus"

    private enum Editor {
        case rename
        case newGroup
    }

    @Environment(NodeAppModel.self) private var appModel
    let viewModel: OpenClawChatViewModel?
    let isMainChat: Bool
    let hasInfoPage: Bool
    let isDisabled: Bool
    let canStartNewChat: Bool
    let showTextSize: () -> Void
    let newChat: () -> Void
    /// Opens the chat's Share sheet; nil where the chat can't be shared.
    var share: (() -> Void)?
    var sideChat: (() -> Void)?
    /// Set while the actions sit in the side rail.
    var sideRail: RootSidebarPresentation?

    @State private var editor: Editor?
    @State private var draftText = ""
    @State private var errorText: String?

    private var session: OpenClawChatSessionEntry? {
        guard let viewModel, !viewModel.isNewChatDraft else { return nil }
        guard let row = viewModel.activeSessionEntry() else { return nil }
        return self.appModel.displayedSidebarPins?.project(row) ?? row
    }

    private var sections: [[Item]] {
        let mainKey = self.appModel.mainSessionKey
        let session = self.session
        return Self.sections(
            isMainChat: self.isMainChat,
            isSaved: session != nil,
            hasInfoPage: self.hasInfoPage,
            hasContextUsage: self.viewModel?.contextUsage != nil,
            canArchive: session.map { ChatSessionSidebarModel.canArchiveSession($0, mainSessionKey: mainKey) }
                ?? false,
            canShare: self.share != nil,
            canSideChat: self.sideChat != nil)
    }

    var body: some View {
        Group {
            if let sideRail {
                self.railGroup(foldsActions: RootSideRail.room(
                    in: sideRail,
                    offersShare: self.share != nil).foldsActions)
            } else {
                self.menu(self.sections).glassEffect(.regular.interactive(), in: Circle())
            }
        }
        .alert(self.editorTitle, isPresented: self.editorBinding) {
            TextField(self.editorPlaceholder, text: self.$draftText)
            Button(self.editor == .rename ? String(localized: "Save") : String(localized: "Create")) {
                self.commitEditor()
            }
            .disabled(self.editor == .newGroup && self.draftText.trimmedNonEmpty == nil)
            Button(String(localized: "Cancel"), role: .cancel) { self.editor = nil }
        }
        .alert(String(localized: "Couldn’t update this chat"), isPresented: self.errorBinding) {
            Button(String(localized: "OK"), role: .cancel) { self.errorText = nil }
        } message: {
            Text(verbatim: self.errorText ?? "")
        }
    }

    @ViewBuilder
    private func railGroup(foldsActions: Bool) -> some View {
        let layout = Self.railLayout(self.sections, foldsActions: foldsActions)
        if !layout.buttons.isEmpty || !layout.menu.isEmpty {
            VStack(spacing: 0) {
                if layout.buttons.contains(.sideChat) {
                    self.railButton("Side Chat", systemImage: Self.sideChatSymbol) { self.sideChat?() }
                }
                if layout.buttons.contains(.share) {
                    self.railButton("Share…", systemImage: Self.shareSymbol) { self.share?() }
                }
                if !layout.menu.isEmpty { self.menu(layout.menu) }
            }
            .glassEffect(.regular.interactive(), in: Capsule())
            .background(SideRailItemSizeAnchor())
        }
    }

    private func railButton(
        _ label: LocalizedStringKey,
        systemImage: String,
        action: @escaping () -> Void) -> some View
    {
        Button(action: action) {
            RootSidebarIcon(systemName: systemImage)
                .frame(width: RootSideRail.controlWidth, height: RootSideRail.controlWidth)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .disabled(self.isDisabled)
        .accessibilityLabel(label)
    }

    private func menu(_ sections: [[Item]]) -> some View {
        Menu {
            Section {
                Button(action: self.showTextSize) {
                    Label {
                        Text("Chat text size")
                            .font(OpenClawType.body)
                    } icon: {
                        Image(systemName: "textformat.size")
                    }
                }
                .accessibilityIdentifier("chat-text-size")
            }
            ForEach(Array(sections.enumerated()), id: \.offset) { _, section in
                Section {
                    ForEach(section, id: \.self) { item in
                        self.view(for: item)
                    }
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(.primary)
                .frame(width: OpenClawProMetric.compactControlSize, height: OpenClawProMetric.compactControlSize)
                .openClawToolbarHitTarget()
                .contentShape(Rectangle())
        }
        .menuIndicator(.hidden)
        .buttonStyle(.plain)
        .tint(.primary)
        .openClawToolbarHitTarget()
        .accessibilityLabel("Chat actions")
    }

    @ViewBuilder
    private func view(for item: Item) -> some View {
        switch item {
        case .newChat:
            Button(action: self.newChat) {
                Label("New Chat", systemImage: "plus.bubble")
            }
            .disabled(!self.canStartNewChat)
        case .share:
            Button { self.share?() } label: {
                Label("Share…", systemImage: Self.shareSymbol)
            }
            .disabled(self.isDisabled)
        case .sideChat:
            Button { self.sideChat?() } label: {
                Label("Side Chat", systemImage: Self.sideChatSymbol)
            }
            .disabled(self.isDisabled)
        case .pin:
            let isPinned = self.session?.pinned == true
            Button {
                if let key = self.session?.key {
                    self.perform { _ in
                        try await self.appModel.setPersonalSidebarPin(key, pinned: !isPinned)
                    }
                }
            } label: {
                Label(
                    isPinned ? String(localized: "Unpin") : String(localized: "Pin"),
                    systemImage: isPinned ? "pin.slash" : "pin")
            }
            .disabled(self.isDisabled)
        case .rename:
            Button {
                self.draftText = self.session?.label?.trimmedNonEmpty
                    ?? self.session?.displayName?.trimmedNonEmpty
                    ?? ""
                self.editor = .rename
            } label: {
                Label("Rename…", systemImage: "pencil")
            }
            .disabled(self.isDisabled)
        case .moveToGroup:
            self.groupMenu.disabled(self.isDisabled)
        case .hiddenPullRequests:
            if let viewModel { ChatPRRestoreMenu(viewModel: viewModel) }
        case .contextUsage:
            if let viewModel, let usage = viewModel.contextUsage {
                Menu {
                    OpenClawChatContextUsageMenuItems(
                        usage: usage,
                        canCompact: viewModel.canRequestSessionCompact,
                        onCompact: viewModel.requestSessionCompact)
                } label: {
                    Label("Context usage", systemImage: "gauge.with.dots.needle.33percent")
                }
                .accessibilityIdentifier("chat-context-usage")
            }
        case .archive:
            Button {
                if let session = self.session {
                    self.viewModel?.setSessionArchived(session, archived: true)
                }
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
            .disabled(self.isDisabled)
        }
    }

    private var groupMenu: some View {
        let current = self.session?.category?.trimmedNonEmpty
        return Menu {
            ForEach(self.appModel.sessionGroups.names(for: self.viewModel?.sessions ?? []), id: \.self) { group in
                Button {
                    self.patch(category: .some(group))
                } label: {
                    Label(group, systemImage: group == current ? "checkmark" : "folder")
                }
            }
            Button {
                self.draftText = ""
                self.editor = .newGroup
            } label: {
                Label("New Group…", systemImage: "folder.badge.plus")
            }
            if current != nil {
                Button {
                    self.patch(category: .some(nil))
                } label: {
                    Label("Remove from Group", systemImage: "folder.badge.minus")
                }
            }
        } label: {
            Label("Move to Group", systemImage: "folder")
        }
    }

    private func patch(label: String?? = nil, category: String?? = nil) {
        guard let session = self.session else { return }
        self.perform { transport in
            try await transport.patchSession(
                key: session.key,
                expectedSessionID: nil,
                label: label,
                category: category,
                color: nil,
                pinned: nil,
                archived: nil,
                unread: nil)
        }
    }

    private func perform(
        _ operation: @escaping (any OpenClawChatTransport) async throws -> Void)
    {
        Task {
            do {
                try await operation(self.appModel.makeChatTransport())
                self.viewModel?.refreshSessions()
            } catch {
                self.errorText = error.localizedDescription
            }
        }
    }

    private func commitEditor() {
        let value = self.draftText.trimmedNonEmpty
        switch self.editor {
        case .rename:
            self.patch(label: .some(value))
        case .newGroup:
            if let value {
                // As in the row menus: a group created here joins the stored list.
                SessionGroupStore.remember(value)
                self.patch(category: .some(value))
            }
        case nil:
            break
        }
        self.editor = nil
    }

    private var editorTitle: String {
        self.editor == .newGroup ? String(localized: "New Group") : String(localized: "Rename chat")
    }

    private var editorPlaceholder: String {
        self.editor == .newGroup ? String(localized: "Group name") : String(localized: "Chat name")
    }

    private var editorBinding: Binding<Bool> {
        Binding(get: { self.editor != nil }, set: { if !$0 { self.editor = nil } })
    }

    private var errorBinding: Binding<Bool> {
        Binding(get: { self.errorText != nil }, set: { if !$0 { self.errorText = nil } })
    }
}
