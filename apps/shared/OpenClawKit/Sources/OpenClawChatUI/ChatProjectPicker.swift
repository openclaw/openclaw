import SwiftUI

enum ChatProjectSheet: Identifiable {
    case projects, branches

    var id: Self {
        self
    }
}

#if os(iOS)
import OpenClawKit

struct ChatProjectPicker: View {
    let viewModel: OpenClawChatViewModel
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.openClawChatColumn) private var column
    @State private var projects: [ChatProject]?
    @State private var options: ChatProject?
    @State private var loadError: String?
    @Binding var sheet: ChatProjectSheet?
    @State private var menuOpen = false

    var body: some View {
        Group {
            if self.projects?.isEmpty == true, self.viewModel.healthOK, self.viewModel.selectedProject == nil {
                EmptyView()
            } else if self.typeSize.isAccessibilitySize {
                ScrollView(.horizontal, showsIndicators: false) { self.row(icons: false) }
            } else {
                ViewThatFits(in: .horizontal) {
                    self.row(icons: true)
                    self.row(icons: false)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .buttonStyle(.plain)
        .disabled(!self.viewModel.canPickProject)
        .task(id: self.viewModel.healthOK) { await self.loadProjects() }
        .onDisappear { self.sheet = nil }
        .sheet(item: self.$sheet) { page in
            ChatProjectList(
                viewModel: self.viewModel,
                projects: self.projects,
                branches: page == .branches ? self.options?.branches : nil,
                reload: self.loadProjects,
                back: { self.menuOpen = true },
                loadError: self.$loadError,
                options: self.$options)
        }
    }

    private func loadProjects() async {
        self.loadError = nil
        let projects: [ChatProject]
        do {
            projects = try await self.viewModel.chatProjects()
        } catch {
            if !Task.isCancelled { self.loadError = String(localized: "Couldn’t load projects.") }
            return
        }
        guard !Task.isCancelled else { return }
        self.projects = projects
        guard let id = self.viewModel.selectedProject?.id, self.options?.id != id,
              let project = projects.first(where: { $0.id == id }) else { return }
        do {
            let options = try await self.viewModel.checkoutOptions(for: project)
            guard !Task.isCancelled, self.viewModel.selectedProject?.id == id, self.options?.id != id else { return }
            self.options = options
        } catch {
            if !Task.isCancelled { self.loadError = String(localized: "Couldn’t load checkout options.") }
        }
    }

    private func row(icons: Bool) -> some View {
        let selection = self.viewModel.selectedProject
        return HStack(spacing: ChatActivityPillMetrics.spacing) {
            Button { self.sheet = .projects } label: {
                ChatProjectPill(
                    symbol: "folder",
                    title: selection?.name ?? String(localized: "Choose project"),
                    projectIcon: selection.map { ChatProjectIcon(viewModel: self.viewModel, id: $0.id, size: 16) },
                    minimumTitleWidth: icons ? nil : 80,
                    maximumTitleWidth: self.typeSize.isAccessibilitySize ? self.column.columnWidth * 0.35 : nil)
            }
            .padding(.vertical, ChatActivityPillMetrics.hitOutset)
            .contentShape(Rectangle())
            .accessibilityLabel("Choose project")
            .accessibilityValue(Text(verbatim: selection?.name ?? String(localized: "Agent workspace")))
            .accessibilityIdentifier("chat-project-picker")
            if let selection {
                if let options = self.options, options.id == selection.id, options.isFolder {
                    ChatProjectPill(
                        symbol: icons ? "folder" : nil,
                        title: String(localized: "Project folder"),
                        interactive: false)
                        .allowsHitTesting(false)
                        .accessibilityIdentifier("chat-project-folder")
                        .layoutPriority(1)
                } else {
                    self.checkoutMenu(selection, icons: icons)
                        .layoutPriority(1)
                }
            }
        }
    }

    private func checkoutMenu(_ selection: ChatProjectDestination, icons: Bool) -> some View {
        let symbol = selection.worktree ? "arrow.triangle.branch" : "rectangle.stack"
        return Button { self.menuOpen = true } label: {
            ChatProjectPill(
                symbol: icons ? symbol : nil,
                title: selection.worktree ? String(localized: "Worktree") : String(localized: "Checkout"),
                branch: selection.branch,
                worktree: selection.worktree)
                .frame(maxWidth: self.typeSize.isAccessibilitySize ? self.column.columnWidth : nil)
        }
        .padding(.vertical, ChatActivityPillMetrics.hitOutset)
        .contentShape(Rectangle())
        .popover(isPresented: self.$menuOpen, arrowEdge: .bottom) {
            if let project = self.options, project.id == selection.id {
                self.checkoutChoices(project, selection: selection)
                    .presentationCompactAdaptation(.popover)
            }
        }
        .disabled(self.options?.id != selection.id)
        .accessibilityIdentifier("chat-project-checkout")
    }

    private func checkoutChoices(_ project: ChatProject, selection: ChatProjectDestination) -> some View {
        VStack(spacing: 0) {
            ForEach([false, true], id: \.self) { worktree in
                Button {
                    if worktree != selection.worktree {
                        self.viewModel.chooseProject(project.destination(worktree: worktree))
                    }
                    self.menuOpen = false
                } label: {
                    projectRow(
                        worktree ? String(localized: "New worktree") : String(localized: "Current checkout"),
                        symbol: worktree ? "arrow.triangle.branch" : "rectangle.stack",
                        detail: worktree ? (selection.worktree ? nil : project.defaultBranch.map {
                            String(format: String(localized: "From %@"), $0)
                        }) : project.head,
                        checked: worktree == selection.worktree)
                }
                .disabled(worktree ? !project.worktree : !project.current)
                .accessibilityIdentifier(worktree ? "chat-project-worktree" : "chat-project-current")
            }
            if selection.worktree, !project.branches.isEmpty {
                Divider().padding(.horizontal, 16)
                Button {
                    self.menuOpen = false
                    self.sheet = .branches
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "arrow.triangle.branch").frame(width: 19).accessibilityHidden(true)
                        Text("From").foregroundStyle(Color.primary)
                        Spacer(minLength: 0)
                        if let branch = selection.branch { Text(verbatim: branch).lineLimit(1).truncationMode(.head) }
                        Image(systemName: "chevron.right").imageScale(.small).accessibilityHidden(true)
                    }
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 52)
                    .contentShape(Rectangle())
                }
                .accessibilityIdentifier("chat-project-from")
            }
        }
        .padding(.vertical, 6)
        .frame(width: 280)
        .font(OpenClawChatTypography.body(size: 16, weight: .regular, relativeTo: .body))
        .buttonStyle(.plain)
    }
}

