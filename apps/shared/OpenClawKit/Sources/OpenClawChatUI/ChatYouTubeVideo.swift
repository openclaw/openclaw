import Foundation
import Markdown
import Observation

struct ChatYouTubeVideo: Hashable {
    let watch: URL
    let player: URL
    let cover: URL

    init?(_ raw: String?) {
        guard let raw, let url = URLComponents(string: raw), url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil, url.port == nil || url.port == 443,
              let host = url.host?.lowercased() else { return nil }
        let query = url.queryItems ?? []
        var fragment = URLComponents()
        fragment.percentEncodedQuery = url.percentEncodedFragment
        let times = fragment.queryItems?.filter { $0.name == "t" } ?? []
        guard times.count <= 1, ["v", "t", "start"].allSatisfy({ key in query.count { $0.name == key } <= 1 })
        else { return nil }
        let page = ["youtube.com", "www.youtube.com", "m.youtube.com"].contains(host)
        let path = url.percentEncodedPath
        let id: String
        if page, path == "/watch", let value = query.first(where: { $0.name == "v" })?.value {
            id = value
        } else {
            guard !query.contains(where: { $0.name == "v" }) else { return nil }
            var parts = path.split(separator: "/", omittingEmptySubsequences: false)
            guard parts.first?.isEmpty == true else { return nil }
            parts.removeFirst()
            if parts.last?.isEmpty == true { parts.removeLast() }
            switch (host, parts.count, parts.first) {
            case ("youtu.be", 1, _): break
            case (_, 2, "embed")
                where page || ["youtube-nocookie.com", "www.youtube-nocookie.com"].contains(host): break
            case (_, 2, "shorts"), (_, 2, "live"): guard page else { return nil }
            default: return nil
            }
            guard let last = parts.last else { return nil }
            id = String(last)
        }
        guard id.wholeMatch(of: /[A-Za-z0-9_-]{11}/) != nil else { return nil }
        let start = query.first { $0.name == "start" } ?? query.first { $0.name == "t" } ?? times.first
        guard let seconds = Self.startSeconds(start) else { return nil }
        guard var watch = URL(string: "https://www.youtube.com/watch?v=\(id)"),
              let cover = URL(string: "https://i.ytimg.com/vi/\(id)/hqdefault.jpg"),
              var player = URL(string: "https://www.youtube-nocookie.com/embed/\(id)?playsinline=1&autoplay=1")
        else { return nil }
        if seconds > 0 {
            watch.append(queryItems: [URLQueryItem(name: "t", value: String(seconds))])
            player.append(queryItems: [URLQueryItem(name: "start", value: String(seconds))])
        }
        self.watch = watch
        self.cover = cover
        self.player = player
    }

    private static func startSeconds(_ start: URLQueryItem?) -> Int? {
        var seconds = 0
        if let start {
            guard let value = start.value, !value.isEmpty else { return nil }
            if value.wholeMatch(of: /[0-9]+/) != nil, let number = Int(value) {
                seconds = number
            } else {
                guard let match = value.lowercased().wholeMatch(of: /(?:([0-9]+)h)?(?:([0-9]+)m)?(?:([0-9]+)s)?/)
                else { return nil }
                for (unit, multiplier) in [(match.1, 3600), (match.2, 60), (match.3, 1)] {
                    guard let unit else { continue }
                    guard let number = Int(unit), number <= (9_007_199_254_740_991 - seconds) / multiplier
                    else { return nil }
                    seconds += number * multiplier
                }
            }
            guard seconds <= 9_007_199_254_740_991 else { return nil }
        }
        return seconds
    }
}

extension OpenClawChatCanvasPreview {
    var youTubeVideo: ChatYouTubeVideo? {
        guard self.kind == "canvas", self.surface == "assistant_message", self.render == "url", self.mcpApp == nil
        else { return nil }
        return ChatYouTubeVideo(self.url)
    }

    var isInlinePreview: Bool {
        #if os(iOS)
        self.inlineWidgetPath != nil || self.youTubeVideo != nil
        #else
        self.inlineWidgetPath != nil
        #endif
    }
}

extension OpenClawChatMessage {
    func presentingYouTubeEmbeds(restoredFromCache: Bool) -> OpenClawChatMessage {
        guard !restoredFromCache, self.role == "assistant", self.sourceMetadata?.catalogSource != true
        else { return self }
        let projected = ChatMarkdownPreprocessor.projectYouTubeEmbeds(self.content)
        guard projected != self.content else { return self }
        var message = self
        message.content = projected
        return message
    }
}

