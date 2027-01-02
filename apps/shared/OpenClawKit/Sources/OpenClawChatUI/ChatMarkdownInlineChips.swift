import Foundation
import Markdown
import SwiftUI

enum ChatInlineChipKind: Hashable, Sendable {
    case file
    case pullRequest
    case issue
    /// A person the message names; drawn with their initials.
    case person(profileID: String)

    var systemImage: String {
        switch self {
        case .file:
            #if os(iOS)
            "doc"
            #else
            "doc.text"
            #endif
        case .pullRequest: "arrow.triangle.pull"
        case .issue: "smallcircle.filled.circle"
        case .person: "person.crop.circle"
        }
    }
}

/// Marks prose runs that render as a file or GitHub item chip.
enum ChatInlineChipAttribute: AttributedStringKey {
    typealias Value = ChatInlineChipKind
    static let name = "OpenClawChatInlineChip"
}

enum ChatInlineSessionAttribute: AttributedStringKey {
    typealias Value = Bool
    static let name = "OpenClawChatInlineSession"
}

/// A file reference `ChatMarkdownInlineChips.decorate` found. The source text stays until the
/// renderer resolves it into a chip, because file links and labels depend on the whole message.
struct ChatInlineFileReference: Hashable, Sendable {
    let path: String
    let line: Int?
    /// Source text after the path, such as a `:42` line suffix.
    let suffix: String
    /// Authored Markdown link labels stay as written.
    let authoredLabel: String?
}

enum ChatInlineFileReferenceAttribute: AttributedStringKey {
    typealias Value = ChatInlineFileReference
    static let name = "OpenClawChatInlineFileReference"
}

/// Inline code that sits on a fill, with the points the fill reaches past its glyphs.
enum ChatInlineCodeInsetAttribute: AttributedStringKey {
    typealias Value = CGFloat
    static let name = "OpenClawChatInlineCodeInset"
}

#if os(iOS)
/// Color sample drawn ahead of a hex value in inline code; the text itself is left as written.
struct ChatInlineCodeSwatch: Hashable, Sendable {
    /// Sample side as a share of the prose size, scaled with Dynamic Type like the code inset.
    static let scale: CGFloat = 0.65
    let color: Color
    let size: CGFloat

    var cornerRadius: CGFloat {
        self.size * 0.27
    }

    /// Room the sample takes ahead of the value: the sample and the gap after it.
    var advance: CGFloat {
        self.size * 1.45
    }
}

enum ChatInlineCodeSwatchAttribute: AttributedStringKey {
    typealias Value = ChatInlineCodeSwatch
    static let name = "OpenClawChatInlineCodeSwatch"

    /// Six-digit hex only, the same rule as the Control UI; anything else stays plain code.
    static func color(for code: AttributedSubstring) -> Color? {
        let text = String(code.characters)
        guard text.utf8.count == 7, text.first == "#" else { return nil }
        let digits = text.dropFirst()
        guard digits.allSatisfy(\.isHexDigit), let rgb = UInt32(digits, radix: 16) else { return nil }
        return Color(
            .sRGB,
            red: Double(rgb >> 16) / 255,
            green: Double((rgb >> 8) & 0xFF) / 255,
            blue: Double(rgb & 0xFF) / 255)
    }
}
#endif

#if os(iOS)
public struct OpenClawChatSessionLinkAvailability: Equatable {
    let unavailable: Set<OpenClawChatSessionLink>
    let check: @MainActor (URL) -> Bool?

    public init(
        unavailable: Set<OpenClawChatSessionLink>,
        check: @escaping @MainActor (URL) -> Bool?)
    {
        self.unavailable = unavailable
        self.check = check
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.unavailable == rhs.unavailable
    }

    @MainActor public func callAsFunction(_ url: URL) -> Bool? {
        self.check(url)
    }
}
#endif

extension EnvironmentValues {
    #if os(iOS)
    @Entry public var openClawChatSessionLinkAvailable: OpenClawChatSessionLinkAvailability?
    #endif
    /// Message bodies turn file references into chips (web enables `fileLinks` only there).
    @Entry var openClawChatMarkdownFileLinks: Bool = false
    /// Shortest unique file labels for the whole message, published by its outermost renderer.
    @Entry var openClawChatMarkdownFileLabels: [String: String]?
    @Entry var openClawChatMarkdownQuoteInk: Color?
}

extension View {
    /// Enables file chips for the Markdown inside this view: use only on message bodies.
    func chatMarkdownFileLinks() -> some View {
        self.environment(\.openClawChatMarkdownFileLinks, true)
    }
}

/// File and GitHub item references in rendered prose.
/// Ports the web detection rules so the same text becomes a chip on both clients.
enum ChatMarkdownInlineChips {
    struct FileTarget: Equatable {
        let path: String
        let line: Int?
    }

    struct GitHubItem: Equatable {
        let kind: ChatInlineChipKind
        let owner: String
        let repo: String
        let number: Int

        var url: URL {
            let path = self.kind == .pullRequest ? "pull" : "issues"
            // Owner and repo are validated to URL-safe characters by `githubItem`/`githubReferences`.
            return URL(string: "https://github.com/\(self.owner)/\(self.repo)/\(path)/\(self.number)")!
        }

        /// ui/src/components/github-link-target.ts:8-12
        var reference: String {
            "\(self.owner)/\(self.repo)#\(self.number)"
        }
    }

