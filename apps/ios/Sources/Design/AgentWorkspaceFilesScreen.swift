import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI
import UIKit

/// Read-only browser for the selected agent's workspace, backed by the
/// `agents.workspace.list` / `agents.workspace.get` gateway RPCs.
struct AgentWorkspaceFilesScreen: View {
    let agentId: String
    let headerSidebarAction: OpenClawSidebarHeaderAction?
    var usesSideRail = false

    var body: some View {
        ZStack {
            OpenClawProBackground()
            VStack(alignment: .leading, spacing: 0) {
                OpenClawSidebarRevealContent(action: self.usesSideRail ? nil : self
                    .headerSidebarAction)
                { headerSidebarAction in
                    OpenClawAdaptiveHeaderRow(
                        title: "Files",
                        subtitle: .verbatim(self.agentId),
                        titleFont: OpenClawType.title3SemiBold,
                        subtitleFont: OpenClawType.subheadMedium)
                    {
                        OpenClawSidebarControlButton(action: headerSidebarAction)
                    } accessory: {
                        EmptyView()
                    }
                    .padding(.horizontal, OpenClawProMetric.pagePadding)
                }
                AgentWorkspaceDirectoryList(agentId: self.agentId, path: "")
            }
        }
        .navigationTitle("Files")
        .navigationSubtitle(Text(verbatim: self.usesSideRail ? self.agentId : ""))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if self.usesSideRail, let headerSidebarAction {
                OpenClawSidebarToolbarItem(action: headerSidebarAction, placement: .topBarLeading)
            }
        }
    }

    static func displayName(forPath path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? path
    }
}

/// Server-side pagination cursor for the workspace directory list.
///
/// The next request offset must track rows the server already served, not the
/// deduplicated local row count: a file inserted before the cursor between
/// pages turns the following page into an overlap whose rows dedupe away, so
/// a row-count offset stalls forever on the final page. When the server
/// reports the end of the directory while the local list is still short, the
/// only explanation is that overlap, and only a full reload recovers the
/// inserted rows. A file deleted before the cursor shifts an unseen row into
/// offsets already served, so a shrinking total also needs a full reload.
struct WorkspaceListPagination {
    private(set) var nextOffset = 0
    private var servedTotal: Int?

    enum Outcome: Equatable {
        case advanced
        case driftDetected
    }

    mutating func reset() {
        self.nextOffset = 0
        self.servedTotal = nil
    }

    @discardableResult
    mutating func consume(
        requestOffset: Int,
        fetchedCount: Int,
        totalEntries: Int,
        localRowCount: Int) -> Outcome
    {
        let shrank = self.servedTotal.map { totalEntries < $0 } ?? false
        self.nextOffset = requestOffset + fetchedCount
        self.servedTotal = totalEntries
        if shrank || (self.nextOffset >= totalEntries && localRowCount < totalEntries) {
            return .driftDetected
        }
        return .advanced
    }
}

struct AgentWorkspaceDirectoryList: View {
    @Environment(NodeAppModel.self) var appModel
    let agentId: String
    let path: String

    @State private var entries: [AgentsWorkspaceEntry] = []
    @State private var totalEntries = 0
    @State private var pagination = WorkspaceListPagination()
    @State private var loading = false
    @State private var loadingMore = false
    @State private var errorText: String?
    @State private var hasLoaded = false
    @State private var lastReloadFailed = false

