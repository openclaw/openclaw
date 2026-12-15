import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

struct ChatDraftProjectPicker: View {
    @Environment(NodeAppModel.self) private var appModel
    let viewModel: OpenClawChatViewModel
    let agentID: String

    @State private var route: GatewayNodeSessionRoute?
    @State private var showsProjects = false

    static func offersLocalDestination(for model: OpenClawChatViewModel, connected: Bool) -> Bool {
        model.requiresNewChatDestination ||
            (!connected && model.newChatDraftProject != nil && model.canSelectNewChatDraftProject)
    }

    private var title: String {
        if self.viewModel.restoredDraftBindingUnknown { return String(localized: "Choose new chat destination") }
        if self.viewModel.requiresNewChatDestination { return String(localized: "Choose destination") }
        return self.viewModel.newChatDraftProject?.name ?? String(localized: "Choose project")
    }

    var body: some View {
        VStack(spacing: 0) {
            if self.viewModel.restoredDraftBindingUnknown, !self.viewModel.isLoading {
                Text("Couldn’t verify this chat. Retry when connected or start a new chat.")
                    .font(OpenClawType.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 6)
            }
            if self.route != nil, self.appModel.isOperatorGatewayConnected {
                Button {
                    self.showsProjects = true
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: self.viewModel.newChatDraftProject?.worktree == true
                            ? "arrow.triangle.branch" : "folder")
                        Text(verbatim: self.title)
                            .font(OpenClawType.subheadSemiBold)
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
                .disabled(!self.viewModel.canSelectNewChatDraftProject)
                .accessibilityLabel("Project")
                .accessibilityValue(self.viewModel.requiresNewChatDestination
                    ? self.title : self.viewModel.newChatDraftProject?.name ?? String(localized: "Agent workspace"))
                .accessibilityIdentifier("chat-draft-project-picker")
            } else if Self.offersLocalDestination(
                for: self.viewModel,
                connected: self.appModel.isOperatorGatewayConnected)
            {
                let key = self.viewModel.sessionKey
                Button {
                    self.viewModel.selectNewChatDraftProject(
                        nil,
                        for: key,
                        offline: !self.appModel.isOperatorGatewayConnected)
                } label: {
                    Label(
                        self.viewModel.restoredDraftBindingUnknown
                            ? String(localized: "New chat in Agent workspace")
                            : String(localized: "Agent workspace"),
                        systemImage: "folder")
                        .font(OpenClawType.subheadSemiBold)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
                .disabled(!self.viewModel.canSelectNewChatDraftProject)
                .accessibilityIdentifier("chat-draft-agent-workspace")
            }
        }
        .task(id: self.appModel.isOperatorGatewayConnected) {
            self.route = nil
            guard self.appModel.isOperatorGatewayConnected else {
                self.showsProjects = false
                return
            }
            let gateway = self.appModel.operatorSession
            guard let route = await gateway.currentRoute() else { return }
            if !self.viewModel.requiresNewChatDestination {
                guard await gateway.supportsServerMethod("projects.list", ifCurrentRoute: route) == true,
                      await gateway.supportsServerMethod("sessions.create", ifCurrentRoute: route) == true
                else { return }
            }
            guard !Task.isCancelled else { return }
            self.route = route
        }
        .sheet(isPresented: self.$showsProjects) {
            if let route = self.route {
                let key = self.viewModel.sessionKey
                ChatDraftProjectSheet(
                    gateway: self.appModel.operatorSession,
                    route: route,
                    agentID: self.agentID,
                    selectedID: self.viewModel.newChatDraftProject?.id,
                    requiresDestination: self.viewModel.requiresNewChatDestination)
                { project in
                    self.viewModel.selectNewChatDraftProject(project, for: key)
                    self.showsProjects = false
                }
            }
        }
    }
}

private struct ChatDraftProjectSheet: View {
    @Environment(\.dismiss) private var dismiss
    let gateway: GatewayNodeSession
    let route: GatewayNodeSessionRoute
    let agentID: String
    let selectedID: String?
    let requiresDestination: Bool
    let select: (OpenClawChatDraftProject?) -> Void

    @State private var projects: [ProjectsAddResult] = []
    @State private var search = ""
    @State private var loading = true
    @State private var failed = false

