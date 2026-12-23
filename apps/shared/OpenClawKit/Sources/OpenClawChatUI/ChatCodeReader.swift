#if os(iOS)
import OpenClawKit
import SwiftUI
import UIKit

/// A whole code block as selectable text. Long lines wrap under their own indentation.
struct ChatCodeReader: View {
    let block: ChatCodeBlock

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var text: ChatCodeReaderText?

    private struct Input: Hashable {
        let code: String
        let language: String?
        let dynamicTypeSize: DynamicTypeSize
    }

    var body: some View {
        ChatCodeReaderTextView(text: self.text)
            .task(id: Input(
                code: self.block.code,
                language: self.block.language,
                dynamicTypeSize: self.dynamicTypeSize))
            {
                let (code, language) = (self.block.code, self.block.language)
                let font = OpenClawChatTypography.codeReaderFont
                let text = await Task.detached(priority: .userInitiated) {
                    ChatCodeReaderText(code: code, language: language, font: font)
                }.value
                guard !Task.isCancelled else { return }
                self.text = text
            }
    }
}

/// Built off the main thread, then only read.
struct ChatCodeReaderText: @unchecked Sendable {
    static let maxHighlightedBytes = 200_000
    static let tabWidth = 4
    private static let continuationIndent = 2
    private static let maxIndent = 16

    let value: NSAttributedString
    /// False when the code has zero-width spaces of its own; it then wraps without added marks.
    let hasMarks: Bool

    init(code: String, language: String?, font: UIFont) {
        let text = NSMutableAttributedString()
        var breaker = Breaker()
        let hasMarks = !code.contains(Self.breakMark)
        func append(_ part: String, color: UIColor?) {
            text.append(NSAttributedString(string: hasMarks ? breaker.mark(part) : part, attributes: [
                .font: font,
                .foregroundColor: color ?? OpenClawIOSBrand.text,
            ]))
        }
        if let language = ChatCodeHighlighter.language(for: language), code.utf8.count <= Self.maxHighlightedBytes {
            for token in ChatCodeHighlighter.tokens(code: code, language: language) {
                append(token.text, color: ChatCodeSyntaxPalette.uiColor(for: token.kind))
            }
        } else {
            append(code, color: nil)
        }
        let column = NSAttributedString(string: "0", attributes: [.font: font]).size().width
        var styles: [Int: NSParagraphStyle] = [:]
        let source = text.string as NSString
        let mark = Self.breakMark.utf16.first
        var start = 0
        var indent = 0
        while start < source.length {
            let line = source.lineRange(for: NSRange(location: start, length: 0))
            let continues = hasMarks && start > 1 && source.character(at: start - 2) == mark
            if !continues { indent = Self.indent(of: source, in: line) }
            let key = continues ? -1 - indent : indent
            let style = styles[key] ?? Self.style(indent: indent, continues: continues, column: column, font: font)
            styles[key] = style
            text.addAttribute(.paragraphStyle, value: style, range: line)
            start = NSMaxRange(line)
        }
        self.value = text
        self.hasMarks = hasMarks
    }

    static let breakMark: Character = "\u{200B}"

    /// A line this long lays out as several paragraphs; TextKit lays out whole paragraphs, and a minified
    /// file is one line.
    private static let maxParagraph = 1000

    /// Lets a long call or path wrap after `(`, `,` and `/` instead of inside a word.
    struct Breaker {
        private var previous: Character?
        private var length = 0

        mutating func mark(_ code: String) -> String {
            var output = ""
            output.reserveCapacity(code.utf8.count + code.utf8.count / 8)
            for character in code {
                let canBreak = switch (self.previous, character) {
                case ("(", ")"), ("/", "/"), (_, " "), (_, "\n"), (_, "\r\n"): false
                case ("(", _), (",", _), ("/", _): true
                default: false
                }
                if self.length >= maxParagraph, canBreak || self.previous == " " || self.length >= 2 * maxParagraph {
                    output.append(contentsOf: [breakMark, "\n"])
                    self.length = 0
                } else if canBreak {
                    output.append(breakMark)
                }
                output.append(character)
                self.length = character.isNewline ? 0 : self.length + 1
                self.previous = character
            }
            return output
        }
    }

    static func withoutMarks(_ text: String) -> String {
        text.replacingOccurrences(of: "\(self.breakMark)\n", with: "")
            .replacingOccurrences(of: String(self.breakMark), with: "")
    }

    /// Columns a wrapped line steps in: its own indentation, bounded so deep nesting leaves room to read.
    private static func indent(of source: NSString, in line: NSRange) -> Int {
        var columns = 0
        for offset in line.location..<NSMaxRange(line) {
            switch source.character(at: offset) {
            case 0x20: columns += 1
            case 0x09: columns += self.tabWidth
            default: return min(columns, self.maxIndent)
            }
        }
        return min(columns, self.maxIndent)
    }

    private static func style(indent: Int, continues: Bool, column: CGFloat, font: UIFont) -> NSParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.headIndent = CGFloat(indent + self.continuationIndent) * column
        style.firstLineHeadIndent = continues ? style.headIndent : 0
        style.defaultTabInterval = CGFloat(self.tabWidth) * column
        style.tabStops = []
        style.lineSpacing = font.pointSize * 0.18
        return style
    }
}

/// Selections leave the text view as the agent wrote them, without the break marks.
private final class ChatCodeReaderUITextView: UITextView {
    var hasMarks = false

    override func text(in range: UITextRange) -> String? {
        super.text(in: range).map { self.hasMarks ? ChatCodeReaderText.withoutMarks($0) : $0 }
    }

    override func copy(_: Any?) {
        guard let range = self.selectedTextRange, let text = self.text(in: range) else { return }
        ChatPasteboard.copy(text)
    }
}

private struct ChatCodeReaderTextView: UIViewRepresentable {
    let text: ChatCodeReaderText?

    func makeUIView(context: Context) -> ChatCodeReaderUITextView {
        let view = ChatCodeReaderUITextView()
        view.textDragInteraction?.isEnabled = false
        view.isEditable = false
        view.backgroundColor = .clear
        view.alwaysBounceVertical = true
        view.contentInsetAdjustmentBehavior = .always
        view.textContainer.lineFragmentPadding = 0
        view.textContainerInset = UIEdgeInsets(top: 8, left: 16, bottom: 24, right: 16)
        if #available(iOS 26.0, *) {
            view.topEdgeEffect.style = .soft
        }
        return view
    }

    func updateUIView(_ view: ChatCodeReaderUITextView, context: Context) {
        guard let text = self.text, view.attributedText != text.value else { return }
        let offset = view.contentOffset
        view.attributedText = text.value
        view.hasMarks = text.hasMarks
        view.contentOffset = offset
    }
}
#endif
