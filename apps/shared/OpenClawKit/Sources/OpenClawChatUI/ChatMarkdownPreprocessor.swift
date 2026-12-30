import Foundation
import Markdown

enum ChatMarkdownPreprocessor {
    /// Provenance marker appended to every OpenClaw-injected inbound context header.
    /// Keep byte-identical with `src/auto-reply/reply/inbound-context-marker.ts` INBOUND_CONTEXT_MARKER.
    private static let inboundContextMarker = "\u{27E6}openclaw:ctx\u{27E7}"

    private static let contextHeader =
        "Context: \(inboundContextMarker)"
    private static let envelopeChannels = [
        "WebChat",
        "WhatsApp",
        "Telegram",
        "Signal",
        "Slack",
        "Discord",
        "Google Chat",
        "iMessage",
        "Teams",
        "Matrix",
        "Zalo",
        "Zalo Personal",
    ]

    private static let messageIdHintPattern = #"^\s*\[message_id:\s*[^\]]+\]\s*$"#
    private static let markdownLiteralPunctuation = CharacterSet(
        charactersIn: "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")

    private struct MarkdownImageOccurrence {
        let range: Range<String.Index>
        let label: String
        let source: String
        let blockEnd: String.Index
    }

    /// Maps swift-markdown's 1-based UTF-8 source locations back into the
    /// original String without normalizing line endings or Unicode first.
    struct MarkdownSourceMap {
        private let markdown: String
        private let lineStarts: [String.Index]

        init(_ markdown: String) {
            self.markdown = markdown
            var lineStarts = [markdown.startIndex]
            let bytes = markdown.utf8
            for byteIndex in bytes.indices {
                let byte = bytes[byteIndex]
                guard byte == 0x0A || byte == 0x0D else { continue }

                let nextByteIndex = bytes.index(after: byteIndex)
                // CommonMark counts CRLF as one line ending. Record the next
                // line at LF, not at the midpoint of the two-byte sequence.
                if byte == 0x0D,
                   nextByteIndex < bytes.endIndex,
                   bytes[nextByteIndex] == 0x0A
                {
                    continue
                }
                if let lineStart = String.Index(nextByteIndex, within: markdown) {
                    lineStarts.append(lineStart)
                }
            }
            self.lineStarts = lineStarts
        }

        func range(for sourceRange: SourceRange) -> Range<String.Index>? {
            guard let lowerBound = self.index(for: sourceRange.lowerBound),
                  let upperBound = self.index(for: sourceRange.upperBound),
                  lowerBound <= upperBound
            else {
                return nil
            }
            return lowerBound..<upperBound
        }

        private func index(for location: SourceLocation) -> String.Index? {
            guard location.line > 0,
                  location.column > 0,
                  self.lineStarts.indices.contains(location.line - 1)
            else {
                return nil
            }

            let bytes = self.markdown.utf8
            guard let lineStart = self.lineStarts[location.line - 1].samePosition(in: bytes),
                  let byteIndex = bytes.index(
                      lineStart,
                      offsetBy: location.column - 1,
                      limitedBy: bytes.endIndex),
                  let stringIndex = String.Index(byteIndex, within: self.markdown)
            else {
                return nil
            }

            // A malformed dependency range must not spill into the next line.
            if self.lineStarts.indices.contains(location.line),
               stringIndex >= self.lineStarts[location.line]
            {
                return nil
            }
            return stringIndex
        }
    }

    static func lastPreviewLink(
        in excerpt: String,
        continuation: Substring = "") -> (range: Range<String.Index>, label: String)?
    {
        guard excerpt.contains("[") else { return nil }
        func parsed(_ input: String) -> (range: Range<String.Index>, label: String)? {
            let source = MarkdownSourceMap(input)
            func last(_ node: any Markup) -> (Range<String.Index>, String)? {
                if node is Markdown.Link || node is Markdown.Image,
                   let positions = node.range, let range = source.range(for: positions),
                   range.lowerBound < excerpt.endIndex,
                   let inline = node as? any InlineMarkup
                {
                    let label = inline.children.map { child in
                        (child as? InlineCode)?.code ?? (child as? any InlineMarkup)?.plainText ?? ""
                    }.joined()
                    return (range, ChatMarkdownPreprocessor.markdownEscapedLiteral(label))
                }
                for child in node.children.reversed() {
                    if let link = last(child) { return link }
                }
                return nil
            }
            return last(Document(parsing: input))
        }
        let complete = parsed(excerpt)
        let tail = excerpt[(complete?.range.upperBound ?? excerpt.startIndex)...]
        if tail.contains("["), !continuation.isEmpty {
            let probe = String(decoding: continuation.utf16.prefix(4096), as: UTF16.self)
            if let link = parsed(excerpt + probe), link.range.upperBound > excerpt.endIndex {
                return link
            }
        }
        return complete
    }