    var body: some View {
        OpenClawPageList {
            if let errorText, !self.entries.isEmpty {
                // Rows already on screen stay; only the page that failed says so.
                Section {
                    Text(verbatim: errorText)
                        .font(OpenClawType.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            Section {
                ForEach(self.entries, id: \.path) { entry in
                    self.entryRow(entry)
                }
                if self.entries.count < self.totalEntries {
                    self.loadMoreRow
                }
            }
        }
        .font(OpenClawType.body)
        // Like the system's lists, a page with nothing to list says why in its middle.
        .overlay {
            if self.loading || !self.hasLoaded, self.entries.isEmpty {
                ProgressView()
            } else if self.errorText != nil, self.entries.isEmpty {
                self.unavailable
            } else if self.hasLoaded, self.entries.isEmpty {
                OpenClawUnavailableView(systemImage: "folder", title: String(localized: "This folder is empty"))
            }
        }
        .refreshable {
            await self.reload()
        }
        .loadOnce(
            id: self.owner,
            isLoaded: {
                self.hasLoaded && !self.lastReloadFailed
            },
            reset: {
                self.entries = []
                self.totalEntries = 0
                self.hasLoaded = false
            },
            load: { await self.reload() })
    }

    private var owner: [String?] {
        [String(self.appModel.operatorAuthorityGeneration), self.agentId, self.path]
    }

    @ViewBuilder private var unavailable: some View {
        if GatewayStatusBuilder.buildChat(appModel: self.appModel) == .connected {
            OpenClawUnavailableView(
                systemImage: "folder",
                title: String(localized: "Couldn’t load this folder"),
                primary: .init(
                    title: String(localized: "Try Again"),
                    accessibilityIdentifier: "Files.TryAgain",
                    perform: { Task { await self.reload() } }))
        } else {
            GatewayUnavailableView(
                systemImage: "folder",
                purpose: String(localized: "Files shows your agent’s workspace."),
                reload: { Task { await self.reload() } })
        }
    }

    private func entryRow(_ entry: AgentsWorkspaceEntry) -> some View {
        let isDirectory = (entry.kind.value as? String) == "directory"
        return NavigationLink {
            if isDirectory {
                ZStack {
                    OpenClawProBackground()
                    AgentWorkspaceDirectoryList(agentId: self.agentId, path: entry.path)
                }
                .navigationTitle(AgentWorkspaceFilesScreen.displayName(forPath: entry.path))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.visible, for: .navigationBar)
            } else {
                let identity = AgentWorkspaceFilePreview.Identity(agentID: self.agentId, path: entry.path)
                AgentWorkspaceFilePreview(identity: identity)
                    .id(identity)
                    .toolbar(.visible, for: .navigationBar)
            }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: isDirectory ? "folder" : "doc.text")
                    .font(OpenClawType.subhead)
                    .foregroundStyle(isDirectory ? OpenClawBrand.accent : Color.secondary)
                    .frame(width: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.name)
                        .font(OpenClawType.subhead)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if let detail = self.entryDetail(entry) {
                        Text(detail)
                            .font(OpenClawType.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            }
        }
    }

    private var loadMoreRow: some View {
        Button {
            Task { await self.loadMore() }
        } label: {
            HStack {
                Text("Load More")
                    .font(OpenClawType.subheadMedium)
                Spacer()
                if self.loadingMore {
                    ProgressView()
                } else {
                    Text(verbatim: String(
                        format: String(localized: "%1$@ of %2$@"),
                        self.entries.count.formatted(),
                        self.totalEntries.formatted()))
                        .font(OpenClawType.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .disabled(self.loadingMore)
    }

    private func entryDetail(_ entry: AgentsWorkspaceEntry) -> String? {
        var parts: [String] = []
        if let size = entry.size {
            parts.append(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
        }
        if let updatedAtMs = entry.updatedatms {
            let date = Date(timeIntervalSince1970: Double(updatedAtMs) / 1000)
            parts.append(date.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))
        }
        return parts.isEmpty ? nil : parts.joined(separator: " • ")
    }

    @MainActor
    private func reload() async {
        self.loading = true
        self.errorText = nil
        defer {
            self.loading = false
            self.hasLoaded = true
        }
        let result = await self.fetchPage(offset: 0)
        self.lastReloadFailed = result == nil
        if let result {
            self.entries = result.entries
            self.totalEntries = result.totalentries
            self.pagination.reset()
            self.pagination.consume(
                requestOffset: 0,
                fetchedCount: result.entries.count,
                totalEntries: result.totalentries,
                localRowCount: result.entries.count)
        }
    }

    @MainActor
    private func loadMore() async {
        guard !self.loadingMore else { return }
        self.loadingMore = true
        defer { self.loadingMore = false }
        let requestOffset = self.pagination.nextOffset
        if let result = await self.fetchPage(offset: requestOffset) {
            let known = Set(self.entries.map(\.path))
            self.entries.append(contentsOf: result.entries.filter { !known.contains($0.path) })
            self.totalEntries = result.totalentries
            // Clear the stale error before consume/reload: a failed reload
            // must be able to leave its own new error visible, and clearing
            // after the await would erase it.
            self.errorText = nil
            if self.pagination.consume(
                requestOffset: requestOffset,
                fetchedCount: result.entries.count,
                totalEntries: result.totalentries,
                localRowCount: self.entries.count) == .driftDetected
            {
                // The directory changed before the cursor between pages, so
                // offset paging would skip or re-request rows; restart the
                // listing so the current contents show up.
                await self.reload()
            }
        }
    }

    @MainActor
    private func fetchPage(offset: Int) async -> AgentsWorkspaceListResult? {
        do {
            let params = AgentsWorkspaceListParams(
                agentid: self.agentId,
                path: self.path.isEmpty ? nil : self.path,
                offset: offset == 0 ? nil : offset,
                limit: nil)
            let data = try await self.appModel.operatorSession.request(
                method: "agents.workspace.list",
                paramsJSON: String(bytes: JSONEncoder().encode(params), encoding: .utf8)!,
                timeoutMilliseconds: NativeTimeouts.milliseconds("ios.workspace.filesList", default: 12000))
            return try JSONDecoder().decode(AgentsWorkspaceListResult.self, from: data)
        } catch {
            self.errorText = String(localized: "Couldn’t load this folder")
            return nil
        }
    }
}

struct PreparedWorkspaceFile: Sendable {
    enum Content: Sendable {
        case text(String)
        case image(UIImage, original: Data)
        case unreadableImage(String, original: Data?)
    }

    let name: String
    let content: Content

    @concurrent
    static func decode(_ data: Data) async throws -> Self {
        try Task.checkCancellation()
        let file = try JSONDecoder().decode(AgentsWorkspaceGetResult.self, from: data).file
        guard (file.encoding.value as? String) == "base64", file.mimetype.hasPrefix("image/") else {
            return Self(name: file.name, content: .text(file.content))
        }

        let original = Data(base64Encoded: file.content)
        try Task.checkCancellation()
        if let original, let image = UIImage(data: original) {
            return Self(name: file.name, content: .image(image, original: original))
        }
        return Self(name: file.name, content: .unreadableImage(file.content, original: original))
    }

    func writeContents(to url: URL) throws {
        switch self.content {
        case let .text(text):
            try text.write(to: url, atomically: true, encoding: .utf8)
        case let .image(_, original), let .unreadableImage(_, .some(original)):
            try original.write(to: url, options: .atomic)
        case .unreadableImage:
            throw CocoaError(.fileWriteInapplicableStringEncoding)
        }
    }
}

struct AgentWorkspaceFilePreview: View {
    struct Identity: Hashable {
        let agentID: String
        let path: String
    }

    @Environment(NodeAppModel.self) var appModel
    let identity: Identity

    private struct ShareItem: Identifiable {
        let id = UUID()
        let fileURL: URL
    }

    @State private var file: PreparedWorkspaceFile?
    @State private var loading = false
    @State private var errorText: String?
    @State private var shareItem: ShareItem?

    var body: some View {
        ZStack {
            OpenClawProBackground()
            self.content
        }
        .navigationTitle(AgentWorkspaceFilesScreen.displayName(forPath: self.identity.path))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    self.share()
                } label: {
                    Image(systemName: "square.and.arrow.up")
                }
                .accessibilityLabel("Share file")
                .disabled(self.file == nil)
            }
        }
        .sheet(item: self.$shareItem) { item in
            OpenClawChatFileShareSheet(fileURL: item.fileURL)
        }
        .task {
            await self.load()
        }
    }

    @ViewBuilder
    private var content: some View {
        if let file {
            self.preview(for: file)
        } else if self.loading {
            ProgressView()
        } else if let errorText {
            VStack(spacing: 8) {
                Image(systemName: "doc.questionmark")
                    .font(OpenClawType.title3SemiBold)
                    .foregroundStyle(.secondary)
                Text(errorText)
                    .font(OpenClawType.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .padding(OpenClawProMetric.pagePadding)
        }
    }

    @ViewBuilder
    private func preview(for file: PreparedWorkspaceFile) -> some View {
        switch file.content {
        case let .image(image, _):
            ScrollView([.horizontal, .vertical]) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity)
                    .padding(OpenClawProMetric.pagePadding)
            }
        case let .text(text), let .unreadableImage(text, _):
            ScrollView([.horizontal, .vertical]) {
                Text(ChatCodeHighlightCache.highlighted(
                    code: text,
                    languageId: self.languageId))
                    .font(OpenClawType.monoSmall)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(OpenClawProMetric.pagePadding)
            }
        }
    }

    private var fileExtension: String {
        (self.identity.path as NSString).pathExtension.lowercased()
    }

    /// The highlighter's language ids line up with common file extensions;
    /// unknown ids fall back to plain text rendering.
    private var languageId: String? {
        self.fileExtension.isEmpty ? nil : self.fileExtension
    }

    @MainActor
    private func load() async {
        guard !Task.isCancelled else { return }
        self.loading = true
        self.file = nil
        self.errorText = nil
        defer {
            if !Task.isCancelled { self.loading = false }
        }
        do {
            let params = AgentsWorkspaceGetParams(agentid: self.identity.agentID, path: self.identity.path)
            let data = try await self.appModel.operatorSession.request(
                method: "agents.workspace.get",
                paramsJSON: String(bytes: JSONEncoder().encode(params), encoding: .utf8)!,
                timeoutMilliseconds: NativeTimeouts.milliseconds("ios.workspace.fileRead", default: 20000))
            let file = try await PreparedWorkspaceFile.decode(data)
            try Task.checkCancellation()
            self.file = file
        } catch {
            guard !Task.isCancelled else { return }
            switch (error as? GatewayResponseError)?.details["type"]?.value as? String {
            case "workspace_file_too_large", "workspace_file_unsupported":
                self.errorText = "This file cannot be previewed. It may be binary or too large."
            default:
                self.errorText = "Could not read this file. Return to Files and reopen it when available."
            }
        }
    }

    private func share() {
        guard let file else { return }
        // Share in the toolbar stays the other way to try again.
        let shareFailed = {
            self.appModel.toasts.post(.failure(
                String(localized: "Couldn’t share this file."),
                retry: { self.share() }))
        }
        let safeName = (file.name as NSString).lastPathComponent
        guard !safeName.isEmpty, safeName != ".", safeName != ".." else {
            shareFailed()
            return
        }
        // Each share gets stable bytes at a unique URL; a later same-basename
        // export must not replace the item already handed to an extension.
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("OpenClawWorkspaceFiles", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let fileURL = directory.appendingPathComponent(safeName, isDirectory: false)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try file.writeContents(to: fileURL)
            self.shareItem = ShareItem(fileURL: fileURL)
        } catch {
            shareFailed()
        }
    }
}