private struct ChatProjectIcon: View {
    let viewModel: OpenClawChatViewModel
    let id: String
    let size: CGFloat
    var inList = false
    @State private var visible = false
    @State private var icon: (request: Request, image: CGImage)?

    private struct Request: Equatable {
        let owner: ObjectIdentifier
        let profile: String?
        let connection: UInt64
        let id: String
    }

    var body: some View {
        let online = self.viewModel.healthOK && !self.viewModel.isTransportDetached &&
            self.viewModel.statusStrip.current?.scope != .app
        let request = online ? Request(
            owner: ObjectIdentifier(self.viewModel),
            profile: self.viewModel.displayProfileID(),
            connection: self.viewModel.transportRecoveryCount,
            id: self.id) : nil
        Group {
            if let icon, icon.request == request {
                Image(decorative: icon.image, scale: 1).resizable().scaledToFit()
            } else {
                Image(systemName: "folder").resizable().scaledToFit()
            }
        }
        .frame(width: self.size, height: self.size)
        .accessibilityHidden(true)
        .onScrollVisibilityChange(threshold: 0.01) { self.visible = $0 }
        .task(id: self.inList && !self.visible ? nil : request) {
            guard !self.inList || self.visible, let request, self.icon?.request != request,
                  let image = await self.viewModel.transport.loadProjectIcon(id: self.id), !Task.isCancelled
            else { return }
            self.icon = (request, image)
        }
    }
}

