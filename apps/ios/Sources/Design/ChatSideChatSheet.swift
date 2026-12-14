import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct ChatSideChatExchange: Decodable, Equatable, Identifiable {
    let question: String
    let answer: String
    let ts: Int
    var id: String {
        "\(self.ts):\(self.question)"
    }
}

struct ChatSideChatVisit: Identifiable {
    let id = UUID()
    let client: ChatSideChatClient
    let transcript: ChatSideChatTranscript
}

struct ChatSideChatClient {
    private struct Target: Encodable {
        let sessionKey: String
        let agentId: String?
    }

    private struct Ask: Encodable {
        let askId: String
        let sessionKey: String
        let agentId: String?
        let question: String
    }

    private struct State: Decodable {
        let exchanges: [ChatSideChatExchange]
    }

    let gateway: GatewayNodeSession
    let route: GatewayNodeSessionRoute
    let target: OpenClawChatSessionTarget

    private static let stateMethod = "sessions.companion.state"
    private static let askMethod = "sessions.companion.ask"

    static func supportedRoute(on gateway: GatewayNodeSession, gatewayID: String) async -> GatewayNodeSessionRoute? {
        guard let route = await gateway.currentRoute(ifGatewayID: gatewayID),
              await gateway.supportsServerMethod(self.stateMethod, ifCurrentRoute: route) == true,
              await gateway.supportsServerMethod(self.askMethod, ifCurrentRoute: route) == true else { return nil }
        return route
    }

    private func request(_ method: String, _ params: some Encodable, timeout: Int) async throws -> Data {
        guard let json = try String(bytes: JSONEncoder().encode(params), encoding: .utf8) else {
            throw CocoaError(.fileWriteInapplicableStringEncoding)
        }
        guard let current = await self.gateway.currentRoute(), current.hasSameConnectionContext(as: self.route) else {
            throw CancellationError()
        }
        return try await self.gateway.request(
            method: method, paramsJSON: json, timeoutSeconds: timeout, ifCurrentRoute: current)
    }

    func history() async throws -> [ChatSideChatExchange] {
        let data = try await self.request(
            Self.stateMethod,
            Target(sessionKey: self.target.sessionKey, agentId: self.target.agentID),
            timeout: 30)
        return try await GatewayPayloadDecoding.decode(State.self, from: data).exchanges
    }

    func ask(_ question: String) async throws -> ChatSideChatExchange {
        let data = try await self.request(
            Self.askMethod,
            Ask(
                askId: UUID().uuidString,
                sessionKey: self.target.sessionKey,
                agentId: self.target.agentID,
                question: question),
            timeout: 310)
        struct Answer: Decodable {
            let answer: String
            let ts: Int
        }
        let answer = try await GatewayPayloadDecoding.decode(Answer.self, from: data)
        return ChatSideChatExchange(question: question, answer: answer.answer, ts: answer.ts)
    }

    nonisolated static func failure(_ error: Error) -> String {
        let details = (error as? GatewayResponseError)?.details ?? [:]
        if details["code"]?.value as? String == "SESSION_COMPANION_BUSY" {
            return String(localized: "Side chat is already answering a question.")
        }
        switch details["reason"]?.value as? String {
        case "timeout": return String(localized: "Side chat timed out")
        case "context-unavailable": return String(localized: "Couldn’t load this session’s history.")
        case "session-missing": return String(localized: "This session is no longer available.")
        case "rate-limited": return String(localized: "Side chat reached its question limit. Try again shortly.")
        default: return String(localized: "Side chat couldn’t answer this question.")
        }
    }
}

struct ChatSideChatDraft {
    let question: String
    let isTooLong: Bool

    init(_ text: String) {
        self.question = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.isTooLong = self.question.unicodeScalars.count > 400
    }

    var canSend: Bool {
        !self.question.isEmpty && !self.isTooLong
    }
}

@MainActor
@Observable
final class ChatSideChatTranscript {
    enum History {
        case loading, reconciling, failed, loaded
    }

    var history = History.loading
    private(set) var exchanges: [ChatSideChatExchange] = []

    private(set) var pending: String?
    private(set) var failed: (question: String, message: String, after: Int)?

    var canSend: Bool {
        self.pending == nil && (self.failed == nil || self.history == .loaded)
    }

    func receiveFailure(_ question: String, message: String, after: Int) {
        self.failed = (question, message, after)
        self.refreshFailedQuestion()
    }

    func refreshFailedQuestion() {
        if self.failed != nil { self.history = .reconciling }
    }

    func receiveHistory(_ history: [ChatSideChatExchange]) {
        var ids = Set<String>()
        self.exchanges = (history + self.exchanges).filter { ids.insert($0.id).inserted }.sorted { $0.ts < $1.ts }
        if let failed = self.failed,
           self.exchanges.contains(where: { $0.question == failed.question && $0.ts > failed.after })
        {
            self.failed = nil
        }
        self.history = .loaded
    }

