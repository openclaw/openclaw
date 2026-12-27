import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct ChatContextWeight: Decodable, Equatable, Sendable {
    struct Prompt: Decodable, Equatable, Sendable {
        let chars: Int
    }

    struct File: Decodable, Equatable, Sendable {
        struct Origin: Decodable, Equatable, Sendable {
            let rootPath: String?
        }

        let name: String
        let path: String
        let origin: Origin?
        let injectedChars: Int?
    }

    struct Skills: Decodable, Equatable, Sendable {
        struct Entry: Decodable, Equatable, Sendable {
            let name: String
            let blockChars: Int
        }

        let promptChars: Int
        let entries: [Entry]
    }

    struct Tools: Decodable, Equatable, Sendable {
        struct Entry: Decodable, Equatable, Sendable {
            let name: String
            let schemaChars: Int?
            let summaryChars: Int?
        }

        let listChars: Int
        let schemaChars: Int
        let entries: [Entry]
    }

    let sessionId: String?
    let model: String?
    let provider: String?
    let systemPrompt: Prompt
    let injectedWorkspaceFiles: [File]
    let skills: Skills
    let tools: Tools
}

struct ChatContextCategory: Identifiable, Equatable {
    enum Kind: String, CaseIterable {
        case messages, files, tools, skills, system
    }

    struct Entry: Identifiable, Equatable {
        let id: String
        let name: String
        let detail: String?
        let tokens: Int?
    }

    let kind: Kind
    let tokens: Int?
    let entries: [Entry]
    var id: Kind {
        self.kind
    }
}

extension ChatContextWeight {
    private static func estimate(_ chars: Int) -> Int {
        Int((Double(chars) / 4).rounded())
    }

    func categories(used: Int) -> [ChatContextCategory] {
        let fileChars: Int? = self.injectedWorkspaceFiles.contains { $0.injectedChars == nil } ? nil :
            self.injectedWorkspaceFiles.reduce(0) { $0 + ($1.injectedChars ?? 0) }
        let summaryChars = self.tools.entries.reduce(0) { $0 + ($1.summaryChars ?? 0) }
        let fixed = Self.estimate(self.systemPrompt.chars + self.tools.schemaChars + summaryChars)
        let files = self.injectedWorkspaceFiles.map { file in
            ChatContextCategory.Entry(
                id: file.path,
                name: file.name,
                detail: file.origin?.rootPath ?? (file.path as NSString).deletingLastPathComponent,
                tokens: file.injectedChars.map(Self.estimate))
        }
        let tools = self.tools.entries.map { tool in
            ChatContextCategory.Entry(
                id: tool.name,
                name: tool.name,
                detail: nil,
                tokens: tool.schemaChars.map { Self.estimate($0 + (tool.summaryChars ?? 0)) })
        }
        let skills = self.skills.entries.map {
            ChatContextCategory.Entry(id: $0.name, name: $0.name, detail: nil, tokens: Self.estimate($0.blockChars))
        }
        let system = fileChars.map {
            Self.estimate(max(0, self.systemPrompt.chars - $0 - self.skills.promptChars - self.tools.listChars))
        }
        return [
            ChatContextCategory(
                kind: .messages,
                tokens: fileChars == nil || fixed > used ? nil : used - fixed,
                entries: []),
            ChatContextCategory(kind: .files, tokens: fileChars.map(Self.estimate), entries: files),
            ChatContextCategory(
                kind: .tools,
                tokens: Self.estimate(self.tools.schemaChars + self.tools.listChars + summaryChars),
                entries: tools),
            ChatContextCategory(kind: .skills, tokens: Self.estimate(self.skills.promptChars), entries: skills),
            ChatContextCategory(kind: .system, tokens: system, entries: []),
        ]
    }
}

extension ChatContextCategory {
    static func meter(_ categories: [ChatContextCategory]?, used: Int) -> [(kind: Kind?, tokens: Int)] {
        var segments: [(kind: Kind?, tokens: Int)] = (categories ?? []).compactMap { category in
            category.tokens.map { (category.kind, $0) }
        }
        let rest = used - segments.reduce(0) { $0 + $1.tokens }
        if rest < -(used / 200) {
            return [(nil, used)]
        }
        if rest > used / 200 {
            segments.append((nil, rest))
        }
        return segments
    }
}

extension ChatContextCategory.Kind {
    var label: String {
        switch self {
        case .messages: String(localized: "Messages & other")
        case .files: String(localized: "Workspace files")
        case .tools: String(localized: "Tool schemas")
        case .skills: String(localized: "Skills catalog")
        case .system: String(localized: "System instructions")
        }
    }

    var color: Color {
        switch self {
        case .messages: Self.adaptive(light: 0x1D4ED8, dark: 0x60A5FA)
        case .files: Self.adaptive(light: 0xBD4531, dark: 0xFF5C5C)
        case .tools: Self.adaptive(light: 0x166534, dark: 0x22C55E)
        case .skills: Self.adaptive(light: 0x92400E, dark: 0xF59E0B)
        case .system: Self.total
        }
    }