private struct ChatProjectPill: View {
    let symbol: String?
    let title: String
    var projectIcon: ChatProjectIcon?
    var minimumTitleWidth: CGFloat?
    var maximumTitleWidth: CGFloat?
    var branch: String?
    var worktree = false
    var interactive = true
    @ScaledMetric(relativeTo: .subheadline) private var height = ChatActivityPillMetrics.height

    var body: some View {
        HStack(spacing: ChatActivityPillMetrics.spacing) {
            if let projectIcon {
                projectIcon
            } else if let symbol {
                Image(systemName: symbol).accessibilityHidden(true)
            }
            Text(verbatim: self.title)
                .foregroundStyle(OpenClawChatTheme.assistantText)
                .frame(minWidth: self.minimumTitleWidth, maxWidth: self.maximumTitleWidth)
                .layoutPriority(self.branch == nil ? 0 : 1)
            if let branch {
                HStack(spacing: 4) {
                    Text(verbatim: self.worktree ? String(localized: "· from") : "·").fixedSize()
                    Text(verbatim: branch).truncationMode(.head)
                }
                .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
            }
            if self.interactive {
                Image(systemName: "chevron.down")
                    .font(OpenClawChatTypography.body(size: 11, weight: .semibold, relativeTo: .caption2))
                    .accessibilityHidden(true)
            }
        }
        .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
        .foregroundStyle(OpenClawChatTheme.muted)
        .lineLimit(1)
        .padding(.horizontal, 14)
        .frame(minHeight: max(ChatActivityPillMetrics.minimumHeight, self.height))
        .modifier(ChatActivityPillSurface())
    }
}

private struct ChatProjectList: View {
    let viewModel: OpenClawChatViewModel
    let projects: [ChatProject]?
    let branches: [String]?
    let reload: () async -> Void
    let back: () -> Void
    @Binding var loadError: String?
    @Binding var options: ChatProject?
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var pending: ChatProject?

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var typeSize

    private var isProject: Bool {
        self.branches == nil
    }

    private var offline: Bool {
        self.viewModel.statusStrip.current?.scope == .app || !self.viewModel.healthOK
    }

    private var short: Bool {
        self.isProject && (self.projects?.count ?? 0) < 2
    }

    private var title: String {
        self.isProject ? String(localized: "Choose project") : String(localized: "From")
    }

    private var searchPrompt: String {
        self.isProject ? String(localized: "Search projects") : String(localized: "Search branches")
    }