extension ChatMarkdownPreprocessor {
    static func projectYouTubeEmbeds(_ content: [OpenClawChatMessageContent]) -> [OpenClawChatMessageContent] {
        guard content.contains(where: { $0.text?.localizedCaseInsensitiveContains("[embed") == true })
        else { return content }
        let structured = content.indices
            .filter { content[$0].type == "canvas" && content[$0].preview?.youTubeVideo != nil }
        var usedPreviews = Set<Int>()
        var emitted = Set<URL>()
        var requested = Set<URL>()
        for text in content.compactMap({ $0.type == "text" ? $0.text : nil }) {
            _ = self.stripYouTubeTags(in: text) { video, _ in requested.insert(video.watch) }
        }
        let parts = content.map { item -> [OpenClawChatMessageContent] in
            guard item.type == "text", let text = item.text,
                  text.localizedCaseInsensitiveContains("[embed") else { return [item] }
            var previews: [OpenClawChatMessageContent] = []
            let stripped = self.stripYouTubeTags(in: text) { video, title in
                let sameVideo = structured.filter { content[$0].preview?.youTubeVideo?.cover == video.cover }
                let unused = sameVideo.filter { !usedPreviews.contains($0) }
                let exact = unused.first { content[$0].preview?.youTubeVideo?.watch == video.watch }
                let fallback = unused.first { index in
                    content[index].preview?.youTubeVideo.map { !requested.contains($0.watch) } ?? false
                }
                if let index = exact ?? fallback, let watch = content[index].preview?.youTubeVideo?.watch {
                    usedPreviews.insert(index)
                    emitted.insert(watch)
                    emitted.insert(video.watch)
                    previews.append(content[index])
                    return
                }
                guard emitted.insert(video.watch).inserted else { return }
                previews.append(OpenClawChatMessageContent(
                    type: "canvas",
                    preview: OpenClawChatCanvasPreview(
                        kind: "canvas",
                        surface: "assistant_message",
                        render: "url",
                        title: title,
                        preferredHeight: nil,
                        url: video.watch.absoluteString,
                        viewId: nil,
                        sandbox: sameVideo.first.flatMap { content[$0].preview?.sandbox })))
            }
            guard let stripped else { return [item] }
            var prose = item
            prose.text = stripped
            return (stripped.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? [] : [prose]) + previews
        }
        return content.indices.flatMap { usedPreviews.contains($0) ? [] : parts[$0] }
    }

    /// Removes each recognized YouTube tag outside code, links and HTML, in order. Returns nil when none matched.
    private static func stripYouTubeTags(
        in text: String,
        found: (ChatYouTubeVideo, String?) -> Void) -> String?
    {
        let map = MarkdownSourceMap(text)
        var protected: [Range<String.Index>] = []
        func collect(_ node: any Markup) {
            if node is Markdown.CodeBlock || node is Markdown.InlineCode || node is Markdown.HTMLBlock ||
                node is Markdown.Link || node is Markdown.Image ||
                node.children.contains(where: { $0 is Markdown.InlineHTML })
            {
                if let source = node.range, let range = map.range(for: source) { protected.append(range) }
            } else {
                for child in node.children {
                    collect(child)
                }
            }
        }
        collect(Document(parsing: text))
        func isLive(_ range: Range<String.Index>) -> Bool {
            !protected.contains(where: { $0.overlaps(range) }) &&
                !ChatMarkdownBlockSyntax.isEscaped(at: range.lowerBound, in: text)
        }
        var tags = text.matches(of: /(?i)\[embed\s+([^\]]*?)\/\]/).map { ($0.range, String($0.1)) }
        for opener in text.matches(of: /(?i)\[embed\s+([^\]]*?[^\]\/]|)\]/) where isLive(opener.range) {
            guard let close = text[opener.range.upperBound...].ranges(of: /(?i)\[\/embed\]/)
                .first(where: isLive) else { continue }
            tags.append((opener.range.lowerBound..<close.upperBound, String(opener.1)))
        }
        var remaining = text[...]
        var stripped = ""
        for (range, rawAttributes) in tags.filter({ isLive($0.0) }).sorted(by: { $0.0.lowerBound < $1.0.lowerBound })
            where range.lowerBound >= remaining.startIndex
        {
            var attributes: [String: String] = [:]
            for attr in rawAttributes.matches(of: /(?:^|\s+)([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/) {
                attributes[attr.1.lowercased()] = (attr.2 ?? attr.3)
                    .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            }
            guard attributes["target"] == nil || attributes["target"] == "assistant_message",
                  let video = ChatYouTubeVideo(attributes["url"]) else { continue }
            stripped += remaining[..<range.lowerBound]
            remaining = text[range.upperBound...]
            found(video, attributes["title"])
        }
        return remaining.startIndex == text.startIndex ? nil : stripped + remaining
    }
}

@MainActor @Observable
final class ChatYouTubePlayback: ChatMediaPlaybackOwner {
    private(set) var activeCard: UUID?

    func claim() -> Int {
        ChatMediaPlaybackCoordinator.shared.claimPlaybackIntent()
    }

    func isCurrent(_ intent: Int) -> Bool {
        ChatMediaPlaybackCoordinator.shared.isCurrentIntent(intent)
    }

    @discardableResult
    func start(_ card: UUID, intent: Int? = nil) -> Bool {
        guard ChatMediaPlaybackCoordinator.shared.activate(self, intent: intent) else { return false }
        self.activeCard = card
        return true
    }

    func stop(_ card: UUID) {
        guard self.activeCard == card else { return }
        self.activeCard = nil
        ChatMediaPlaybackCoordinator.shared.release(self)
    }

    func stopForMediaPlaybackInterruption() {
        self.activeCard = nil
    }
}