    static func accessibleExcerpt(_ prefix: String, from candidate: String, labelOnly: Bool = false) -> String {
        guard prefix.contains("["), candidate.hasPrefix(prefix) else { return prefix }
        let boundary = candidate.index(candidate.startIndex, offsetBy: prefix.count)
        let source = MarkdownSourceMap(candidate)
        var result = ""
        var cursor = candidate.startIndex
        func visibleLabel(_ node: any Markup) -> String {
            guard let range = node.range.flatMap({ source.range(for: $0) }),
                  range.lowerBound < boundary else { return "" }
            if range.upperBound <= boundary, let inline = node as? any InlineMarkup { return inline.plainText }
            let visible = candidate[range.lowerBound..<boundary]
            if node is InlineCode { return String(visible.drop(while: { $0 == "`" })) }
            if let text = node as? Markdown.Text {
                if text.string.hasPrefix(visible) { return String(visible) }
                let options = AttributedString
                    .MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                let decoded = try? AttributedString(markdown: String(visible), options: options)
                guard let decoded, text.string.hasPrefix(String(decoded.characters)) else { return String(visible) }
                return String(decoded.characters)
            }
            return node.children.map(visibleLabel).joined()
        }
        func collect(_ node: any Markup) {
            if let link = node as? Markdown.Link, let range = link.range.flatMap({ source.range(for: $0) }),
               range.lowerBound >= cursor, range.lowerBound < boundary
            {
                result += candidate[cursor..<range.lowerBound]
                let raw = candidate[range]
                if labelOnly, range.upperBound > boundary {
                    result += self.markdownEscapedLiteral(visibleLabel(link))
                } else if let destination = link.destination, raw.hasSuffix("]") || range.upperBound > boundary {
                    let label = visibleLabel(link)
                    let target = destination.replacingOccurrences(of: "\\", with: "\\\\")
                        .replacingOccurrences(of: "&", with: "&amp;")
                        .replacingOccurrences(of: "<", with: "\\<")
                        .replacingOccurrences(of: ">", with: "\\>")
                    result += "[\(self.markdownEscapedLiteral(label))](<\(target)>)"
                } else {
                    result += raw
                }
                cursor = range.upperBound
                return
            }
            for child in node.children {
                collect(child)
            }
        }
        collect(Document(parsing: candidate))
        if cursor < boundary { result += candidate[cursor..<boundary] }
        return result
    }

    private struct MarkdownImageCollector: MarkupWalker {
        private let markdown: String
        private lazy var sourceMap = MarkdownSourceMap(self.markdown)
        private(set) var images: [MarkdownImageOccurrence] = []

        init(markdown: String) {
            self.markdown = markdown
        }

        mutating func visitImage(_ image: Markdown.Image) {
            guard let sourceRange = image.range,
                  let range = self.sourceMap.range(for: sourceRange)
            else {
                return
            }
            var block: any Markup = image
            while let parent = block.parent, parent.parent != nil {
                block = parent
            }
            let blockEnd = block.range.flatMap { self.sourceMap.range(for: $0)?.upperBound }
            self.images.append(MarkdownImageOccurrence(
                range: range,
                label: image.plainText,
                source: image.source ?? "",
                blockEnd: max(blockEnd ?? range.upperBound, range.upperBound)))
        }
    }

    struct InlineImage: Identifiable {
        let id = UUID()
        let label: String
        let image: OpenClawPlatformImage?
        var original: Data?
        var mimeType: String?
    }

    enum Part {
        case text(String)
        case image(InlineImage)
    }

    struct Result {
        let cleaned: String
        let images: [InlineImage]
        var parts: [Part] = []
    }