    private var term: String {
        self.query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        let branches = self.branches?.filter(self.matches)
        let projects = self.projects?.filter { self.matches($0.name) || self.matches($0.repository ?? "") }
        let workspace = String(localized: "Agent workspace")
        let showWorkspace = self.matches(workspace)
        return VStack(spacing: 0) {
            self.header
            if self.isProject, self.projects?.isEmpty == false, let error = self.loadError {
                Text(verbatim: error).padding()
            }
            if branches?.isEmpty == true {
                self.empty("magnifyingglass", String(localized: "No matching branches"))
                    .frame(maxHeight: .infinity)
            } else if self.isProject, self.projects?.isEmpty == false, !showWorkspace, projects?.isEmpty == true {
                self.empty("magnifyingglass", String(localized: "No local projects match"))
                    .frame(maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        if let branches {
                            self.branchRows(branches)
                        } else {
                            self.projectRows(projects, workspace: showWorkspace ? workspace : nil)
                        }
                    }
                    .disabled(self.pending != nil || !self.viewModel.canPickProject)
                    .padding(.bottom, 16)
                }
                .scrollDismissesKeyboard(.interactively)
                .id(self.term)
            }
        }
        .modifier(ChatSafeAreaBar(edge: .bottom) {
            if !self.short { self.searchField }
        })
        .padding(.horizontal, 10)
        .font(OpenClawChatTypography.body)
        .tracking(-0.3)
        .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
        .buttonStyle(.plain)
        .presentationBackground(Color(uiColor: OpenClawIOSBrand.canvas))
        .presentationCornerRadius(44)
        .presentationDragIndicator(.visible)
        .presentationDetents(self.typeSize.isAccessibilitySize ? [.large] : [
            .fraction(self.isProject ? (self.short ? 0.63 : 0.965) : 0.765), .large,
        ])
        .task(id: self.pending?.id) {
            if let project = self.pending { await self.select(project) }
        }
    }

    private var header: some View {
        VStack(spacing: 0) {
            ZStack {
                Text(verbatim: self.title)
                    .font(OpenClawChatTypography.display(size: 19, weight: .bold, relativeTo: .headline))
                    .padding(.horizontal, 48)
                    .accessibilityAddTraits(.isHeader)
                Button {
                    self.dismiss()
                    if !self.isProject { self.back() }
                } label: {
                    Image(systemName: self.isProject ? "xmark" : "chevron.left")
                        .font(OpenClawChatTypography.body(size: 18, weight: .semibold, relativeTo: .body))
                        .frame(width: 44, height: 44)
                        .modifier(ChatActivityPillSurface())
                }
                .accessibilityLabel(self.isProject ? String(localized: "Close") : String(localized: "Back"))
                .accessibilityIdentifier("chat-project-close")
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.top, 20)
            .padding(.bottom, 13)
            if self.offline {
                Label {
                    if !self.isProject {
                        Text("Offline · Saved branches")
                    } else if self.projects?.isEmpty == false {
                        Text("Offline · Saved projects")
                    } else {
                        Text("Offline")
                    }
                } icon: { Image(systemName: "wifi.slash") }
                    .font(OpenClawChatTypography.body(size: 14, weight: .regular, relativeTo: .footnote))
                    .foregroundStyle(OpenClawChatTheme.muted)
                    .padding(.bottom, 14)
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").accessibilityHidden(true)
            TextField(
                "",
                text: self.$query,
                prompt: Text(verbatim: self.searchPrompt)
                    .font(OpenClawChatTypography.body)
                    .foregroundStyle(OpenClawChatTheme.muted))
                .font(OpenClawChatTypography.body)
                .accessibilityLabel(self.searchPrompt)
                .accessibilityIdentifier("chat-project-search")
                .foregroundStyle(Color.primary)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
            if !self.query.isEmpty {
                Button { self.query = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Clear search")
            }
        }
        .foregroundStyle(OpenClawChatTheme.muted)
        .padding(.leading, 16)
        .padding(.trailing, 4)
        .frame(minHeight: 50)
        .modifier(ChatActivityPillSurface())
        .padding(.horizontal, 6)
        .padding(.vertical, 8)
    }

    private func branchRows(_ branches: [String]) -> some View {
        self.group {
            ForEach(branches, id: \.self) { branch in
                Button {
                    guard let project = self.options else { return }
                    self.viewModel.chooseProject(project.destination(worktree: true, branch: branch))
                    self.dismiss()
                } label: {
                    projectRow(
                        branch,
                        symbol: "arrow.triangle.branch",
                        detail: branch == self.options?.defaultBranch ? String(localized: "Default") : nil,
                        checked: self.viewModel.selectedProject?.branch == branch)
                }
                .accessibilityIdentifier("chat-project-branch-\(branch)")
                if branch != branches.last { Divider().padding(.leading, 47) }
            }
        }
    }

    @ViewBuilder
    private func projectRows(_ projects: [ChatProject]?, workspace: String?) -> some View {
        if let workspace {
            self.group {
                Button {
                    self.viewModel.chooseProject(nil)
                    self.options = nil
                    self.dismiss()
                } label: {
                    projectRow(
                        workspace,
                        symbol: "house",
                        checked: self.viewModel.selectedProject == nil)
                }
                .accessibilityIdentifier("chat-project-workspace")
            }
        }
        if self.projects?.isEmpty == false {
            if let projects, !projects.isEmpty { self.projectGroup(projects) }
        } else if self.offline {
            self.empty("wifi.slash", String(localized: "No saved projects"))
        } else if let error = self.loadError {
            self.empty("exclamationmark.circle", error)
            Button("Try again") { Task { await self.reload() } }.frame(maxWidth: .infinity)
        } else if self.projects == nil {
            ProgressView("Loading projects…").frame(maxWidth: .infinity, minHeight: 150)
        }
    }

    private func projectGroup(_ projects: [ChatProject]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Local projects")
                .font(OpenClawChatTypography.body(size: 14, weight: .semibold, relativeTo: .footnote))
                .foregroundStyle(OpenClawChatTheme.muted)
                .padding(.init(top: 23, leading: 15, bottom: 8, trailing: 15))
                .accessibilityAddTraits(.isHeader)
            self.group {
                ForEach(projects) { project in
                    Button { self.pending = project } label: {
                        projectRow(
                            project.name,
                            symbol: "folder",
                            projectIcon: ChatProjectIcon(
                                viewModel: self.viewModel,
                                id: project.id,
                                size: 22,
                                inList: true),
                            detail: project.repository,
                            checked: self.viewModel.selectedProject?.id == project.id,
                            loading: self.pending?.id == project.id)
                    }
                    .accessibilityIdentifier("chat-project-option-\(project.id)")
                    if project.id != projects.last?.id { Divider().padding(.leading, 47) }
                }
            }
        }
    }

    private func group(@ViewBuilder content: () -> some View) -> some View {
        LazyVStack(spacing: 0, content: content)
            .background(self.scheme == .dark ? Color(uiColor: OpenClawIOSBrand.raisedSurface) : .white)
            .clipShape(RoundedRectangle(cornerRadius: 23))
    }

    private func empty(_ icon: String, _ text: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: icon).imageScale(.large).foregroundStyle(OpenClawChatTheme.muted)
            Text(verbatim: text)
        }
        .frame(maxWidth: .infinity, minHeight: 150)
    }

    private func matches(_ value: String) -> Bool {
        self.term.isEmpty || value.localizedCaseInsensitiveContains(self.term)
    }

    private func select(_ project: ChatProject) async {
        defer { self.pending = nil }
        self.loadError = nil
        do {
            let options = try await self.viewModel.checkoutOptions(for: project)
            guard !Task.isCancelled, self.viewModel.canPickProject else { return }
            guard options.current || options.worktree else {
                self.loadError = String(localized: "This project isn’t available.")
                return
            }
            self.options = options
            self.viewModel.chooseProject(options.refreshedDestination(self.viewModel.selectedProject))
            self.dismiss()
        } catch {
            if !Task.isCancelled { self.loadError = String(localized: "Couldn’t load checkout options.") }
        }
    }
}

