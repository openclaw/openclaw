import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// The chat header's "more" menu. Its chat items make the same writes as the row menus in the sidebar and on
/// the Sessions screen; the session roster follows them through its session events.
struct ChatActionsMenu: View {
    enum Item: Hashable {
        case newChat
        case share
        case copyLink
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
        offersArchive: Bool,
        canShare: Bool = false,
        canSideChat: Bool = false,
        canCopyLink: Bool = false) -> [[Item]]
    {
        let sections: [[Item]] = [
            (isMainChat ? [] : [.newChat]) + (isSaved && canSideChat ? [.sideChat] : []) +
                (isSaved && canShare ? [.share] : []) + (isSaved && canCopyLink ? [.copyLink] : []),
            isSaved ? [.pin] + (isMainChat || !hasInfoPage ? [.rename] : []) + [.moveToGroup, .hiddenPullRequests] : [],
            !hasInfoPage && hasContextUsage ? [.contextUsage] : [],
            isSaved && offersArchive ? [.archive] : [],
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

    private static let sideChatSymbol = "bubble.left.and.text.bubble.right"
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

    private var canArchive: Bool {
        guard let session else { return false }
        return ChatSessionSidebarModel.canArchiveSession(session, mainSessionKey: self.appModel.mainSessionKey)
    }

    private var sections: [[Item]] {
        let mainKey = self.appModel.mainSessionKey
        let session = self.session
        return Self.sections(
            isMainChat: self.isMainChat,
            isSaved: session != nil,
            hasInfoPage: self.hasInfoPage,
            hasContextUsage: !self.hasInfoPage && self.viewModel?.contextUsage != nil,
            offersArchive: session.map { ChatSessionSidebarModel.offersArchive($0, mainSessionKey: mainKey) }
                ?? false,
            canShare: self.share != nil,
            canSideChat: self.sideChat != nil,
            canCopyLink: session.flatMap(self.appModel.sessionLink) != nil)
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
        let session = self.session
        let state = MenuState(
            sections: sections,
            target: self.viewModel?.currentSessionTarget,
            sessionID: session?.sessionId,
            authority: self.appModel.operatorAuthorityGeneration,
            isDisabled: self.isDisabled,
            canStartNewChat: self.canStartNewChat,
            isPinned: session?.pinned == true,
            canArchive: self.canArchive,
            category: session?.category?.trimmedNonEmpty)
        return ActionMenu(model: self.viewModel, state: state) {
            ForEach(Array(sections.enumerated()), id: \.offset) { _, section in
                Section {
                    ForEach(section, id: \.self) { item in
                        self.view(for: item, state: state)
                    }
                }
            }
        }.equatable()
    }

    private struct MenuState: Equatable {
        let sections: [[Item]]
        let target: OpenClawChatSessionTarget?
        let sessionID: String?
        let authority: UInt64
        let isDisabled: Bool
        let canStartNewChat: Bool
        let isPinned: Bool
        let canArchive: Bool
        let category: String?
    }

    private struct ActionMenu<Rows: View>: View, @MainActor Equatable {
        let model: OpenClawChatViewModel?
        let state: MenuState
        @ViewBuilder let rows: () -> Rows

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.model === rhs.model && lhs.state == rhs.state
        }

        var body: some View {
            Menu { self.rows() } label: {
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
    }

    @ViewBuilder
    private func view(for item: Item, state: MenuState) -> some View {
        switch item {
        case .newChat:
            Button(action: self.newChat) {
                Label("New Chat", systemImage: "plus.bubble")
            }
            .disabled(!state.canStartNewChat)
        case .share:
            Button { self.share?() } label: {
                Label("Share…", systemImage: Self.shareSymbol)
            }
            .disabled(state.isDisabled)
        case .copyLink:
            Button {
                if let session = self.session, self.viewModel?.currentSessionTarget == state.target,
                   session.sessionId == state.sessionID
                {
                    UIPasteboard.general.url = self.appModel.sessionLink(for: session)
                }
            } label: {
                Label("Copy link", systemImage: "link")
            }
            .disabled(state.isDisabled)
        case .sideChat:
            Button { self.sideChat?() } label: {
                Label("Side Chat", systemImage: Self.sideChatSymbol)
            }
            .disabled(state.isDisabled)
        case .pin:
            let isPinned = state.isPinned
            Button {
                if let session = self.session, self.viewModel?.currentSessionTarget == state.target,
                   session.sessionId == state.sessionID, (session.pinned == true) == isPinned
                {
                    self.perform { _ in
                        try await self.appModel.setPersonalSidebarPin(session.key, pinned: !isPinned)
                    }
                }
            } label: {
                Label(
                    isPinned ? String(localized: "Unpin") : String(localized: "Pin"),
                    systemImage: isPinned ? "pin.slash" : "pin")
            }
            .disabled(state.isDisabled)
        case .rename:
            Button {
                self.draftText = self.session?.label?.trimmedNonEmpty
                    ?? self.session?.displayName?.trimmedNonEmpty
                    ?? ""
                self.editor = .rename
            } label: {
                Label("Rename…", systemImage: "pencil")
            }
            .disabled(state.isDisabled)
        case .moveToGroup:
            self.groupMenu(current: state.category).disabled(state.isDisabled)
        case .hiddenPullRequests:
            if let viewModel { ChatPRRestoreMenu(viewModel: viewModel) }
        case .contextUsage:
            if let viewModel {
                Menu {
                    ContextItems(model: viewModel, isDisabled: state.isDisabled)
                } label: {
                    Label("Context usage", systemImage: "gauge.with.dots.needle.33percent")
                }
                .accessibilityIdentifier("chat-context-usage")
            }
        case .archive:
            Button {
                if self.canArchive, let session = self.session, self.viewModel?.currentSessionTarget == state.target,
                   session.sessionId == state.sessionID
                {
                    self.viewModel?.setSessionArchived(session, archived: true)
                }
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
            .disabled(state.isDisabled || !state.canArchive)
        }
    }

    private struct ContextItems: View {
        let model: OpenClawChatViewModel
        let isDisabled: Bool

        var body: some View {
            if let usage = self.model.contextUsage {
                OpenClawChatContextUsageMenuItems(
                    usage: usage,
                    canCompact: !self.isDisabled && self.model.canRequestSessionCompact,
                    onCompact: self.model.requestSessionCompact)
            }
        }
    }

    private struct GroupChoices: View {
        @Environment(NodeAppModel.self) private var appModel
        let model: OpenClawChatViewModel?
        let current: String?
        let select: (String) -> Void

        var body: some View {
            ForEach(self.appModel.sessionGroups.names(for: self.model?.sessions ?? []), id: \.self) { group in
                Button { self.select(group) } label: {
                    Label(group, systemImage: group == self.current ? "checkmark" : "folder")
                }
            }
        }
    }

    private func groupMenu(current: String?) -> some View {
        Menu {
            GroupChoices(model: self.viewModel, current: current) { self.patch(category: .some($0)) }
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