    static func preprocess(
        markdown raw: String,
        extractImages: Bool = true,
        preserveImagePositions: Bool = false,
        stripsTransport: Bool = true) -> Result
    {
        let withoutTransport: String
        if stripsTransport {
            let withoutEnvelope = self.stripEnvelope(raw)
            let withoutMessageIdHints = self.stripMessageIdHints(withoutEnvelope)
            let withoutContextBlocks = self.stripInboundContextBlocks(withoutMessageIdHints)
            withoutTransport = self.stripPrefixedTimestamps(withoutContextBlocks)
        } else {
            withoutTransport = raw
        }
        // cmark replaces NUL with U+FFFD before computing UTF-8 source columns.
        // Use those same bytes for range mapping and the downstream renderer.
        let markdown = withoutTransport.replacingOccurrences(of: "\0", with: "\u{FFFD}")
        guard markdown.contains("![") else {
            return Result(cleaned: self.normalize(markdown), images: [])
        }

        // Only structural CommonMark images are renderable. A document-wide
        // regex also matches examples inside code and escaped user text.
        var collector = MarkdownImageCollector(markdown: markdown)
        collector.visit(Document(parsing: markdown))
        guard !collector.images.isEmpty else {
            return Result(cleaned: self.normalize(markdown), images: [])
        }

        if preserveImagePositions {
            var parts: [Part] = []
            var text = ""
            var pending: [InlineImage] = []
            var start = markdown.startIndex
            var blockEnd: String.Index?
            func closeBlock() {
                guard let end = blockEnd else { return }
                text.append(contentsOf: markdown[start..<end])
                start = end
                blockEnd = nil
                guard !pending.isEmpty else { return }
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    parts.append(.text(self.normalize(text)))
                }
                text = ""
                parts += pending.map(Part.image)
                pending = []
            }
            for occurrence in collector.images {
                if let end = blockEnd, occurrence.range.lowerBound >= end { closeBlock() }
                text.append(contentsOf: markdown[start..<occurrence.range.lowerBound])
                start = occurrence.range.upperBound
                blockEnd = max(blockEnd ?? occurrence.blockEnd, occurrence.blockEnd)
                if let payload = self.inlineImagePayload(occurrence.source) {
                    let mime = occurrence.source.dropFirst(5).prefix { $0 != ";" }
                    pending.append(self.inlineImage(
                        label: occurrence.label,
                        payload: payload,
                        mime: String(mime)))
                } else {
                    let label = self.fallbackImageLabel(occurrence.label)
                    if let url = URL(string: occurrence.source), ["http", "https"].contains(url.scheme?.lowercased()),
                       url.host != nil
                    {
                        text += "[\(label)](<\(url.absoluteString)>)"
                    } else {
                        text += label
                    }
                }
            }
            closeBlock()
            text.append(contentsOf: markdown[start...])
            if parts.isEmpty { return Result(cleaned: self.normalize(text), images: []) }
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                parts.append(.text(self.normalize(text)))
            }
            return Result(cleaned: "", images: [], parts: parts)
        }

        var images: [InlineImage] = []
        let cleaned = NSMutableString(string: markdown)

        for occurrence in collector.images.reversed() {
            let range = NSRange(occurrence.range, in: markdown)
            if let payload = self.inlineImagePayload(occurrence.source) {
                if extractImages { images.append(self.inlineImage(label: occurrence.label, payload: payload)) }
                cleaned.replaceCharacters(in: range, with: "")
            } else {
                cleaned.replaceCharacters(
                    in: range,
                    with: self.fallbackImageLabel(occurrence.label))
            }
        }

        return Result(cleaned: self.normalize(cleaned as String), images: images.reversed())
    }

    private static func inlineImagePayload(_ source: String) -> Substring? {
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comma = trimmed.firstIndex(of: ","),
              trimmed[..<comma].range(
                  of: #"^data:image\/[^;]+;base64$"#,
                  options: [.regularExpression, .caseInsensitive]) != nil
        else {
            return nil
        }

        return trimmed[trimmed.index(after: comma)...]
    }

    private static func inlineImage(label: String, payload: Substring, mime: String? = nil) -> InlineImage {
        let data = Data(base64Encoded: String(payload))
        let image = data.flatMap(OpenClawPlatformImage.init(data:))
        return InlineImage(label: label, image: image, original: mime == nil ? nil : data, mimeType: mime)
    }

    private static func fallbackImageLabel(_ label: String) -> String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return self.markdownEscapedLiteral(trimmed.isEmpty ? "image" : trimmed)
    }

    private static func markdownEscapedLiteral(_ value: String) -> String {
        var escaped = ""
        escaped.reserveCapacity(value.utf8.count)
        for scalar in value.unicodeScalars {
            if self.markdownLiteralPunctuation.contains(scalar) {
                escaped.append("\\")
            }
            escaped.unicodeScalars.append(scalar)
        }
        return escaped
    }

    private static func stripEnvelope(_ raw: String) -> String {
        guard let closeIndex = raw.firstIndex(of: "]"),
              raw.first == "["
        else {
            return raw
        }
        let header = String(raw[raw.index(after: raw.startIndex)..<closeIndex])
        guard self.looksLikeEnvelopeHeader(header) else {
            return raw
        }
        return String(raw[raw.index(after: closeIndex)...])
    }

    private static func looksLikeEnvelopeHeader(_ header: String) -> Bool {
        if header.range(of: #"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\b"#, options: .regularExpression) != nil {
            return true
        }
        if header.range(of: #"\d{4}-\d{2}-\d{2} \d{2}:\d{2}\b"#, options: .regularExpression) != nil {
            return true
        }
        return self.envelopeChannels.contains(where: { header.hasPrefix("\($0) ") })
    }

    private static func stripMessageIdHints(_ raw: String) -> String {
        guard raw.contains("[message_id:") else {
            return raw
        }
        let lines = raw.replacingOccurrences(of: "\r\n", with: "\n").split(
            separator: "\n",
            omittingEmptySubsequences: false)
        let filtered = lines.filter { line in
            String(line).range(of: self.messageIdHintPattern, options: .regularExpression) == nil
        }
        guard filtered.count != lines.count else {
            return raw
        }
        return filtered.map(String.init).joined(separator: "\n")
    }

    private static func stripInboundContextBlocks(_ raw: String) -> String {
        guard raw.contains(self.inboundContextMarker) else {
            return raw
        }

        let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n")
        var lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).makeIterator()
        var outputLines: [String] = []
        while let currentLine = lines.next() {
            let trimmed = currentLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed == self.contextHeader { break }
            if trimmed.count > self.inboundContextMarker.count, trimmed.hasSuffix(self.inboundContextMarker) {
                let firstBodyLine = lines.next()?.trimmingCharacters(in: .whitespacesAndNewlines)
                let terminator = firstBodyLine == "```json" ? "```" : ""
                // A context body owns every line through its closing fence or
                // first prose blank, including any marker-looking text inside.
                if firstBodyLine != terminator {
                    while let bodyLine = lines.next() {
                        if bodyLine.trimmingCharacters(in: .whitespacesAndNewlines) == terminator { break }
                    }
                }
            } else {
                outputLines.append(String(currentLine))
            }
        }

        return outputLines
            .joined(separator: "\n")
            .replacingOccurrences(of: #"^\n+"#, with: "", options: .regularExpression)
    }

    private static func stripPrefixedTimestamps(_ raw: String) -> String {
        let pattern = #"(?m)^\[[A-Za-z]{3}\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(?:GMT|UTC)[+-]?\d{0,2}\]\s*"#
        return raw.replacingOccurrences(of: pattern, with: "", options: .regularExpression)
    }

    private static func normalize(_ raw: String) -> String {
        let markdown = raw.replacingOccurrences(of: "\r\n", with: "\n")
        guard markdown.contains("\n\n\n") else {
            return markdown.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        func normalizeProse(_ prose: Substring) -> String {
            prose.replacingOccurrences(of: "\n\n\n", with: "\n\n")
                .replacingOccurrences(of: "\n\n\n", with: "\n\n")
        }

        let sourceMap = MarkdownSourceMap(markdown)
        var remaining = markdown[...]
        var output = ""
        func preserveCode(in node: any Markup) {
            if node is Markdown.CodeBlock, let source = node.range, let range = sourceMap.range(for: source) {
                output += normalizeProse(remaining[..<range.lowerBound])
                output += markdown[range]
                remaining = markdown[range.upperBound...]
                return
            }
            for child in node.children {
                preserveCode(in: child)
            }
        }
        preserveCode(in: Document(parsing: markdown))
        output += normalizeProse(remaining)
        return output.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