@MainActor
private func projectRow(
    _ title: String,
    symbol: String,
    projectIcon: ChatProjectIcon? = nil,
    detail: String? = nil,
    checked: Bool,
    loading: Bool = false) -> some View
{
    HStack(spacing: 12) {
        if let projectIcon {
            projectIcon
        } else {
            Image(systemName: symbol)
                .resizable()
                .scaledToFit()
                .frame(width: 19, height: 19)
                .accessibilityHidden(true)
        }
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: title)
            if let detail {
                Text(verbatim: detail)
                    .font(OpenClawChatTypography.body(size: 13, weight: .regular, relativeTo: .footnote))
                    .foregroundStyle(OpenClawChatTheme.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if loading {
            ProgressView()
        } else if checked {
            Image(systemName: "checkmark").fontWeight(.semibold).accessibilityHidden(true)
        }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 11)
    .frame(minHeight: detail == nil ? 56 : 66)
    .contentShape(Rectangle())
    .accessibilityAddTraits(checked ? .isSelected : [])
}

extension ChatProject {
    func refreshedDestination(_ selection: ChatProjectDestination?) -> ChatProjectDestination {
        guard let selection, selection.id == self.id, selection.worktree, self.worktree else {
            return self.destination(worktree: !self.current)
        }
        return self.destination(
            worktree: true,
            branch: selection.branch.flatMap { self.branches.contains($0) ? $0 : nil })
    }

    fileprivate func destination(worktree: Bool, branch: String? = nil) -> ChatProjectDestination {
        ChatProjectDestination(
            id: self.id,
            name: self.name,
            worktree: worktree,
            branch: worktree ? (branch ?? self.defaultBranch) : self.head)
    }
}
#endif
