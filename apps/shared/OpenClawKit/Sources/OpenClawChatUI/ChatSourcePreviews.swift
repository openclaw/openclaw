import Foundation
import Markdown
import OpenClawKit

struct ChatSourcePreview: Identifiable, Hashable {
    enum ExcerptKind: Hashable {
        case search
        case page
    }

    let url: URL
    let title: String
    let domain: String
    let excerpt: String?
    let excerptKind: ExcerptKind?
    var citedURLs: [URL] = []

    var id: String {
        self.url.absoluteString
    }

    func represents(_ url: URL) -> Bool {
        guard let canonical = ChatSourcePreviewProjector.url(url.absoluteString) else { return false }
        let key = ChatSourcePreviewProjector.key(canonical)
        return ChatSourcePreviewProjector.key(self.url) == key ||
            self.citedURLs.contains { ChatSourcePreviewProjector.key($0) == key }
    }
}

/// Keeps parsed Markdown, recorded result fields and cited cards for unchanged transcript rows.
/// The projection is rebuilt from canonical history, never from a neighboring turn.
struct ChatSourcePreviewProjector {
    private static let sourceTools = ["web_search", "web_fetch"]

    private struct Entry {
        let message: OpenClawChatMessage
        let links: [URL]
        let results: [Result]
        /// Cards for `links`, built from the same-run rows in `sourceIDs` under the projector's context.
        var previews: [ChatSourcePreview] = []
        var sourceIDs: [UUID] = []
        /// Markdown rendered for `previews`, kept in the shared cache while this reply is.
        var rendered: [(Candidate, RenderedCandidate)] = []
    }

    private struct Result {
        let callID: String?
        let name: String?
        let candidates: [Candidate]
    }

    private struct Candidate: Hashable {
        let url: URL
        let keys: [String]
        let name: String
        let title: String?
        let excerpt: String?
    }

    private struct Sources {
        var source: Candidate
        var page: Candidate?
        var search: Candidate?

        func preview(render: (Candidate) -> RenderedCandidate) -> ChatSourcePreview {
            let source = render(self.source)
            let pageExcerpt = self.page.map(render)?.excerpt
            let excerpt = pageExcerpt ?? self.search.map(render)?.excerpt
            return ChatSourcePreview(
                url: self.source.url,
                title: source.title ?? self.source.url.host ?? self.source.url.absoluteString,
                domain: self.source.url.host ?? "",
                excerpt: excerpt,
                excerptKind: excerpt.map { _ in pageExcerpt != nil ? .page : .search })
        }
    }

    private struct RenderedCandidate {
        let title: String?
        let excerpt: String?
    }

    private var entries: [UUID: Entry] = [:]
    private var renderedCandidates: [Candidate: RenderedCandidate] = [:]
    private var context: OpenClawChatSourceContext?

    mutating func project(
        _ messages: [OpenClawChatMessage],
        context: OpenClawChatSourceContext? = nil) -> [UUID: [ChatSourcePreview]]
    {
        func namesSourceTool(_ name: String?) -> Bool {
            guard let name = ChatPayloadDecoding.trimmedNonEmptyString(name) else { return false }
            return Self.sourceTools.contains(name)
        }
        var sourceRuns = Set<String>()
        for message in messages where message.transcriptRunID != nil {
            guard namesSourceTool(message.toolName) || message.content.contains(where: { namesSourceTool($0.name) }),
                  let runID = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptRunID)
            else { continue }
            sourceRuns.insert(runID)
        }
        guard !sourceRuns.isEmpty else {
            self = Self()
            return [:]
        }

