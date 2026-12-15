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

struct ChatSideChatOwner: Hashable {
    let gatewayID: String
    let profileID: String?
}

struct ChatSideChatVisit: Identifiable {
    let id = UUID()
    let owner: ChatSideChatOwner
    let client: ChatSideChatClient
    let transcript: ChatSideChatTranscript

    @MainActor var isUnfinished: Bool {
        self.transcript.pending != nil || self.transcript.failed != nil
    }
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
              await gateway.supportsServerMethod(self.askMethod, ifCurrentRoute: route) == true,
              let scopes = await gateway.currentOperatorScopes(ifCurrentRoute: route),
              canRead(scopes: scopes) else { return nil }
        return route
    }

    nonisolated static func canRead(scopes: Set<String>) -> Bool {
        !scopes.isDisjoint(with: ["operator.admin", "operator.read", "operator.write"])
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

    nonisolated static func isClientDeadline(_ error: Error) -> Bool {
        let error = error as NSError
        return error.domain == "Gateway" && error.code == 5
    }

    nonisolated static func failure(_ error: Error) -> String {
        if self.isClientDeadline(error) { return String(localized: "Side chat timed out") }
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

    private static let gatewayTrimmed = CharacterSet(
        charactersIn: "\t\n\u{0B}\u{0C}\r \u{A0}\u{1680}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}")
        .union(CharacterSet(charactersIn: "\u{2000}"..."\u{200A}"))

    init(_ text: String) {
        self.question = text.trimmingCharacters(in: Self.gatewayTrimmed)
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
        case loading, retrying, failed, loaded
    }

    var history = History.loading
    private(set) var exchanges: [ChatSideChatExchange] = []

    private(set) var pending: String?
    private var retryBaseline: Int?
    private(set) var failed: (question: String, message: String, after: Int?)?

    var canSend: Bool {
        self.pending == nil && self.history == .loaded
    }

    func replacesFailed(_ question: String) -> Bool {
        self.failed.map { $0.question != question } ?? false
    }

    func discardFailed() {
        self.failed = nil
    }

    func receiveFailure(_ question: String, error: Error) {
        let response = error as? GatewayResponseError
        let unknown = response == nil || response?.details["reason"]?.value as? String == "timeout"
        let after = self.retryBaseline ?? (unknown ? (self.exchanges.last?.ts ?? 0) : nil)
        self.retryBaseline = nil
        self.pending = nil
        self.failed = (question, ChatSideChatClient.failure(error), after)
        self.refreshFailedQuestion()
    }

    func refreshFailedQuestion() {
        if self.failed != nil { self.history = .loading }
    }

    @discardableResult
    func receiveHistory(_ history: [ChatSideChatExchange]) -> String? {
        let retry = self.history == .retrying
        self.exchanges = history.sorted { $0.ts < $1.ts }
        self.history = .loaded
        guard let failed = self.failed else { return nil }
        if let after = failed.after,
           self.exchanges.contains(where: { $0.question == failed.question && $0.ts > after })
        {
            self.failed = nil
            return nil
        }
        guard retry else { return nil }
        self.retryBaseline = failed.after
        self.failed = nil
        return failed.question
    }

    func beginSend(_ question: String) -> Bool {
        guard self.canSend, !self.replacesFailed(question) else { return false }
        if self.failed?.question == question {
            self.history = .retrying
            return false
        }
        self.failed = nil
        self.pending = question
        return true
    }

    func send(_ question: String, using client: ChatSideChatClient) {
        guard self.beginSend(question) else { return }
        Task {
            do {
                let exchange = try await client.ask(question)
                self.exchanges.append(exchange)
                self.retryBaseline = nil
                self.pending = nil
            } catch {
                self.receiveFailure(question, error: error)
            }
        }
    }
}

struct ChatSideChatSheet: View {
    let client: ChatSideChatClient
    let transcript: ChatSideChatTranscript
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ""
    @State private var replacement: String?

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
            guard history == .loading || history == .retrying else { return }
            do {
                let earlier = try await self.client.history()
                guard !Task.isCancelled, history == self.transcript.history else { return }
                if let question = self.transcript.receiveHistory(earlier) {
                    self.transcript.send(question, using: self.client)
                }
            } catch {
                if !Task.isCancelled, history == self.transcript.history { self.transcript.history = .failed }
            }
        }
    }

    private var messages: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if self.transcript.history == .loading, self.transcript.failed == nil {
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
                if self.transcript.replacesFailed(draft.question) {
                    self.replacement = draft.question
                    return
                }
                self.draft = ""
                self.transcript.send(draft.question, using: self.client)
            }
        }
        .padding(.horizontal, 16).padding(.bottom, 8)
        .confirmationDialog(
            Text("Send a new question?"),
            isPresented: Binding(get: { self.replacement != nil }, set: { if !$0 { self.replacement = nil } }),
            titleVisibility: .visible)
        {
            Button(role: .destructive) {
                guard let question = self.replacement else { return }
                self.replacement = nil
                self.draft = ""
                self.transcript.discardFailed()
                self.transcript.send(question, using: self.client)
            } label: { Text("Discard and Send").font(OpenClawType.body) }
            Button(role: .cancel) { self.replacement = nil } label: { Text("Cancel").font(OpenClawType.body) }
        } message: {
            Text("The question that wasn’t answered will be removed.").font(OpenClawType.body)
        }
    }
}