    static let total = adaptive(light: 0x5E5E5E, dark: 0x8E8E97)

    private static func adaptive(light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: 1)
        })
    }
}

struct ChatContextWeightRead: Hashable {
    enum Outcome: Equatable {
        case loaded(ChatContextWeight)
        case unavailable
    }

    private struct Params: Encodable {
        let key: String
        let agentId: String?
        let range = "all"
        let mode = "utc"
        let groupBy = "instance"
        let limit = 1
        let includeContextWeight = true
    }

    private struct Page: Decodable {
        struct Row: Decodable {
            let key: String
            let sessionId: String?
            let contextWeight: ChatContextWeight?
        }

        let sessions: [Row]
    }

    let target: OpenClawChatSessionTarget
    let gatewayID: String?
    let sessionID: String?
    let model: String?
    let provider: String?

    @MainActor func load(in app: NodeAppModel) async -> Outcome {
        let key = self.target.sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !app.isLocalChatFixtureEnabled, app.isOperatorGatewayConnected, let gatewayID, !key.isEmpty,
              let route = await app.operatorSession.currentRoute(ifGatewayID: gatewayID),
              let bytes = try? JSONEncoder().encode(Params(key: key, agentId: self.target.agentID)),
              let json = String(bytes: bytes, encoding: .utf8),
              let data = try? await app.operatorSession.request(
                  method: "sessions.usage",
                  paramsJSON: json,
                  timeoutMilliseconds: NativeTimeouts.milliseconds(
                      "ios.usage.read",
                      default: 30000), ifCurrentRoute: route),
              let page = try? await GatewayPayloadDecoding.decode(Page.self, from: data)
        else { return .unavailable }
        let row = page.sessions.first { $0.key.caseInsensitiveCompare(key) == .orderedSame } ??
            (page.sessions.count == 1 ? page.sessions.first : nil)
        guard let row, let weight = row.contextWeight,
              self.sessionID == nil || row.sessionId == nil || row.sessionId == self.sessionID,
              self.sessionID == nil || weight.sessionId == nil || weight.sessionId == self.sessionID,
              self.model == nil || weight.model == nil || weight.model == self.model,
              self.provider == nil || weight.provider == nil || weight.provider == self.provider
        else { return .unavailable }
        return .loaded(weight)
    }
}

