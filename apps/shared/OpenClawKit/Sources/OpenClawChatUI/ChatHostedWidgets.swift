import Foundation
import Markdown

extension OpenClawChatMessage {
    func projectingHostedWidgets() -> Self {
        guard self.role.lowercased() == "assistant",
              self.content.contains(where: { $0.text?.contains("[embed") == true })
        else { return self }

        let indices = self.content.indices.filter {
            ChatMessageVisibleText.isVisibleContentType(self.content[$0].type, role: self.role) &&
                self.content[$0].text != nil
        }
        let markdown = indices.compactMap { self.content[$0].text }.joined(separator: "\n")
        guard markdown.trimmingCharacters(in: .whitespacesAndNewlines) == ChatMessageVisibleText.visibleText(in: self)
        else { return self }

        var collector = HostedWidgetCollector(markdown: markdown)
        collector.visit(Document(parsing: markdown))
        guard !collector.references.isEmpty else { return self }

        var result = self
        var ids = Set(self.content.compactMap { $0.preview?.viewId })
        let urls = Set(self.content.compactMap { $0.preview?.url })
        var offset = 0
        var references = collector.references[...]
        for index in indices {
            guard let source = self.content[index].text else { continue }
            let end = offset + source.utf8.count
            defer { offset = end + 1 }
            var text = ""
            var cursor = source.startIndex
            while let ref = references.first, ref.range.lowerBound < end {
                references.removeFirst()
                guard ref.range.lowerBound >= offset, ref.range.upperBound <= end else { return self }
                let start = source.utf8.index(source.startIndex, offsetBy: ref.range.lowerBound - offset)
                guard start >= cursor else { return self }
                text += source[cursor..<start]
                cursor = source.utf8.index(source.startIndex, offsetBy: ref.range.upperBound - offset)
                let path = "/__openclaw__/canvas/documents/\(ref.id)/index.html"
                guard ids.insert(ref.id).inserted, !urls.contains(path) else { continue }
                guard ids.count <= 32 else { return self }
                let preview = OpenClawChatCanvasPreview(
                    kind: "canvas",
                    surface: "assistant_message",
                    render: "url",
                    title: nil,
                    preferredHeight: nil,
                    url: path,
                    viewId: ref.id,
                    sandbox: "strict")
                result.content.append(.init(type: "canvas", preview: preview))
            }
            result.content[index].text = text + source[cursor...]
        }
        return result
    }
}

private struct HostedWidgetCollector: MarkupWalker {
    let markdown: String
    private lazy var sourceMap = ChatMarkdownPreprocessor.MarkdownSourceMap(self.markdown)
    private(set) var references: [(range: Range<Int>, id: String)] = []

    mutating func visitImage(_: Markdown.Image) {}
    mutating func visitLink(_: Markdown.Link) {}

    mutating func visitText(_ text: Markdown.Text) {
        guard let source = text.range, let range = self.sourceMap.range(for: source) else { return }
        for match in self.markdown[range].matches(of: #/\[embed[ \t]+ref="(cv_[a-f0-9]{32})"[ \t]*\/\]/#) {
            guard !ChatMarkdownBlockSyntax.isEscaped(at: match.range.lowerBound, in: self.markdown) else { continue }
            let bytes = self.markdown.utf8
            let start = bytes.distance(from: bytes.startIndex, to: match.range.lowerBound)
            self.references.append((start..<(start + match.0.utf8.count), String(match.1)))
        }
    }
}
