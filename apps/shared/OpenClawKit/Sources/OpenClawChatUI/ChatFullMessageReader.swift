import SwiftUI

struct ChatFullMessageReaderRequest: Identifiable, Sendable {
    let target: OpenClawChatSessionTarget
    let messageID: String
    private let transport: any OpenClawChatTransport

    @MainActor
    init(viewModel: OpenClawChatViewModel, messageID: String) {
        self.target = viewModel.currentSessionTarget
        self.messageID = messageID
        // Correction/deletion revisions re-key the reader's load task (see `id`), so displayed
        // text cannot outlive the history that supplied it. This mirrors the webchat
        // full-message contract: reset or replacement invalidates cached reads.
        self.historyRevision = viewModel.readerHistoryDeletionRevision
        let transport = viewModel.transport
        self.transport = if viewModel.explicitSessionAgentID == nil, let agentID = self.target.agentID {
            transport.scoped(toAgentID: agentID) ?? transport
        } else {
            transport
        }
    }

    let historyRevision: UInt64

    var id: String {
        "\(self.target.agentID ?? "")\u{0}\(self.target.sessionKey)\u{0}\(self.messageID)\u{0}\(self.historyRevision)"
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
    let markdownVariant: ChatMarkdownVariant

    @Environment(\.dismiss) private var dismiss
    @State private var phase: Phase = .loading

    var body: some View {
        NavigationStack {
            Group {
                switch self.phase {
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
        .task(id: self.request.id) {
            await self.loadMessage()
        }
    }

    private func loadMessage() async {
        self.phase = .loading
        do {
            guard let message = try await self.request.load() else {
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
            self.phase = .failed(String(localized: "The full message could not be loaded."))
        }
    }
}

#if os(iOS)
@MainActor
struct ChatInlineMessageReader<Content: View>: View {
    let preview: OpenClawChatMessage
    let request: ChatFullMessageReaderRequest
    @ViewBuilder let content: (OpenClawChatMessage) -> Content

    @State private var expanded: OpenClawChatMessage?
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            self.content(self.expanded ?? self.preview.inlinePreview())
            if self.failed {
                Button(String(localized: "Show more")) {
                    self.attempt += 1
                }
                .font(OpenClawChatTypography.body)
            }
        }
        .task(id: self.attempt) {
            guard self.expanded == nil else { return }
            self.failed = false
            let full = try? await self.request.load()
            guard !Task.isCancelled else { return }
            self.expanded = full.flatMap { self.preview.expandingPreview(with: $0) }
            self.failed = self.expanded == nil
        }
    }
}
#endif