        var retained: [UUID: Entry] = [:]
        var rendered: [Candidate: RenderedCandidate] = [:]
        var runs: [String: [Entry]] = [:]
        var changedRuns: Set<String> = []
        var reused: [[(Candidate, RenderedCandidate)]] = []
        var replaced = false
        var previews: [UUID: [ChatSourcePreview]] = [:]
        for message in messages {
            guard let runID = ChatPayloadDecoding.trimmedNonEmptyString(message.transcriptRunID),
                  sourceRuns.contains(runID),
                  ["assistant", "tool", "toolresult", "tool_result"].contains(message.role.lowercased())
            else { continue }
            var entry: Entry
            // Whether the last projection had cards for this row, so its rendered Markdown may be dropped.
            let wasCited: Bool
            if let cached = self.entries[message.id], cached.message == message {
                entry = cached
                wasCited = !cached.links.isEmpty
            } else {
                wasCited = self.entries[message.id]?.links.isEmpty == false
                entry = Entry(
                    message: message,
                    links: message.isCompletedReply ? Self.citations(in: message) : [],
                    results: Self.results(in: message, runID: runID))
                changedRuns.insert(runID)
            }
            if !entry.links.isEmpty {
                let sources = runs[runID] ?? []
                let sourceIDs = sources.map(\.message.id)
                // Cards depend only on this reply, the earlier rows of its run and the context.
                if context != self.context || changedRuns.contains(runID) || entry.sourceIDs != sourceIDs {
                    var used: [(Candidate, RenderedCandidate)] = []
                    entry.previews = Self
                        .previews(links: entry.links, entries: sources, context: context) { candidate in
                            let value = rendered[candidate] ?? self.renderedCandidates[candidate] ?? RenderedCandidate(
                                title: Self.title(candidate.title, source: candidate.name),
                                excerpt: Self.excerpt(candidate.excerpt, source: candidate.name))
                            rendered[candidate] = value
                            used.append((candidate, value))
                            return value
                        }
                    entry.sourceIDs = sourceIDs
                    entry.rendered = used
                    replaced = replaced || wasCited
                } else {
                    reused.append(entry.rendered)
                }
                previews[message.id] = entry.previews.isEmpty ? nil : entry.previews
            }
            retained[message.id] = entry
            runs[runID, default: []].append(entry)
        }
        // Rendered Markdown is kept for exactly the cited replies that remain.
        if replaced || self.entries.values.contains(where: {
            !$0.links.isEmpty && retained[$0.message.id]?.links.isEmpty != false
        }) {
            for pairs in reused {
                rendered.merge(pairs) { current, _ in current }
            }
            self.renderedCandidates = rendered
        } else if self.renderedCandidates.isEmpty {
            self.renderedCandidates = rendered
        } else if !rendered.isEmpty {
            self.renderedCandidates.merge(rendered) { current, _ in current }
        }
        self.entries = retained
        self.context = context
        return previews
    }

    private static func previews(
        links: [URL],
        entries: [Entry],
        context: OpenClawChatSourceContext?,
        render: (Candidate) -> RenderedCandidate) -> [ChatSourcePreview]
    {
        var cited = Set(links.map(Self.key))
        var sources: [String: Sources] = [:]
        var redirects: [String: String] = [:]
        var callNames: [String: String] = [:]
        for entry in entries {
            let message = entry.message
            guard !message.content.contains(where: {
                ($0.isToolCall || $0.isToolResult) && ChatPayloadDecoding.trimmedNonEmptyString($0.runId).map {
                    $0 != message.transcriptRunID
                } == true
            })
            else { continue }
            for call in message.content where call.isToolCall {
                if let id = ChatPayloadDecoding.trimmedNonEmptyString(call.id ?? message.toolCallId),
                   let name = ChatPayloadDecoding.trimmedNonEmptyString(call.name)
                {
                    callNames[id] = name
                }
            }
            for result in entry.results {
                let envelopeName = ChatPayloadDecoding.trimmedNonEmptyString(message.toolName)
                let invocationName = result.callID.flatMap { callNames[$0] }
                guard let name = invocationName ?? envelopeName,
                      Self.sourceTools.contains(name),
                      (result.name ?? invocationName) == name,
                      envelopeName == nil || envelopeName == name
                else { continue }
                for candidate in result.candidates where candidate.name == name &&
                    candidate.keys.contains(where: cited.contains)
                {
                    let canonical = Self.key(candidate.url)
                    var group = sources[canonical] ?? Sources(source: candidate)
                    if name == "web_fetch" {
                        group.source = candidate
                        group.page = candidate
                        group.search = group.search ?? candidate.keys.compactMap { sources[$0]?.search }.first
                        cited.insert(canonical)
                        for key in candidate.keys where key != canonical {
                            redirects[key] = canonical
                        }
                        // A later successful fetch ends the destination's previous redirect.
                        redirects.removeValue(forKey: canonical)
                    } else if group.search?.excerpt == nil {
                        group.search = candidate
                        if group.page == nil { group.source = candidate }
                    }
                    sources[canonical] = group
                }
            }
        }
        var previews: [ChatSourcePreview] = []
        for link in links {
            guard !Self.hasDedicatedCard(link, context: context) else { continue }
            var canonical = Self.key(link)
            var visited = Set<String>()
            while let next = redirects[canonical], visited.insert(canonical).inserted {
                canonical = next
            }
            guard let source = sources[canonical], !Self.hasDedicatedCard(source.source.url, context: context)
            else { continue }
            if let index = previews.firstIndex(where: { Self.key($0.url) == canonical }) {
                previews[index].citedURLs.append(link)
            } else if previews.count < 8 {
                var preview = source.preview(render: render)
                preview.citedURLs = [link]
                previews.append(preview)
            }
        }
        return previews
    }

    private static func results(in message: OpenClawChatMessage, runID: String) -> [Result] {
        guard message.isError != true, message.stopReason != "error", message.stopReason != "aborted" else { return [] }
        if ["tool", "toolresult", "tool_result"].contains(message.role.lowercased()) {
            let text = ChatMessageVisibleText.displayText(in: message, includeThinking: false)
            guard !ChatToolActivity.resultIsError(message.isError, text: text) else { return [] }
            return [Self.result(
                callID: message.toolCallId,
                name: message.toolName,
                details: message.details,
                text: text)]
        }
        guard message.role.lowercased() == "assistant" else { return [] }
        return message.content.filter(\.isToolResult).compactMap { block in
            guard ChatPayloadDecoding.trimmedNonEmptyString(block.runId).map({ $0 == runID }) ?? true,
                  !ChatToolActivity.resultIsError(block.isError, text: block.text)
            else { return nil }
            return Self.result(
                callID: block.id ?? message.toolCallId,
                name: block.name ?? message.toolName,
                details: block.details,
                text: block.text ?? block.content?.stringValue)
        }
    }

    private static func result(callID: String?, name: String?, details: AnyCodable?, text: String?) -> Result {
        let payload: [String: AnyCodable]? = if let details {
            details.dictionaryValue
        } else if let text, text.utf16.count <= 100_000 {
            // A result framed as a whole carries its JSON inside the frame.
            Self.jsonObject(text) ?? Self.frameBody(text).flatMap { Self.jsonObject(String($0)) }
        } else {
            nil
        }
        guard let payload else { return Result(
            callID: ChatPayloadDecoding.trimmedNonEmptyString(callID),
            name: ChatPayloadDecoding.trimmedNonEmptyString(name),
            candidates: []) }
        let kind = payload["kind"]?.stringValue
        let source = kind == "results" || kind == "answer" ? "web_search" : "web_fetch"
        var candidates: [Candidate] = []
        if source == "web_search" {
            let isResults = kind == "results"
            let rows = isResults ? payload["results"] : payload["citations"]
            candidates = (rows?.arrayValue ?? []).prefix(20).compactMap { value in
                guard let row = value.dictionaryValue, let url = Self.url(row["url"]?.stringValue) else { return nil }
                return Candidate(
                    url: url,
                    keys: [Self.key(url)],
                    name: source,
                    title: row["title"]?.stringValue,
                    excerpt: isResults ? row["snippet"]?.stringValue : nil)
            }
        } else if source == "web_fetch", let status = payload["status"]?.doubleValue,
                  status >= 200, status < 300,
                  let requested = Self.url(payload["url"]?.stringValue),
                  let final = Self.url(payload["finalUrl"]?.stringValue)
        {
            candidates = [Candidate(
                url: final,
                keys: [Self.key(requested), Self.key(final)],
                name: source,
                title: payload["title"]?.stringValue,
                excerpt: Self.withoutSpillFooter(
                    payload["text"]?.stringValue,
                    spillPath: payload["spill"]?.dictionaryValue?["path"]?.stringValue))]
        }
        return Result(
            callID: ChatPayloadDecoding.trimmedNonEmptyString(callID),
            name: ChatPayloadDecoding.trimmedNonEmptyString(name),
            candidates: candidates)
    }

    static func citations(in message: OpenClawChatMessage) -> [URL] {
        let text = ChatMessageVisibleText.visibleText(in: message)
        guard !text.isEmpty, text.utf16.count <= 30000 else { return [] }
        return chatPreviewURLs(in: text).compactMap { Self.url($0.absoluteString) }
    }

    private static let externalContentFrame = try? NSRegularExpression(
        pattern: #"(?:^|\n)<<<EXTERNAL_UNTRUSTED_CONTENT id="([a-f0-9]{16})">>>\r?\n"# +
            #"Source: ([^\r\n]+)\r?\n---\r?\n([\s\S]*?)\r?\n"# +
            #"<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>"#)

    private static func jsonObject(_ text: String) -> [String: AnyCodable]? {
        (try? JSONDecoder().decode(AnyCodable.self, from: Data(text.utf8)))?.dictionaryValue
    }

    private static func frameBody(_ value: String) -> Substring? {
        guard let regex = externalContentFrame,
              let match = regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)),
              let bodyRange = Range(match.range(at: 3), in: value)
        else { return nil }
        return value[bodyRange]
    }

    private static func withoutSpillFooter(_ text: String?, spillPath: String?) -> String? {
        guard let text, let spillPath, text.hasSuffix("]") else { return text }
        let start: String.Index
        if let range = text.range(of: "\n\n[", options: .backwards) {
            start = range.lowerBound
        } else if text.hasPrefix("[") {
            start = text.startIndex
        } else {
            return text
        }
        return text[start...].contains(spillPath) ? String(text[..<start]) : text
    }

    private static func prose(_ value: String?, source: String) -> String? {
        guard let value, value.utf16.count <= 100_000 else { return nil }
        // A framed field keeps its source check and loses only the provenance-owned frame (quoted
        // markers remain source prose); an unframed field is the text itself.
        let text: Substring
        if let regex = Self.externalContentFrame,
           let match = regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value))
        {
            guard let nameRange = Range(match.range(at: 2), in: value),
                  value[nameRange] == (source == "web_search" ? "Web Search" : "Web Fetch"),
                  let bodyRange = Range(match.range(at: 3), in: value)
            else { return nil }
            text = value[bodyRange]
        } else if value.contains("<<<EXTERNAL_UNTRUSTED_CONTENT") {
            // An opening marker without its frame is a clipped envelope, not prose.
            return nil
        } else {
            text = value[...]
        }
        return String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(30000))
    }

    private static func inlineText(_ markup: any Markup) -> String {
        if let text = markup as? Markdown.Text { return text.string }
        if let code = markup as? InlineCode { return code.code }
        if markup is SoftBreak || markup is LineBreak { return " " }
        if markup is Markdown.Image || markup is CodeBlock || markup is HTMLBlock || markup is InlineHTML { return "" }
        return markup.children.map(Self.inlineText).joined()
    }

    private static func cleanText(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    private static func title(_ value: String?, source: String) -> String? {
        guard let prose = Self.prose(value, source: source) else { return nil }
        let text = Self.cleanText(Document(parsing: prose).children.map(Self.inlineText).joined(separator: " "))
        return text.isEmpty ? nil : String(text.prefix(180))
    }

    private static func excerpt(_ value: String?, source: String) -> String? {
        guard let prose = Self.prose(value, source: source) else { return nil }
        let document = Document(parsing: prose)
        func paragraphs(_ markup: any Markup) -> [String] {
            if markup is Paragraph { return [Self.cleanText(Self.inlineText(markup))] }
            return markup.children.flatMap(paragraphs)
        }
        let paragraphs = source == "web_fetch"
            ? document.children.compactMap { $0 is Paragraph ? Self.cleanText(Self.inlineText($0)) : nil }
            : paragraphs(document)
        guard let text = paragraphs.first(where: { $0.count >= (source == "web_fetch" ? 60 : 1) }) else { return nil }
        return text.count > 280 ? String(text.prefix(279)).trimmingCharacters(in: .whitespacesAndNewlines) + "…" : text
    }

    fileprivate static func url(_ value: String?) -> URL? {
        guard let value, value.utf16.count <= 2048,
              var components = URLComponents(string: value),
              let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil
        else { return nil }
        components.scheme = scheme
        components.host = host.lowercased()
        if components.path.isEmpty { components.path = "/" }
        if components.port == (scheme == "https" ? 443 : 80) { components.port = nil }
        return components.url
    }

    fileprivate static func key(_ url: URL) -> String {
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        components.fragment = nil
        return components.string!
    }

    private static func hasDedicatedCard(_ url: URL, context: OpenClawChatSourceContext?) -> Bool {
        if self.isGitHubItem(url) { return true }
        return OpenClawChatSessionLink.parse(url, context: context) != nil
    }

    private static func isGitHubItem(_ url: URL) -> Bool {
        guard url.scheme == "https", url.host == "github.com", url.port == nil else { return false }
        let parts = url.path.split(separator: "/")
        return parts.count >= 4 && ["issues", "pull"].contains(parts[2]) &&
            parts[3].range(of: #"^[1-9][0-9]{0,9}$"#, options: .regularExpression) != nil
    }
}