    static let fileURLScheme = "openclaw-file"

    // MARK: File grammar (ui/src/components/markdown-file-links.ts:3-38)

    private static let segment = #"[\p{L}\p{M}\p{N}_.@#+-]+"#
    private static let authoredSegment = #"[^/\\:?\p{Cc}]+"#
    private static let scannedExtension = "[A-Za-z][A-Za-z0-9]{0,7}"
    private static let authoredExtension = "[A-Za-z0-9]{1,8}"
    private static let lineSuffix = #":\d{1,6}(?:[-:]\d{1,6})?"#

    private struct Grammar {
        let source: String
        let exact: NSRegularExpression
        let bare: NSRegularExpression
    }

    private static func grammar(extension ext: String, segment: String) -> Grammar {
        let name = "\(segment)\\.\(ext)"
        let prefixed = #"(?:~/|\.\./|\./|/)(?:"# + segment + "/)*" + name
        // A domain-shaped root is ambiguous, not evidence of a workspace file.
        let domain = #"[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)*\.(?:[\p{L}\p{M}]{2,}|[xX][nN]--[A-Za-z0-9-]+)"#
        let unprefixed = "(?!\(domain)/)\(segment)(?:/\(segment))*/\(name)"
        let windows = #"[A-Za-z]:[\\/](?:"# + segment + #"[\\/])*"# + name
        // A reference may not stop early inside a longer token ("logs/app.log.1").
        let end = #"(?!\.?[\p{L}\p{M}\p{N}_])"#
        let multi = "(?:\(prefixed)|\(windows)|\(unprefixed))(?:\(lineSuffix))?\(end)"
        let bareWithLine = "\(name)\(lineSuffix)\(end)"
        return Grammar(
            source: "\(multi)|\(bareWithLine)",
            exact: self.regex("^(?:\(multi)|\(bareWithLine))$"),
            bare: self.regex("^\(segment)\\.(\(self.scannedExtension))$"))
    }

