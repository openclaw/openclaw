import SwiftUI

struct ChatFullMessageReaderRequest: Identifiable, Sendable {
    let target: OpenClawChatSessionTarget
    let messageID: String
    private let transport: any OpenClawChatTransport
    private let cachedRead: @MainActor @Sendable () -> OpenClawChatMessage?
    private let revisionRead: @MainActor @Sendable () -> UUID?
    private let cacheStore: @MainActor @Sendable (OpenClawChatMessage, UUID) -> Void

    @MainActor
    init(viewModel: OpenClawChatViewModel, messageID: String) {
        self.target = viewModel.currentSessionTarget
        self.messageID = messageID
        let transport = viewModel.transport
        self.transport = if viewModel.explicitSessionAgentID == nil, let agentID = self.target.agentID {
            transport.scoped(toAgentID: agentID) ?? transport
        } else {
            transport
        }
        let target = self.target
        self.cachedRead = { [weak viewModel] in
            guard let viewModel, viewModel.currentSessionTarget == target else { return nil }
            return viewModel.cachedFullMessage(for: messageID)
        }
        self.revisionRead = { [weak viewModel] in
            guard let viewModel, viewModel.currentSessionTarget == target else { return nil }
            return viewModel.fullMessageRevision(for: messageID)
        }
        self.cacheStore = { [weak viewModel] message, revision in
            guard let viewModel, viewModel.currentSessionTarget == target else { return }
            viewModel.storeCachedFullMessage(message, for: messageID, expectedRevision: revision)
        }
    }

    var id: String {
        "\(self.target.agentID ?? "")\u{0}\(self.target.sessionKey)\u{0}\(self.messageID)"
    }

    @MainActor
    func cached() -> OpenClawChatMessage? {
        self.cachedRead()
    }

    @MainActor
    func revision() -> UUID? {
        self.revisionRead()
    }

    @MainActor
    func storeInCache(_ message: OpenClawChatMessage, expectedRevision: UUID) {
        self.cacheStore(message, expectedRevision)
    }

    func load() async throws -> OpenClawChatMessage? {
        try await self.transport.requestFullMessage(sessionKey: self.target.sessionKey, messageID: self.messageID)
    }
}

@MainActor
struct ChatFullMessageReader: View {
    private enum Phase {
        case loading
        case loaded(String)
        case failed(String)
    }

    let request: ChatFullMessageReaderRequest
    let viewModel: OpenClawChatViewModel
    let markdownVariant: ChatMarkdownVariant

    @Environment(\.dismiss) private var dismiss
    @State private var loadedRevision: UUID?
    @State private var phase: Phase = .loading

    var body: some View {
        let revision = self.viewModel.fullMessageRevision(for: self.request.messageID)
        NavigationStack {
            Group {
                switch self.loadedRevision == revision ? self.phase : .loading {
                case .loading:
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("Loading full message…")
                            .font(OpenClawChatTypography.body)
                            .foregroundStyle(.secondary)
                    }
                case let .loaded(markdown):
                    ScrollView {
                        ChatMarkdownRenderer(
                            text: markdown,
                            context: .assistant,
                            variant: self.markdownVariant,
                            textColor: OpenClawChatTheme.assistantText)
                            .chatMarkdownFileLinks()
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(20)
                            #if os(iOS)
                            .modifier(ChatBlockReaderPresenter())
                            #endif
                    }
                case let .failed(message):
                    ContentUnavailableView(
                        String(localized: "Full message unavailable"),
                        systemImage: "doc.text.magnifyingglass",
                        description: Text(message))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Full Message")
            .toolbar {
                #if os(iOS)
                OpenClawSheetCloseItem { self.dismiss() }
                #else
                ToolbarItem(placement: .confirmationAction) {
                    Button("Close") { self.dismiss() }
                }
                #endif
            }
        }
        #if os(iOS)
        .openClawSheetHeaderEdge()
        #elseif os(macOS)
            .frame(minWidth: 560, minHeight: 420)
        #endif
        .task(id: revision) {
            await self.loadMessage(revision: revision)
        }
    }

    private func loadMessage(revision: UUID) async {
        guard self.request.target == self.viewModel.currentSessionTarget else { return }
        self.phase = .loading
        do {
            let message = try await self.request.load()
            guard self.isCurrent(revision) else { return }
            self.loadedRevision = revision
            guard let message else {
                self.phase = .failed(String(localized: "The full message is no longer available."))
                return
            }
            let markdown = ChatMessageVisibleText.visibleText(in: message)
            guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                self.phase = .failed(String(localized: "The full message has no readable text."))
                return
            }
            self.phase = .loaded(markdown)
        } catch is CancellationError {
            return
        } catch {
            guard self.isCurrent(revision) else { return }
            self.loadedRevision = revision
            self.phase = .failed(String(localized: "The full message could not be loaded."))
        }
    }

    private func isCurrent(_ revision: UUID) -> Bool {
        !Task.isCancelled &&
            revision == self.viewModel.fullMessageRevision(for: self.request.messageID) &&
            self.request.target == self.viewModel.currentSessionTarget
    }
}

#if os(iOS)
@MainActor
struct ChatInlineMessageReader<Content: View>: View {
    let preview: OpenClawChatMessage
    let request: ChatFullMessageReaderRequest
    var shownReply: OpenClawChatMessage?
    @ViewBuilder let content: (OpenClawChatMessage) -> Content

    @Environment(\.openClawChatGateway) private var gateway
    @State private var expanded: OpenClawChatMessage?
    @State private var failed = false
    @State private var attempt = 0

    private var shownPreview: OpenClawChatMessage? {
        guard let shownReply, self.preview.inlinePreview().content != self.preview.content,
              shownReply.inlinePreview().content == shownReply.content else { return nil }
        var shown = self.preview.expandingPreview(with: shownReply)
        shown?.isTruncated = true
        return shown
    }

    var body: some View {
        let ready = self.gateway?.isResolverReady() == true
        let cached = self.expanded ?? self.request.cached().flatMap { self.preview.expandingPreview(with: $0) }
        VStack(alignment: .leading, spacing: 4) {
            self.content(cached ?? self.shownPreview ?? self.preview.inlinePreview())
            if self.failed {
                Button(String(localized: "Show more")) {
                    self.attempt += 1
                }
                .font(OpenClawChatTypography.body)
            }
        }
        .task(id: "\(self.attempt):\(ready)") {
            if let cached = self.request.cached().flatMap({ self.preview.expandingPreview(with: $0) }) {
                self.expanded = cached
                self.failed = false
                return
            }
            guard self.expanded == nil else { return }
            self.failed = false
            let loadRevision = self.request.revision()
            do {
                let full = try await self.request.load()
                guard !Task.isCancelled else { return }
                guard loadRevision == nil || self.request.revision() == loadRevision else { return }
                if let full, let loadRevision { self.request.storeInCache(full, expectedRevision: loadRevision) }
                self.expanded = full.flatMap { self.preview.expandingPreview(with: $0) }
                self.failed = self.expanded == nil && !self.preview.isOversizedPlaceholder
            } catch {
                guard !Task.isCancelled else { return }
                self.failed = true
            }
        }
    }
}
#endif