    func receiveAnswer(_ exchange: ChatSideChatExchange) {
        guard !self.exchanges.contains(where: { $0.id == exchange.id }) else { return }
        let index = self.exchanges.firstIndex { $0.ts > exchange.ts } ?? self.exchanges.endIndex
        self.exchanges.insert(exchange, at: index)
    }

    func send(_ question: String, using client: ChatSideChatClient) {
        guard self.canSend else { return }
        let after = self.history == .loaded
            ? (self.exchanges.last?.ts ?? 0)
            : Int(Date.now.timeIntervalSince1970 * 1000)
        self.failed = nil
        self.pending = question
        Task {
            do {
                let exchange = try await client.ask(question)
                self.receiveAnswer(exchange)
            } catch {
                self.receiveFailure(question, message: ChatSideChatClient.failure(error), after: after)
            }
            self.pending = nil
        }
    }
}

struct ChatSideChatSheet: View {
    let client: ChatSideChatClient
    let transcript: ChatSideChatTranscript
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ""

    var body: some View {
        NavigationStack {
            Group {
                if self.transcript.exchanges.isEmpty, self.transcript.pending == nil, self.transcript.failed == nil,
                   self.transcript.history == .loaded
                {
                    ContentUnavailableView {
                        Label {
                            Text("Side Chat").font(OpenClawType.headline)
                        } icon: { Image(systemName: "bubble.left.and.bubble.right") }
                    } description: {
                        Text("Answers come from this chat and its project files.").font(OpenClawType.subhead)
                    }
                } else {
                    self.messages
                }
            }
            .navigationTitle(Text("Side chat"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                OpenClawSheetCloseItem(identifier: "chat-side-chat-close") { self.dismiss() }
            }
            .safeAreaBar(edge: .bottom) { self.composer }
        }
        .tint(.primary)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-side-chat-sheet")
        .task(id: self.transcript.history) {
            let history = self.transcript.history
            guard history == .loading || history == .reconciling else { return }
            do {
                let earlier = try await self.client.history()
                guard !Task.isCancelled, history == self.transcript.history else { return }
                self.transcript.receiveHistory(earlier)
            } catch {
                if !Task.isCancelled, history == self.transcript.history { self.transcript.history = .failed }
            }
        }
    }

    private var messages: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if self.transcript.history == .loading, self.transcript.pending == nil,
                       self.transcript.failed == nil, self.transcript.exchanges.isEmpty
                    {
                        OpenClawChatWorkingLine()
                    }
                    ForEach(self.transcript.exchanges) { exchange in
                        self.question(exchange.question)
                        self.answer(exchange.answer)
                    }
                    if let pending = self.transcript.pending {
                        self.question(pending)
                        OpenClawChatWorkingLine(showsPhrases: true)
                    }
                    if let failed = self.transcript.failed {
                        self.question(failed.question)
                        if self.transcript.history == .loaded {
                            self.failure(failed.message) { self.transcript.send(failed.question, using: self.client) }
                        } else if self.transcript.history != .failed {
                            OpenClawChatWorkingLine()
                        }
                    }
                    if self.transcript.history == .failed {
                        self.failure(String(localized: "Couldn’t load side chat history")) {
                            self.transcript.history = .loading
                        }
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: self.transcript.pending) { _, _ in
                withAnimation { proxy.scrollTo("end", anchor: .bottom) }
            }
            .onChange(of: self.transcript.exchanges.last?.id) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
            .onAppear { proxy.scrollTo("end", anchor: .bottom) }
        }
    }

    private func failure(_ message: String, retry: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
            Text(verbatim: message).font(OpenClawType.subhead)
            Button(action: retry) {
                Text("Try again").font(OpenClawType.subheadSemiBold).foregroundStyle(.primary)
            }
            .buttonStyle(.plain)
        }
        .foregroundStyle(.secondary)
    }

    private func question(_ text: String) -> some View {
        Text(verbatim: text).font(OpenClawType.body)
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(OpenClawBrand.selection, in: .rect(cornerRadius: 18))
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 48)
    }

    private func answer(_ text: String) -> some View {
        let markdown = try? AttributedString(
            markdown: text,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        return Text(markdown ?? AttributedString(text)).font(OpenClawType.body)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var composer: some View {
        let draft = ChatSideChatDraft(self.draft)
        return VStack(alignment: .leading) {
            if draft.isTooLong {
                Text("Shorten your question to 400 characters or fewer.")
                    .font(OpenClawType.subhead).foregroundStyle(.secondary)
            }
            OpenClawChatQuestionComposer(
                text: self.$draft,
                placeholder: String(localized: "Ask about this chat"),
                canSend: self.transcript.canSend && draft.canSend)
            {
                self.draft = ""
                self.transcript.send(draft.question, using: self.client)
            }
        }
        .padding(.horizontal, 16).padding(.bottom, 8)
    }
}