    private var filteredProjects: [ProjectsAddResult] {
        let query = self.search.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return self.projects }
        return self.projects.filter {
            $0.displayname.localizedStandardContains(query) ||
                $0.repositoryidentity?.localizedStandardContains(query) == true
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if self.search.isEmpty {
                    Button { self.select(nil) } label: {
                        self.projectLabel(
                            String(localized: "Agent workspace"),
                            selected: self.selectedID == nil && !self.requiresDestination)
                    }
                    .buttonStyle(.plain)
                }
                Section {
                    if self.loading {
                        ProgressView {
                            Text("Loading projects").font(OpenClawType.body)
                        }
                    } else if self.failed {
                        Text("Couldn’t load projects.").font(OpenClawType.body)
                        Button { Task { await self.load() } } label: {
                            Text("Try again").font(OpenClawType.body)
                        }
                    } else if self.projects.isEmpty {
                        Text("No projects are available on this Gateway.").font(OpenClawType.body)
                    } else if self.filteredProjects.isEmpty {
                        Text("No matching projects.").font(OpenClawType.body)
                    } else {
                        ForEach(self.filteredProjects, id: \.id) { project in
                            NavigationLink {
                                ChatDraftCheckoutPicker(
                                    gateway: self.gateway,
                                    route: self.route,
                                    agentID: self.agentID,
                                    project: project,
                                    select: self.select)
                            } label: {
                                self.projectLabel(
                                    project.displayname,
                                    subtitle: project.repositoryidentity,
                                    selected: self.selectedID == project.id)
                            }
                            .accessibilityIdentifier("chat-draft-project.\(project.id)")
                        }
                    }
                } header: {
                    Text("Local projects").font(OpenClawType.captionSemiBold)
                }
            }
            .searchable(text: self.$search, prompt: Text("Search projects").font(OpenClawType.body))
            .navigationTitle("Project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { self.dismiss() } label: {
                        Text("Cancel").font(OpenClawType.body)
                    }
                }
            }
            .task { await self.load() }
        }
    }

    private func projectLabel(_ name: String, subtitle: String? = nil, selected: Bool) -> some View {
        HStack {
            Image(systemName: "folder")
            VStack(alignment: .leading) {
                Text(verbatim: name).font(OpenClawType.body)
                if let subtitle {
                    Text(verbatim: subtitle).font(OpenClawType.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if selected {
                Image(systemName: "checkmark").foregroundStyle(OpenClawBrand.accent)
            }
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func load() async {
        self.loading = true
        defer { self.loading = false }
        self.failed = false
        do {
            let data = try await self.gateway.request(
                .init(method: "projects.list", params: [:], timeoutMs: 15000),
                ifCurrentRoute: self.route)
            self.projects = try JSONDecoder().decode(ProjectsListResult.self, from: data).projects
                .filter { $0.source != "workspace" }
                .sorted { $0.displayname.localizedStandardCompare($1.displayname) == .orderedAscending }
        } catch is CancellationError {
            return
        } catch {
            self.failed = true
        }
    }
}

private struct ChatDraftCheckoutPicker: View {
    let gateway: GatewayNodeSession
    let route: GatewayNodeSessionRoute
    let agentID: String
    let project: ProjectsAddResult
    let select: (OpenClawChatDraftProject?) -> Void

    @State private var options: ProjectsCheckoutOptionsResult?
    @State private var loading = true
    @State private var failed = false

    var body: some View {
        List {
            if self.loading {
                ProgressView {
                    Text("Checking checkout options").font(OpenClawType.body)
                }
            } else if self.failed {
                Text("Couldn’t check checkout options.").font(OpenClawType.body)
                Button { Task { await self.load() } } label: {
                    Text("Try again").font(OpenClawType.body)
                }
            } else if let options = self.options {
                if options.current {
                    self.choice("Current checkout", icon: "folder", worktree: false)
                }
                if options.worktree {
                    self.choice("New worktree", icon: "arrow.triangle.branch", worktree: true)
                }
                if !options.current, !options.worktree {
                    if options.refreshing == true {
                        Button { Task { await self.load() } } label: {
                            Text("Check again").font(OpenClawType.body)
                        }
                    } else {
                        Text("No checkout is available for this project.").font(OpenClawType.body)
                    }
                }
            } else {
                self.choice("Use project", icon: "folder", worktree: nil)
            }
        }
        .navigationTitle(self.project.displayname)
        .task { await self.load() }
    }

    private func choice(_ name: LocalizedStringKey, icon: String, worktree: Bool?) -> some View {
        Button {
            self.select(OpenClawChatDraftProject(
                id: self.project.id,
                name: self.project.displayname,
                worktree: worktree))
        } label: {
            Label(name, systemImage: icon).font(OpenClawType.body)
        }
    }

    private func load() async {
        self.loading = true
        defer { self.loading = false }
        self.failed = false
        guard let supportsOptions = await self.gateway.supportsServerMethod(
            "projects.checkoutOptions",
            ifCurrentRoute: self.route)
        else {
            self.failed = true
            return
        }
        guard supportsOptions else { return }
        do {
            let data = try await self.gateway.request(
                .init(
                    method: "projects.checkoutOptions",
                    params: [
                        "projectId": AnyCodable(self.project.id),
                        "agentId": AnyCodable(self.agentID),
                    ],
                    timeoutMs: 15000),
                ifCurrentRoute: self.route)
            self.options = try JSONDecoder().decode(ProjectsCheckoutOptionsResult.self, from: data)
        } catch is CancellationError {
            return
        } catch {
            self.failed = true
        }
    }
}
