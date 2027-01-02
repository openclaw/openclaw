import Foundation
import OpenClawProtocol

struct ChatProject: Equatable, Identifiable, Sendable {
    let id: String
    let name: String
    let repository: String?
    var recentRank: Int?
    let current: Bool
    let worktree: Bool
    let head: String?
    let defaultBranch: String?
    let branches: [String]
    let isFolder: Bool
}

@MainActor
final class ChatProjectCatalog {
    struct Scope: Hashable {
        let profileID: String?
        let anonymousRoute: UUID?
        let agentID: String
    }

    struct Entry {
        let project: ChatProject
        let repoRoot: String?
        var options: ChatProject?
    }

    nonisolated init() {}

    var lists: [Scope: [Entry]] = [:]
}

extension OpenClawChatViewModel {
    private func projectScope(_ route: OpenClawChatCollaborationRouteLease?) throws -> ChatProjectCatalog.Scope {
        try Task.checkCancellation()
        guard !self.isTransportDetached, let agentID = self.selectedAgentID else { throw CancellationError() }
        let displayed = self.displayProfileID()
        if let displayed, let userID = route?.userID, displayed != userID { throw CancellationError() }
        let profileID = ChatPayloadDecoding.trimmedNonEmptyString(route?.userID ?? displayed)
        return .init(profileID: profileID, anonymousRoute: profileID == nil ? route?.routeID : nil, agentID: agentID)
    }

    private func projectRoute() async throws -> OpenClawChatCollaborationRouteLease? {
        if let route = await self.transport.acquireCollaborationRouteLease() { return route }
        guard await self.transport.hasLiveConnection() == false else { throw URLError(.resourceUnavailable) }
        return nil
    }

    func chatProjects() async throws -> [ChatProject] {
        let route = try await self.projectRoute()
        let scope = try self.projectScope(route)
        let catalog = self.projectCatalog
        guard let route else {
            guard let entries = catalog.lists[scope] else { throw URLError(.notConnectedToInternet) }
            return entries.map(\.project)
        }
        let result = try await route.request(
            .init(method: "projects.list", timeoutMs: 15000), as: ProjectsListResult.self)
        guard try self.projectScope(route) == scope else { throw CancellationError() }
        let recentIDs = result.recents?.compactMap { item -> String? in
            guard case let .project(project) = item else { return nil }
            return project.projectid
        } ?? self.sessions.sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }.compactMap(\.projectId)
        let previous = Dictionary(grouping: catalog.lists[scope] ?? [], by: \.project.id)
        let entries = result.projects.compactMap { record -> ChatProjectCatalog.Entry? in
            guard record.source != "workspace" else { return nil }
            let project = ChatProject(
                id: record.id,
                name: record.displayname,
                repository: record.repositoryidentity,
                recentRank: recentIDs.firstIndex(of: record.id),
                current: false,
                worktree: false,
                head: nil,
                defaultBranch: nil,
                branches: [],
                isFolder: false)
            let options = previous[record.id]?
                .first { $0.repoRoot == record.reporoot && $0.project.repository == project.repository }?
                .options
            return .init(project: project, repoRoot: record.reporoot, options: options)
        }
        catalog.lists[scope] = entries
        return entries.map(\.project)
    }

    func checkoutOptions(for project: ChatProject) async throws -> ChatProject {
        let route = try await self.projectRoute()
        let scope = try self.projectScope(route)
        let catalog = self.projectCatalog
        guard let entry = catalog.lists[scope]?.first(where: { $0.project.id == project.id }) else {
            throw URLError(route == nil ? .notConnectedToInternet : .resourceUnavailable)
        }
        guard let route else {
            guard let options = entry.options else { throw URLError(.notConnectedToInternet) }
            return options
        }
        let options: ProjectsCheckoutOptionsResult = try await self.readProjectSnapshot(
            .init(
                method: "projects.checkoutOptions",
                params: [
                    "projectId": .init(project.id), "agentId": .init(scope.agentID),
                ],
                timeoutMs: 15000),
            route: route,
            scope: scope,
            refreshing: \.refreshing)
        var repository: WorktreesBranchesResult?
        if let root = entry.repoRoot, options.current || options.worktree {
            repository = try await self.readProjectSnapshot(
                OpenClawChatGatewayRequests.groupDefaultsRepository(root),
                route: route,
                scope: scope,
                refreshing: \WorktreesBranchesResult.refreshing)
            if repository?.repositorystatus == .unavailable { throw URLError(.resourceUnavailable) }
        }
        let folder = repository?.repositorystatus == .notGit
        let resolved = ChatProject(
            id: entry.project.id,
            name: entry.project.name,
            repository: entry.project.repository,
            current: options.current && repository?.requiresworktree != true,
            worktree: options.worktree && !folder,
            head: repository?.headbranch,
            defaultBranch: repository?.defaultbranch,
            branches: repository?.branches.map(\.name) ?? [],
            isFolder: folder)
        guard let index = catalog.lists[scope]?.firstIndex(where: {
            $0.project == entry.project && $0.repoRoot == entry.repoRoot
        }) else { throw CancellationError() }
        catalog.lists[scope]?[index].options = resolved
        return resolved
    }

    private func readProjectSnapshot<Result: Decodable & Sendable>(
        _ request: OpenClawChatGatewayRequest,
        route: OpenClawChatCollaborationRouteLease,
        scope: ChatProjectCatalog.Scope,
        refreshing: KeyPath<Result, Bool?>) async throws -> Result
    {
        let deadline = ContinuousClock.now + .milliseconds(request.timeoutMs)
        var delay = Duration.milliseconds(250)
        while true {
            guard try self.projectScope(route) == scope else { throw CancellationError() }
            let result = try await route.request(request, as: Result.self)
            guard try self.projectScope(route) == scope else { throw CancellationError() }
            guard result[keyPath: refreshing] == true else { return result }
            guard ContinuousClock.now + delay < deadline else { throw URLError(.timedOut) }
            try await Task.sleep(for: delay)
            delay *= 2
        }
    }
}