    private static let scannedGrammar = Self.grammar(extension: Self.scannedExtension, segment: Self.segment)
    private static let authoredGrammar = Self.grammar(
        extension: Self.authoredExtension,
        segment: Self.authoredSegment)
    /// Start boundary: ui/src/components/markdown-link-boundary.ts:1-3.
    private static let fileScan = Self.regex(#"(?:^|(?<=[\s(\[{<"'`]))(?:"# + Self.scannedGrammar.source + ")")
    private static let lineSuffixAtEnd = Self.regex(#":(\d{1,6})(?:[-:]\d{1,6})?$"#)
    private static let explicitPathPrefix = Self.regex(#"^(?:~/|\.{1,2}/|/|[A-Za-z]:[\\/])"#)
    private static let hostLocalHref = Self.regex(
        #"^(?:~/|/(?:Users|home|tmp|private/tmp|var/folders|private/var/folders)/|/[A-Za-z]:/|[A-Za-z]:[\\/])"#)
    private static let encodedSeparator = Self.regex("%2[fF]|%5[cC]")
    private static let windowsURLPath = Self.regex("^/[A-Za-z]:/")
    private static let unsafePath = Self.regex(#"\p{Cc}|(?:^|[\\/])\.{0,2}$|[\\/]\.\.?(?=[\\/])"#)
    private static let fileReferenceMarker = CharacterSet(charactersIn: "/\\:")

    /// ui/src/components/markdown-file-links.ts:40-94
    private static let autolinkExtensions: Set<String> = [
        "astro", "bash", "c", "cc", "cfg", "cjs", "conf", "cpp", "cs", "css", "csv", "diff", "fish",
        "go", "h", "hpp", "htm", "html", "ini", "java", "js", "json", "jsonc", "jsx", "kt", "kts",
        "less", "lock", "log", "markdown", "md", "mdx", "mjs", "patch", "plist", "proto", "py", "rb",
        "rs", "scss", "sh", "sql", "svelte", "svg", "swift", "toml", "ts", "tsx", "txt", "vue", "xml",
        "yaml", "yml", "zsh",
    ]

    /// ui/src/components/markdown-file-links.ts:146-180 (`parseMarkdownFileLinkTarget`).
    static func fileTarget(_ raw: String, authored: Bool = false) -> FileTarget? {
        let target = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let grammar = authored ? self.authoredGrammar : self.scannedGrammar
        guard self.matches(grammar.exact, target) || self.isAllowlistedBareFilename(target, grammar.bare)
        else { return nil }
        let parsed = self.splitLineSuffix(target)
        // Unprefixed paths are ambiguous with repository names ("openclaw/openclaw.ai").
        if !authored,
           parsed.path.contains("/"),
           !self.matches(self.explicitPathPrefix, parsed.path),
           !self.autolinkExtensions.contains(self.fileExtension(parsed.path))
        {
            return nil
        }
        return parsed
    }

    private static func relativeFileTarget(_ link: URL) -> FileTarget? {
        guard link.scheme == nil, OpenClawChatSessionLink.parse(link, context: nil) == nil else { return nil }
        let href = link.relativeString.removingPercentEncoding ?? link.relativeString
        return self.fileTarget(href, authored: true) ??
            (self.matches(self.hostLocalHref, href) ? self.splitLineSuffix(href) : nil)
    }

    private static func localFileTarget(_ link: URL) -> FileTarget? {
        guard ["file", "sandbox"].contains(link.scheme?.lowercased()),
              let parts = URLComponents(url: link, resolvingAgainstBaseURL: false),
              ["", "localhost"].contains(parts.host?.lowercased() ?? "")
        else { return nil }
        let encoded = self.splitLineSuffix(parts.percentEncodedPath)
        guard !self.matches(self.encodedSeparator, encoded.path),
              var path = encoded.path.removingPercentEncoding
        else { return nil }
        if self.matches(self.windowsURLPath, path) { path.removeFirst() }
        return self.matches(self.unsafePath, path) ? nil : FileTarget(path: path, line: encoded.line)
    }

    private static func isAllowlistedBareFilename(_ raw: String, _ bare: NSRegularExpression) -> Bool {
        guard !raw.contains("/"), !raw.contains("\\"),
              let match = bare.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
              let range = Range(match.range(at: 1), in: raw)
        else { return false }
        return self.autolinkExtensions.contains(raw[range].lowercased())
    }

    private static func splitLineSuffix(_ raw: String) -> FileTarget {
        guard let match = self.lineSuffixAtEnd.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
              let whole = Range(match.range, in: raw),
              let lineRange = Range(match.range(at: 1), in: raw)
        else { return FileTarget(path: raw, line: nil) }
        return FileTarget(path: String(raw[..<whole.lowerBound]), line: Int(raw[lineRange]))
    }

    private static func fileExtension(_ path: String) -> String {
        guard let dot = path.lastIndex(of: ".") else { return path.lowercased() }
        return path[path.index(after: dot)...].lowercased()
    }

    static func fileURL(for target: FileTarget) -> URL? {
        var components = URLComponents()
        components.scheme = self.fileURLScheme
        components.queryItems = [URLQueryItem(name: "path", value: target.path)] +
            (target.line.map { [URLQueryItem(name: "line", value: String($0))] } ?? [])
        return components.url
    }

    static func fileTarget(from url: URL) -> FileTarget? {
        guard url.scheme == self.fileURLScheme,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let path = items.first(where: { $0.name == "path" })?.value, !path.isEmpty
        else { return nil }
        return FileTarget(path: path, line: items.first { $0.name == "line" }?.value.flatMap { Int($0) })
    }

    /// ui/src/components/file-kind.ts:98-133: colliding basenames keep enough trailing segments to stay distinct.
    static func shortestFileLabels(_ paths: [String]) -> [String: String] {
        let segmentsByPath = Set(paths).map { path in
            (path, path.split(omittingEmptySubsequences: false) { $0 == "/" || $0 == "\\" }.map(String.init))
        }
        var suffixCounts: [[String]: Int] = [:]
        for (_, segments) in segmentsByPath {
            for depth in 1...max(segments.count, 1) {
                suffixCounts[Array(segments.suffix(depth)), default: 0] += 1
            }
        }
        var labels: [String: String] = [:]
        for (path, segments) in segmentsByPath {
            let depth = (1...max(segments.count, 1)).first {
                suffixCounts[Array(segments.suffix($0))] == 1
            } ?? segments.count
            labels[path] = segments.suffix(depth).joined(separator: path.contains("\\") ? "\\" : "/")
        }
        return labels
    }

    // MARK: GitHub items

    private static let githubItemPath = Self.regex(
        #"^/([^/]+)/([^/]+)/(?:issues/([1-9]\d{0,9})|pull/([1-9]\d{0,9})"# +
            #"(?:/(?:files|checks|commits(?:/[a-fA-F\d]{7,40})?))?)/?$"#)
    private static let githubOwner = Self.regex(#"^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$"#, caseInsensitive: true)
    private static let githubRepo = Self.regex(#"^[a-z\d._-]{1,100}$"#, caseInsensitive: true)
    private static let githubRepoReserved = Self.regex(#"^\.{1,2}$|\.(?:git|atom)$"#, caseInsensitive: true)
    private static let githubHosts: Set<String> = ["github.com", "www.github.com", "github.com.", "www.github.com."]

    /// ui/src/components/github-link-eligibility.ts:8-24,42-55.
    static func githubItem(_ url: URL) -> GitHubItem? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = components.host?.lowercased(), self.githubHosts.contains(host)
        else { return nil }
        let path = components.percentEncodedPath
        guard let match = self.githubItemPath.firstMatch(in: path, range: NSRange(path.startIndex..., in: path)),
              let ownerRange = Range(match.range(at: 1), in: path),
              let repoRange = Range(match.range(at: 2), in: path),
              let owner = String(path[ownerRange]).removingPercentEncoding,
              let repo = String(path[repoRange]).removingPercentEncoding,
              self.matches(self.githubOwner, owner),
              self.matches(self.githubRepo, repo),
              !self.matches(self.githubRepoReserved, repo)
        else { return nil }
        guard let numberRange = Range(match.range(at: 3), in: path) ?? Range(match.range(at: 4), in: path),
              let number = Int(path[numberRange])
        else { return nil }
        let kind: ChatInlineChipKind = match.range(at: 3).location != NSNotFound ? .issue : .pullRequest
        return GitHubItem(kind: kind, owner: owner, repo: repo, number: number)
    }

    /// ui/src/components/markdown-github-refs.ts:9-11
    private static let githubRef = Self.regex(
        #"(?<![A-Za-z0-9_.-])(?:([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+))?#([1-9]\d{0,9})(?!\w|[.-]\w)"#)
    private static let githubKeyword = Self.regex(
        #"(PR|pull request|pull|issue|fixes|closes|resolves)\s+$"#,
        caseInsensitive: true)
    private static let qualifiedRepositorySuffix = Self.regex(
        #"(?:^|[\s(\[{"'])([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$"#)
    private static let continuesIntoWord = Self.regex(#"^[.-]\w"#)

    /// ui/src/components/markdown-github-refs.ts:13-23
    private static func qualifiedRepository(_ prefix: String) -> (owner: String, repo: String, length: Int)? {
        let ns = prefix as NSString
        guard let match = self.qualifiedRepositorySuffix.firstMatch(
            in: prefix,
            range: NSRange(location: 0, length: ns.length))
        else { return nil }
        let owner = ns.substring(with: match.range(at: 1))
        let repo = ns.substring(with: match.range(at: 2))
        guard ![owner, repo].contains(where: { $0 == "." || $0 == ".." }) else { return nil }
        return (owner, repo, (owner as NSString).length + (repo as NSString).length + 1)
    }

    /// Repository-qualified item references in one prose run (UTF-16 ranges).
    /// Ports ui/src/components/markdown-github-refs.ts:62-130; unqualified refs stay plain text there too.
    static func githubReferences(in content: String) -> [(range: NSRange, item: GitHubItem)] {
        let ns = content as NSString
        var scannedTo = 0
        var results: [(range: NSRange, item: GitHubItem)] = []
        for match in self.githubRef.matches(in: content, range: NSRange(location: 0, length: ns.length)) {
            guard match.range(at: 2).location != NSNotFound,
                  let number = Int(ns.substring(with: match.range(at: 2)))
            else { continue }
            let start = match.range.location
            let end = NSMaxRange(match.range)
            let qualifier = match.range(at: 1).location == NSNotFound ? nil : ns.substring(with: match.range(at: 1))
            let preceding = ns.substring(with: NSRange(location: scannedTo, length: max(0, start - scannedTo)))
            let direct = self.qualifiedRepository(qualifier ?? preceding)
            if qualifier != nil, direct == nil { continue }
            let keywordEnd = if let direct, qualifier == nil {
                start - direct.length
            } else {
                start
            }
            let keywordSource = ns.substring(with: NSRange(location: scannedTo, length: max(0, keywordEnd - scannedTo)))
            let keywordMatch = self.githubKeyword.firstMatch(
                in: keywordSource,
                range: NSRange(location: 0, length: (keywordSource as NSString).length))
            // A prior number cannot be part of the next adjacent keyword.
            scannedTo = end
            let keywordLength = keywordMatch?.range.length ?? 0
            let keyword = keywordMatch != nil &&
                self.hasLinkBoundaries(ns, start: keywordEnd - keywordLength, end: end)
            guard keyword || direct != nil || match.range(at: 2).length >= 4,
                  self.hasLinkBoundaries(ns, start: keywordEnd, end: end),
                  !self.matches(self.continuesIntoWord, ns.substring(from: end))
            else { continue }
            let repository: (owner: String, repo: String)? = if let direct {
                (direct.owner, direct.repo)
            } else if keyword {
                self.qualifiedRepository(String(preceding.dropLast(keywordLength))
                    .replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression))
                    .map { ($0.owner, $0.repo) }
            } else {
                nil
            }
            guard let repository else { continue }
            // Every pull keyword (PR, pull, pull request) starts with "p"; the rest name issues.
            let keywordText = keywordMatch.map { (keywordSource as NSString).substring(with: $0.range(at: 1)) }
            let kind: ChatInlineChipKind = keyword && keywordText?.lowercased().hasPrefix("p") == true
                ? .pullRequest : .issue
            results.append((
                match.range,
                GitHubItem(kind: kind, owner: repository.owner, repo: repository.repo, number: number)))
        }
        return results
    }

    /// ui/src/components/markdown-link-boundary.ts:5-12
    private static func hasLinkBoundaries(_ value: NSString, start: Int, end: Int) -> Bool {
        if start > 0 {
            let before = value.substring(with: NSRange(location: start - 1, length: 1))
            guard self.isWhitespace(before) || "([{<\"'`".contains(before) else { return false }
        }
        guard end < value.length else { return true }
        let after = value.substring(with: NSRange(location: end, length: 1))
        return self.isWhitespace(after) || ".,;:!?)]}>\"'".contains(after)
    }

    private static func isWhitespace(_ character: String) -> Bool {
        character.unicodeScalars.allSatisfy(CharacterSet.whitespacesAndNewlines.contains)
    }

    // MARK: Decoration

    private enum Mark {
        case github(kind: ChatInlineChipKind, url: URL, label: String)
        case file(ChatInlineFileReference)
        case session(URL)
        case person(String)
    }

    private struct Chip {
        let range: Range<AttributedString.Index>
        let mark: Mark
    }

    #if os(iOS)
    private static let sessionKeyScan = Self.regex(#"agent:[^\s<>"'`]*[^\s<>"'`.,;:!?)}\]]"#)
    #endif

    private nonisolated(unsafe) static let linkDetector = try? NSDataDetector(
        types: NSTextCheckingResult.CheckingType.link.rawValue)

    static func faviconHosts(in excerpt: String) -> Set<String> {
        var hosts = Set<String>()
        func collect(_ node: any Markup) {
            if let link = node as? Markdown.Link {
                if let target = link.destination, let host = URL(string: target)?.host {
                    hosts.insert(host.lowercased())
                }
            } else if let text = node as? Markdown.Text {
                let range = NSRange(text.string.startIndex..., in: text.string)
                for match in self.linkDetector?.matches(in: text.string, range: range) ?? [] {
                    if let host = match.url?.host { hosts.insert(host.lowercased()) }
                }
            } else if !(node is Markdown.Image) {
                for child in node.children {
                    collect(child)
                }
            }
        }
        let processed = ChatMarkdownPreprocessor.preprocess(markdown: excerpt, preserveImagePositions: true)
        func collectBlocks(_ blocks: [ChatMarkdownBlock]) {
            for block in blocks {
                switch block {
                case let .disclosure(details):
                    if let summary = details.summary { collect(Document(parsing: summary)) }
                    collectBlocks(details.blocks)
                case let .quote(nested): collectBlocks(nested)
                case let .prose(text): collect(Document(parsing: text))
                case let .heading(heading): collect(Document(parsing: heading.markdown))
                case let .table(table):
                    for cell in table.header + table.rows.flatMap(\.self) {
                        collect(Document(parsing: cell))
                    }
                case let .list(list): collectList(list)
                case .code, .math, .thematicBreak: break
                }
            }
        }
        func collectList(_ list: ChatMarkdownList) {
            for item in list.items.flatMap(\.content) {
                switch item {
                case let .markdown(text): collectText(text)
                case let .list(nested): collectList(nested)
                case .code: break
                }
            }
        }
        func collectText(_ markdown: String) {
            collectBlocks(ChatMarkdownBlockSegmenter.segments(markdown: markdown, isComplete: true))
        }
        collectText(processed.cleaned)
        for part in processed.parts {
            if case let .text(markdown) = part { collectText(markdown) }
        }
        return hosts
    }

    /// Turns GitHub item references into chips and marks file references in rendered prose.
    /// File references keep their source text: they become chips only where the renderer enables
    /// file links, labelled across the whole message (`resolvingFiles`).
    static func decorate(_ source: AttributedString, isHeading: Bool = false) -> AttributedString {
        var chips: [Chip] = []

        // Authored links: markdown-parser.ts:282-335 (file hrefs) and 459-498 (GitHub item chips).
        for (link, range) in source.runs[\.link] {
            guard let link else { continue }
            let label = String(source[range].characters)
            if let profileID = ChatHumanMentions.profileID(link) {
                chips.append(Chip(range: range, mark: .person(profileID)))
            } else if let item = self.githubItem(link) {
                let generated = label == link.absoluteString
                let runs = source[range].runs
                let plainLabel = runs.count == 1 && !self.isCode(runs.first?.inlinePresentationIntent)
                guard generated || (plainLabel && (label == "#\(item.number)" || label == item.reference))
                else { continue }
                chips.append(Chip(range: range, mark: .github(kind: item.kind, url: link, label: item.reference)))
            } else if let target = self.localFileTarget(link) ?? self.relativeFileTarget(link) {
                // Authored labels stay as written.
                chips.append(Chip(range: range, mark: .file(ChatInlineFileReference(
                    path: target.path,
                    line: target.line,
                    suffix: "",
                    authoredLabel: label))))
            }
        }

        var segmentStart: AttributedString.Index?
        func flushSegment(upTo end: AttributedString.Index) {
            guard let start = segmentStart else { return }
            segmentStart = nil
            chips += self.textChips(in: source, range: start..<end, isHeading: isHeading)
        }
        // Emphasis is transparent to references; links, code and line breaks are not.
        for run in source.runs {
            if run.link != nil {
                flushSegment(upTo: run.range.lowerBound)
            } else if self.isCode(run.inlinePresentationIntent) {
                flushSegment(upTo: run.range.lowerBound)
                if let chip = self.codeChip(in: source, range: run.range) {
                    chips.append(chip)
                }
            } else if segmentStart == nil {
                segmentStart = run.range.lowerBound
            }
        }
        flushSegment(upTo: source.endIndex)

        guard !chips.isEmpty else { return source }
        chips.sort { $0.range.lowerBound < $1.range.lowerBound }

        var output = AttributedString()
        var cursor = source.startIndex
        for chip in chips where chip.range.lowerBound >= cursor {
            output.append(source[cursor..<chip.range.lowerBound])
            switch chip.mark {
            case let .github(kind, url, label):
                var piece = AttributedString(label)
                if let attributes = source[chip.range].runs.first?.attributes {
                    piece.mergeAttributes(attributes)
                }
                piece.inlinePresentationIntent = nil
                piece.link = url
                piece[ChatInlineChipAttribute.self] = kind
                output.append(piece)
            case let .session(url):
                var piece = AttributedString(source[chip.range])
                piece.link = url
                output.append(piece)
            case let .person(profileID):
                var piece = AttributedString(source[chip.range])
                piece.inlinePresentationIntent = nil
                piece[ChatInlineChipAttribute.self] = .person(profileID: profileID)
                output.append(piece)
            case let .file(reference):
                var piece = AttributedString(source[chip.range])
                piece[ChatInlineFileReferenceAttribute.self] = reference
                output.append(piece)
            }
            cursor = chip.range.upperBound
        }
        output.append(source[cursor...])
        return output
    }

    /// Paths of the file references `decorate` marked, in order.
    static func filePaths(in attributed: AttributedString) -> [String] {
        attributed.runs[ChatInlineFileReferenceAttribute.self].compactMap { reference, _ in reference?.path }
    }

    /// Cheap pre-check before parsing nested Markdown just to collect its file references:
    /// every file form needs a separator, a line suffix, a code span or a link destination.
    static func mayContainFileReference(_ markdown: String) -> Bool {
        markdown.unicodeScalars.contains { $0 == "." || $0 == "/" || $0 == "\\" || $0 == "%" || $0 == "&" } &&
            markdown.contains { $0 == "/" || $0 == "\\" || $0 == ":" || $0 == "`" || $0 == "(" }
    }

    /// Inline-only Markdown (table cells) parsed and decorated like prose.
    static func inlineMarkdown(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible)
        return self.decorate((try? AttributedString(markdown: text, options: options)) ?? AttributedString(text))
    }

    /// Turns marked file references into file chips. `labels` holds the message's shortest unique
    /// path suffixes (markdown-parser.ts:378-385); line suffixes stay on the shortened label.
    static func resolvingFiles(in source: AttributedString, labels: [String: String]) -> AttributedString {
        var output = AttributedString()
        var changed = false
        for (reference, range) in source.runs[ChatInlineFileReferenceAttribute.self] {
            guard let reference,
                  let url = self.fileURL(for: FileTarget(path: reference.path, line: reference.line))
            else {
                if !changed, range.upperBound == source.endIndex { break }
                output.append(source[range])
                continue
            }
            changed = true
            var piece = AttributedString(
                reference.authoredLabel ?? (labels[reference.path] ?? reference.path) + reference.suffix)
            if let attributes = source[range].runs.first?.attributes {
                piece.mergeAttributes(attributes)
            }
            // Paths read as code; GitHub items read as prose.
            piece.inlinePresentationIntent = .code
            piece.link = url
            piece[ChatInlineChipAttribute.self] = .file
            output.append(piece)
        }
        return changed ? output : source
    }

    private static func isCode(_ intent: InlinePresentationIntent?) -> Bool {
        intent?.contains(.code) == true
    }

    /// Sets code and strong runs in the given faces. Left to the system, code falls back to the
    /// system monospace at the prose size and strong text to 700, both louder than the line they sit in.
    @MainActor static func restyled(
        _ source: AttributedString,
        fonts: inout ChatMarkdownInlineFonts?,
        environment: EnvironmentValues = EnvironmentValues()) -> AttributedString
    {
        #if os(iOS)
        guard let size = fonts?.size, let textStyle = fonts?.relativeTo else { return source }
        let ink = fonts.flatMap(\.ink)
        let reading = OpenClawChatTypography.Reading.self
        var metrics: UIFontMetrics?
        var codeInset: CGFloat?
        var swatchSize: CGFloat?
        var output = source
        for run in source.runs {
            let isLink = run.link != nil
            if let link = run.link, run[ChatInlineChipAttribute.self] == nil {
                let session = environment.openClawChatSessionLinkAvailable?(link)
                output[run.range][ChatInlineSessionAttribute.self] = session
                if session == false {
                    output[run.range].foregroundColor = OpenClawChatTheme.muted
                } else {
                    output[run.range].underlineStyle = .single
                }
            }
            guard isLink || run.inlinePresentationIntent != nil else { continue }
            let intent = run.inlinePresentationIntent ?? []
            if let ink, !isLink, intent.contains(.strikethrough) {
                output[run.range].foregroundColor = ink.opacity(reading.quietInkOpacity)
            }
            let isCode = intent.contains(.code)
            let isStrong = intent.contains(.stronglyEmphasized)
            guard isCode || isStrong || isLink,
                  var font = fonts?.font(isCode: isCode, isStrong: isStrong, isLink: isLink)
            else { continue }
            if intent.contains(.emphasized) { font = font.italic() }
            output[run.range].font = font
            // The face now carries these; left in place the system would apply its own on top.
            output[run.range].inlinePresentationIntent = intent.subtracting([.code, .stronglyEmphasized, .emphasized])
            guard ink != nil, isCode, run.link == nil, !run.range.isEmpty else { continue }
            let resolvedCodeInset: CGFloat
            if let codeInset {
                resolvedCodeInset = codeInset
            } else {
                let resolvedMetrics = metrics ?? UIFontMetrics(forTextStyle: textStyle.uiTextStyle)
                metrics = resolvedMetrics
                let computed = resolvedMetrics.scaledValue(for: size * reading.inlineCodeInset)
                codeInset = computed
                resolvedCodeInset = computed
            }
            output[run.range][ChatInlineCodeInsetAttribute.self] = resolvedCodeInset
            let swatch = ChatInlineCodeSwatchAttribute.color(for: source[run.range]).map { color in
                let resolvedSwatchSize: CGFloat
                if let swatchSize {
                    resolvedSwatchSize = swatchSize
                } else {
                    let resolvedMetrics = metrics ?? UIFontMetrics(forTextStyle: textStyle.uiTextStyle)
                    metrics = resolvedMetrics
                    let computed = resolvedMetrics.scaledValue(for: size * ChatInlineCodeSwatch.scale)
                    swatchSize = computed
                    resolvedSwatchSize = computed
                }
                return ChatInlineCodeSwatch(color: color, size: resolvedSwatchSize)
            }
            if let swatch { output[run.range][ChatInlineCodeSwatchAttribute.self] = swatch }
            let last = output.characters.index(before: run.range.upperBound)
            output[last..<run.range.upperBound].kern = resolvedCodeInset + (swatch?.advance ?? 0)
            if run.range.lowerBound > output.startIndex {
                let before = output.characters.index(before: run.range.lowerBound)
                output[before..<run.range.lowerBound].kern = resolvedCodeInset
            }
        }
        return output
        #else
        return source
        #endif
    }

    private static func fileReference(_ target: FileTarget, reference: String) -> ChatInlineFileReference {
        ChatInlineFileReference(
            path: target.path,
            line: target.line,
            suffix: String(reference.dropFirst(target.path.count)),
            authoredLabel: nil)
    }

    /// Code spans: whole-span file targets (markdown-parser.ts:353-360) and GitHub item URLs (440-452).
    private static func codeChip(in source: AttributedString, range: Range<AttributedString.Index>) -> Chip? {
        let content = String(source[range].characters)
        #if os(iOS)
        if OpenClawChatSessionLink.key(content) != nil, let url = URL(string: content) {
            return Chip(range: range, mark: .session(url))
        }
        #endif
        if !content.contains(where: \.isWhitespace),
           let url = URL(string: content), let item = self.githubItem(url)
        {
            return Chip(range: range, mark: .github(kind: item.kind, url: url, label: item.reference))
        }
        guard let target = self.fileTarget(content) else { return nil }
        let reference = content.trimmingCharacters(in: .whitespacesAndNewlines)
        return Chip(range: range, mark: .file(self.fileReference(target, reference: reference)))
    }

    private static func textChips(
        in source: AttributedString,
        range: Range<AttributedString.Index>,
        isHeading: Bool) -> [Chip]
    {
        let content = String(source[range].characters)
        let ns = content as NSString
        let whole = NSRange(location: 0, length: ns.length)
        var found: [(range: NSRange, mark: Mark)] = []
        func overlaps(_ candidate: NSRange) -> Bool {
            found.contains { NSIntersectionRange($0.range, candidate).length > 0 }
        }

        // Bare GitHub item URLs are linkified, then chipped with the item reference (markdown-parser.ts:459-490).
        // The chip opens the URL as written, keeping subviews such as /files or #issuecomment anchors.
        if content.contains("github.com") {
            for match in self.linkDetector?.matches(in: content, range: whole) ?? [] {
                guard let url = match.url, let item = self.githubItem(url) else { continue }
                found.append((match.range, .github(kind: item.kind, url: url, label: item.reference)))
            }
        }
        #if os(iOS)
        if content.contains("agent:") {
            for match in self.sessionKeyScan.matches(in: content, range: whole) where !overlaps(match.range) {
                let key = ns.substring(with: match.range)
                guard self.hasLinkBoundaries(ns, start: match.range.location, end: NSMaxRange(match.range)),
                      OpenClawChatSessionLink.key(key) != nil, let url = URL(string: key) else { continue }
                found.append((match.range, .session(url)))
            }
        }
        #endif
        // Headings never carry item references (markdown-github-refs.ts:28-37).
        if !isHeading, content.contains("#") {
            for reference in self.githubReferences(in: content) where !overlaps(reference.range) {
                let item = reference.item
                found.append((reference.range, .github(kind: item.kind, url: item.url, label: item.reference)))
            }
        }
        // Prose references need a path separator or a bare filename's :line suffix (markdown-parser.ts:49,362-385).
        if content.rangeOfCharacter(from: self.fileReferenceMarker) != nil {
            for match in self.fileScan.matches(in: content, range: whole) where !overlaps(match.range) {
                guard self.hasLinkBoundaries(ns, start: match.range.location, end: NSMaxRange(match.range)) else {
                    continue
                }
                let matched = ns.substring(with: match.range)
                guard let target = self.fileTarget(matched) else { continue }
                found.append((match.range, .file(self.fileReference(target, reference: matched))))
            }
        }

        return found.compactMap { match in
            guard let stringRange = Range(match.range, in: content) else { return nil }
            let lower = content.distance(from: content.startIndex, to: stringRange.lowerBound)
            let length = content.distance(from: stringRange.lowerBound, to: stringRange.upperBound)
            let start = source.characters.index(range.lowerBound, offsetBy: lower)
            let end = source.characters.index(start, offsetBy: length)
            return Chip(range: start..<end, mark: match.mark)
        }
    }

    // MARK: Rendering

    /// `fileLabels` is nil where file links are off; marked file references then stay plain text.
    @MainActor static func text(
        _ attributed: AttributedString,
        fileLabels: [String: String]?,
        font: Font,
        environment: EnvironmentValues,
        inlineFonts: inout ChatMarkdownInlineFonts?,
        favicon: (URL) -> CGImage?) -> SwiftUI.Text
    {
        if let run = attributed.runs.first, run.range.upperBound == attributed.endIndex,
           run.inlinePresentationIntent == nil, run.link == nil,
           run[ChatInlineFileReferenceAttribute.self] == nil, run[ChatInlineCodeInsetAttribute.self] == nil
        {
            return SwiftUI.Text(attributed)
        }
        let resolved = fileLabels.map { self.resolvingFiles(in: attributed, labels: $0) } ?? attributed
        // After file references resolve: a resolved path reads as code too.
        let attributed = self.restyled(resolved, fonts: &inlineFonts, environment: environment)
        var text = SwiftUI.Text(verbatim: "")
        var hasChip = false
        for (link, range) in attributed.runs[\.link] {
            if !hasChip, link == nil, range.upperBound == attributed.endIndex { break }
            var slice = self.codeMarkedText(AttributedString(attributed[range]))
            var prefix = SwiftUI.Text(verbatim: "")
            if let link {
                let chip = attributed[range].runs.first?[ChatInlineChipAttribute.self]
                #if os(iOS)
                let kind = chip ?? (fileLabels == nil ? nil : self.githubItem(link)?.kind)
                let session = attributed[range].runs.first?[ChatInlineSessionAttribute.self]
                    .flatMap { fileLabels != nil || !$0 ? $0 : nil }
                let asset: String? = switch kind {
                case .person: nil
                case .file: self.fileTarget(from: link).map { ChatInlineGlyph.fileAsset(for: $0.path) }
                case .pullRequest: "inline-pullRequest"
                case .issue: "inline-issue"
                case nil:
                    if session == nil, fileLabels != nil, ["https", "http"].contains(link.scheme?.lowercased() ?? "") {
                        self.githubHosts.contains(link.host?.lowercased() ?? "") ? "github" : "link"
                    } else {
                        nil
                    }
                }
                if let session {
                    hasChip = true
                    prefix = Text(Image(systemName: session ? "bubble.left" : "lock"))
                        .font(OpenClawChatTypography.caption2)
                        .foregroundStyle(session ? AnyShapeStyle(.tint) : AnyShapeStyle(OpenClawChatTheme.muted))
                        + Text(verbatim: "\u{00A0}")
                } else if let asset {
                    hasChip = true
                    let intent = attributed[range].runs.first?.inlinePresentationIntent
                    let linkedFont = self.linkedFont(font, intent: intent)
                    prefix = ChatInlineGlyph.text(
                        for: asset,
                        font: linkedFont,
                        environment: environment,
                        favicon: asset == "link" ? favicon(link) : nil)
                        + SwiftUI.Text(verbatim: "\u{00A0}")
                }
                if case let .person(profileID) = kind {
                    hasChip = true
                    let label = attributed[range].characters
                    let name = String(label.dropFirst(label.first == "@" ? 1 : 0))
                    slice = ChatInlineGlyph.personText(
                        name,
                        profileID: profileID,
                        font: font,
                        environment: environment)
                } else if fileLabels != nil, kind != nil || session == true {
                    let label = self.resourceLabel(in: attributed, range: range, chip: chip)
                    slice = (Text(verbatim: "\u{202F}") + prefix + Text(label))
                        .customAttribute(ChatInlineResourceMark(link: link))
                    prefix = Text(verbatim: "")
                }
                #else
                if let chip {
                    hasChip = true
                    prefix = SwiftUI.Text(Image(systemName: chip.systemImage)).foregroundStyle(.tint)
                        + SwiftUI.Text(verbatim: "\u{2009}")
                }
                #endif
            }
            text = text + prefix + slice
        }
        return hasChip ? text : self.codeMarkedText(attributed)
    }

    private static func linkedFont(
        _ font: Font,
        intent: InlinePresentationIntent?) -> Font
    {
        var linkedFont = self.isCode(intent) ? font.monospaced() : font
        if intent?.contains(.stronglyEmphasized) == true { linkedFont = linkedFont.bold() }
        if intent?.contains(.emphasized) == true { linkedFont = linkedFont.italic() }
        return linkedFont
    }

    #if os(iOS)
    private static func resourceLabel(
        in attributed: AttributedString,
        range: Range<AttributedString.Index>,
        chip: ChatInlineChipKind?) -> AttributedString
    {
        var label = AttributedString(attributed[range])
        if chip == .pullRequest || chip == .issue, let slash = label.characters.firstIndex(of: "/") {
            label = AttributedString(label[label.characters.index(after: slash)...])
        }
        label.underlineStyle = nil
        let followsPunctuation = range.upperBound < attributed.endIndex &&
            attributed.characters[range.upperBound].isPunctuation
        if let last = label.characters.indices.last {
            label[last...].kern = followsPunctuation ? 1 : 4
        }
        return label
    }
    #endif

    static func codeMarkedText(_ attributed: AttributedString) -> SwiftUI.Text {
        #if os(iOS)
        let runs = attributed.runs[ChatInlineCodeInsetAttribute.self]
        guard runs.contains(where: { $0.0 != nil }) else { return SwiftUI.Text(attributed) }
        return runs.reduce(SwiftUI.Text(verbatim: "")) { text, run in
            let piece = SwiftUI.Text(AttributedString(attributed[run.1]))
            guard let inset = run.0 else { return text + piece }
            let swatch = attributed[run.1].runs.first?[ChatInlineCodeSwatchAttribute.self]
            return text + piece.customAttribute(ChatInlineCodeMark(inset: inset, swatch: swatch))
        }
        #else
        SwiftUI.Text(attributed)
        #endif
    }

    // MARK: Regex helpers

    private static func regex(_ pattern: String, caseInsensitive: Bool = false) -> NSRegularExpression {
        // Patterns are constants; a compile failure is a programming error caught by the tests.
        // swiftlint:disable:next force_try
        try! NSRegularExpression(pattern: pattern, options: caseInsensitive ? [.caseInsensitive] : [])
    }

    private static func matches(_ regex: NSRegularExpression, _ value: String) -> Bool {
        regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)) != nil
    }
}