struct ChatContextSheet: View {
    let read: ChatContextWeightRead
    let usage: OpenClawChatContextUsage
    let latestRun: (input: Int, output: Int)?
    let canCompact: Bool
    let compact: () -> Void
    @Environment(NodeAppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var loaded: (read: ChatContextWeightRead, used: Int, outcome: ChatContextWeightRead.Outcome)?
    @State private var attempt = 0
    @State private var expanded: Set<ChatContextCategory.Kind> = []

    private var outcome: ChatContextWeightRead.Outcome? {
        guard let loaded, loaded.read == self.read, loaded.used == self.usage.usedTokens else { return nil }
        return loaded.outcome
    }

    private var categories: [ChatContextCategory]? {
        guard case let .loaded(weight) = self.outcome else { return nil }
        return weight.categories(used: self.usage.usedTokens)
    }

    var body: some View {
        NavigationStack {
            List {
                Section { self.meter }
                switch self.outcome {
                case .none:
                    Section { ProgressView().frame(maxWidth: .infinity, minHeight: 44) }
                case .unavailable:
                    Section { self.unavailable }.listRowBackground(Color.clear)
                case .loaded:
                    if let categories { Section { ForEach(categories) { self.row($0) } } }
                }
                if let latestRun {
                    Section {
                        LabeledContent {
                            Text(verbatim: String(
                                format: String(localized: "%@ in · %@ out"),
                                ChatCompactTokenCountFormatter.string(Double(latestRun.input)),
                                ChatCompactTokenCountFormatter.string(Double(latestRun.output))))
                                .font(OpenClawType.body).monospacedDigit()
                        } label: { Text("Latest run").font(OpenClawType.body) }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .refreshable { await self.reload() }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 1) {
                        Text("Context").font(OpenClawType.headline)
                        if let percent = self.usage.percentUsed {
                            Text(verbatim: String(format: String(localized: "%lld%% used"), percent))
                                .font(OpenClawType.caption).foregroundStyle(.secondary)
                        }
                    }.accessibilityElement(children: .combine)
                }
                OpenClawSheetCloseItem(identifier: "chat-context-sheet-close") { self.dismiss() }
            }
            .safeAreaInset(edge: .bottom) {
                HStack {
                    Spacer()
                    Button(action: self.compact) { Text("Compact").padding(.horizontal, 6) }
                        .openClawGlassButton().controlSize(.large).disabled(!self.canCompact)
                        .accessibilityIdentifier("chat-context-sheet-compact")
                }.padding(.horizontal, 20).padding(.bottom, 8)
            }
        }
        .tint(.primary)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-context-sheet")
        .task(id: ReloadKey(read: self.read, used: self.usage.usedTokens, attempt: self.attempt)) {
            await self.reload()
        }
    }

    private struct ReloadKey: Hashable {
        let read: ChatContextWeightRead
        let used: Int
        let attempt: Int
    }

    private func reload() async {
        let read = self.read
        let used = self.usage.usedTokens
        let outcome = await read.load(in: self.app)
        guard !Task.isCancelled, read == self.read, used == self.usage.usedTokens else { return }
        self.loaded = (read, used, outcome)
    }

    private var meter: some View {
        let window = self.usage.contextWindowTokens.flatMap { $0 > 0 ? $0 : nil }
        let scale = Double(window ?? max(1, self.usage.usedTokens))
        let used = Double(self.usage.usedTokens)
        let segments = ChatContextCategory.meter(self.categories, used: self.usage.usedTokens).map {
            ($0.kind?.color ?? ChatContextCategory.Kind.total, Double($0.tokens))
        }
        let usedLabel = ChatCompactTokenCountFormatter.string(used)
        return VStack(alignment: .leading, spacing: 9) {
            GeometryReader { proxy in
                HStack(spacing: 1) {
                    ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                        segment.0.frame(width: max(0, min(1, segment.1 / scale)) * proxy.size.width)
                    }
                    Spacer(minLength: 0)
                }
            }
            .frame(height: 8)
            .background(Color(uiColor: .tertiarySystemFill))
            .clipShape(.rect(cornerRadius: 4))
            .accessibilityHidden(true)
            HStack {
                if let window {
                    Text(verbatim: String(
                        format: String(localized: "%@ of %@ tokens"),
                        usedLabel,
                        ChatCompactTokenCountFormatter.string(Double(window))))
                    Spacer(minLength: 8)
                    Text(verbatim: String(
                        format: String(localized: "%@ free"),
                        ChatCompactTokenCountFormatter.string(Double(max(0, window - self.usage.usedTokens)))))
                } else {
                    Text(verbatim: String(format: String(localized: "%@ tokens used"), usedLabel))
                }
            }
            .font(OpenClawType.footnote).foregroundStyle(.secondary).monospacedDigit()
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
    }

    private var unavailable: some View {
        ContentUnavailableView {
            Label {
                Text("Breakdown Unavailable").font(OpenClawType.headline)
            } icon: { Image(systemName: "square.3.layers.3d") }
        } description: {
            Text("Couldn’t load the context breakdown.").font(OpenClawType.subhead)
        } actions: {
            Button {
                self.loaded = nil
                self.attempt += 1
            } label: { Text("Try Again").font(OpenClawType.subheadMedium) }
                .buttonStyle(.bordered)
        }
    }

    @ViewBuilder private func row(_ category: ChatContextCategory) -> some View {
        if category.entries.isEmpty {
            self.label(category)
        } else {
            DisclosureGroup(isExpanded: Binding(
                get: { self.expanded.contains(category.kind) },
                set: {
                    if $0 {
                        self.expanded.insert(category.kind)
                    } else {
                        self.expanded.remove(category.kind)
                    }
                })) {
                    ForEach(category.entries) { entry in
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(verbatim: entry.name).font(OpenClawType.monoFootnote).lineLimit(1)
                                    .truncationMode(.middle)
                                if let detail = entry.detail?.trimmedNonEmpty {
                                    Text(verbatim: detail).font(OpenClawType.footnote).foregroundStyle(.secondary)
                                        .lineLimit(1).truncationMode(.middle)
                                }
                            }
                            Spacer(minLength: 8)
                            self.tokens(entry.tokens)
                        }
                        .accessibilityElement(children: .combine)
                    }
                } label: { self.label(category) }
        }
    }

    private func label(_ category: ChatContextCategory) -> some View {
        HStack(spacing: 12) {
            RoundedRectangle(cornerRadius: 3).fill(category.kind.color).frame(width: 10, height: 10)
                .accessibilityHidden(true)
            Text(verbatim: category.kind.label).font(OpenClawType.body)
            if !category.entries.isEmpty {
                Text(verbatim: category.entries.count.formatted()).font(OpenClawType.body)
                    .foregroundStyle(.secondary).monospacedDigit()
            }
            Spacer(minLength: 8)
            self.tokens(category.tokens)
        }
        .accessibilityElement(children: .combine)
    }

    private func tokens(_ value: Int?) -> some View {
        Text(verbatim: value.map { ChatCompactTokenCountFormatter.string(Double($0)) } ??
            String(localized: "Unverified"))
            .font(OpenClawType.body).foregroundStyle(.secondary).monospacedDigit()
    }
}
