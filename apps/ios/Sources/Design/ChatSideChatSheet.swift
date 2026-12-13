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

@MainActor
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

    let app: NodeAppModel
    let target: OpenClawChatSessionTarget

    private func request(_ method: String, _ params: some Encodable, timeout: Int) async throws -> Data {
        guard self.app.isOperatorGatewayConnected,
              let json = try String(bytes: JSONEncoder().encode(params), encoding: .utf8)
        else { throw CancellationError() }
        return try await self.app.operatorSession.request(method: method, paramsJSON: json, timeoutSeconds: timeout)
    }

    func history() async throws -> [ChatSideChatExchange] {
        let data = try await self.request(
            "sessions.companion.state",
            Target(sessionKey: self.target.sessionKey, agentId: self.target.agentID),
            timeout: 30)
        return try await GatewayPayloadDecoding.decode(State.self, from: data).exchanges
    }

    func ask(_ question: String) async throws -> ChatSideChatExchange {
        let data = try await self.request(
            "sessions.companion.ask",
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

    static func failure(_ error: Error) -> String {
        let details = (error as? GatewayResponseError)?.details ?? [:]
        if details["code"]?.value as? String == "SESSION_COMPANION_BUSY" {
            return String(localized: "Side chat is already answering a question.")
        }
        switch details["reason"]?.value as? String {
        case "timeout": return String(localized: "Side chat timed out.")
        case "context-unavailable": return String(localized: "Couldn’t load this session’s history. Try again.")
        case "session-missing": return String(localized: "This session is no longer available.")
        case "rate-limited": return String(localized: "Side chat reached its question limit. Try again shortly.")
        default: return String(localized: "Side chat couldn’t answer this question.")
        }
    }
}

struct ChatSideChatSheet: View {
    let target: OpenClawChatSessionTarget
    @Environment(NodeAppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var exchanges: [ChatSideChatExchange] = []
    @State private var loaded = false
    @State private var pending: String?
    @State private var failed: (question: String, message: String)?
    @State private var draft = ""

    private var client: ChatSideChatClient {
        ChatSideChatClient(app: self.app, target: self.target)
    }

    private var canSend: Bool {
        let question = self.draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return self.pending == nil && !question.isEmpty && question.count <= 400
    }

    var body: some View {
        NavigationStack {
            Group {
                if !self.loaded {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if self.exchanges.isEmpty, self.pending == nil, self.failed == nil {
                    ContentUnavailableView {
                        Label {
                            Text("Side chat").font(OpenClawType.headline)
                        } icon: { Image(systemName: "bubble.left.and.bubble.right") }
                    } description: {
                        Text("Ask a focused question about this session.").font(OpenClawType.subhead)
                    }
                } else {
                    self.transcript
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
        .task {
            self.exchanges = await (try? self.client.history()) ?? []
            self.loaded = true
        }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(self.exchanges) { exchange in
                        self.question(exchange.question)
                        self.answer(exchange.answer)
                    }
                    if let pending {
                        self.question(pending)
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Thinking").font(OpenClawType.subhead).foregroundStyle(.secondary)
                        }
                    }
                    if let failed {
                        self.question(failed.question)
                        Button {
                            self.send(failed.question)
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                                Text(verbatim: failed.message)
                                Text("Retry").fontWeight(.semibold).foregroundStyle(.primary)
                            }
                            .font(OpenClawType.subhead).foregroundStyle(.secondary)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
            }
            .onChange(of: self.exchanges.count + (self.pending == nil ? 0 : 1)) { _, _ in
                withAnimation { proxy.scrollTo("end", anchor: .bottom) }
            }
            .onAppear { proxy.scrollTo("end", anchor: .bottom) }
        }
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
        HStack(alignment: .bottom, spacing: 8) {
            TextField(String(localized: "Ask a question"), text: self.$draft, axis: .vertical)
                .font(OpenClawType.body).lineLimit(1...5)
            Button(action: self.submit) {
                Image(systemName: "arrow.up").font(OpenClawType.subheadSemiBold)
                    .frame(width: 30, height: 30)
                    .background(self.canSend ? OpenClawBrand.textStrong : OpenClawBrand.selection, in: Circle())
                    .foregroundStyle(self.canSend ? OpenClawBrand.canvas : OpenClawBrand.textTertiary)
            }
            .buttonStyle(.plain).disabled(!self.canSend)
            .accessibilityLabel(Text("Ask"))
        }
        .padding(.leading, 16).padding(.trailing, 6).padding(.vertical, 6)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22))
        .padding(.horizontal, 16).padding(.bottom, 8)
    }

    private func submit() {
        guard self.canSend else { return }
        let question = self.draft.trimmingCharacters(in: .whitespacesAndNewlines)
        self.draft = ""
        self.send(question)
    }

    private func send(_ question: String) {
        guard self.pending == nil else { return }
        self.failed = nil
        self.pending = question
        Task {
            do {
                let exchange = try await self.client.ask(question)
                self.exchanges.append(exchange)
            } catch {
                self.failed = (question, ChatSideChatClient.failure(error))
            }
            self.pending = nil
        }
    }
}
