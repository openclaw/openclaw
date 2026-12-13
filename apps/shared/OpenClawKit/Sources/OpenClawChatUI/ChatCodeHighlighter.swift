import Foundation
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

enum ChatCodeTokenKind: Equatable {
    case plain
    case keyword
    case string
    case comment
    case number
}

struct ChatCodeToken: Equatable {
    let kind: ChatCodeTokenKind
    let text: String
}

/// Minimal single-pass tokenizer for chat code blocks: keywords, strings,
/// comments, and numbers. Unknown languages pass through unstyled; correctness
/// of the source text is never altered, only colors are added.
enum ChatCodeHighlighter {
    struct Language {
        let keywords: Set<String>
        let lineCommentPrefix: String?
        var lineCommentNeedsBoundary = false
        let supportsBlockComments: Bool
        var nestedBlockComments = false
        let stringDelimiters: Set<Character>
        let supportsTripleQuotes: Bool
    }

    static let maxHighlightedLines = 200
    static let maxHighlightedBytes = 20000

    static func language(for id: String?) -> Language? {
        switch id {
        case "swift": self.swift
        case "kotlin", "kt", "kts": self.kotlin
        case "typescript", "ts", "tsx", "javascript", "js", "jsx", "mjs", "cjs": self.typescript
        case "python", "py", "python3": self.python
        case "bash", "sh", "shell", "zsh", "console": self.bash
        case "json", "jsonc", "json5": self.json
        default: nil
        }
    }

    static func tokens(code: String, language: Language) -> [ChatCodeToken] {
        let chars = Array(code)
        var tokens: [ChatCodeToken] = []
        var plain = ""
        var index = 0

        func flushPlain() {
            guard !plain.isEmpty else { return }
            tokens.append(ChatCodeToken(kind: .plain, text: plain))
            plain = ""
        }

        while index < chars.count {
            let character = chars[index]

            if language.supportsBlockComments, self.matches(chars, at: index, "/*") {
                flushPlain()
                index = self.consumeBlockComment(
                    chars,
                    from: index,
                    nested: language.nestedBlockComments,
                    into: &tokens)
                continue
            }

            let startsLineComment = language.lineCommentPrefix.map { prefix in
                self.matches(chars, at: index, prefix) &&
                    (!language.lineCommentNeedsBoundary || self.isLineCommentBoundary(chars, at: index))
            } ?? false
            if startsLineComment {
                flushPlain()
                var end = index
                while end < chars.count, !self.isLineBreak(chars[end]) {
                    end += 1
                }
                tokens.append(ChatCodeToken(kind: .comment, text: String(chars[index..<end])))
                index = end
                continue
            }

            if language.stringDelimiters.contains(character) {
                flushPlain()
                index = self.consumeString(chars, from: index, language: language, into: &tokens)
                continue
            }

            if character.isNumber {
                flushPlain()
                var end = index
                // Loose number scan (hex/exponent/separators); identifiers with
                // trailing digits never reach here because the identifier
                // branch below consumes them first.
                while end < chars.count,
                      chars[end].isNumber || chars[end].isHexDigit || chars[end] == "." || chars[end] == "_"
                      || chars[end] == "x" || chars[end] == "X" || chars[end] == "o"
                      || chars[end] == "b"
                {
                    end += 1
                }
                tokens.append(ChatCodeToken(kind: .number, text: String(chars[index..<end])))
                index = end
                continue
            }

            if character.isLetter || character == "_" || character == "$" || character == "@" {
                var end = index
                while end < chars.count,
                      chars[end].isLetter || chars[end].isNumber || chars[end] == "_" || chars[end] == "$"
                      || chars[end] == "@"
                {
                    end += 1
                }
                let word = String(chars[index..<end])
                if language.keywords.contains(word) {
                    flushPlain()
                    tokens.append(ChatCodeToken(kind: .keyword, text: word))
                } else {
                    plain += word
                }
                index = end
                continue
            }

            plain.append(character)
            index += 1
        }

        flushPlain()
        return tokens
    }

    // MARK: - Scanning helpers

    private static func isLineBreak(_ character: Character) -> Bool {
        // Swift represents a CRLF pair as one Character.
        character == "\n" || character == "\r\n" || character == "\r"
    }

    private static func consumeBlockComment(
        _ chars: [Character],
        from start: Int,
        nested: Bool,
        into tokens: inout [ChatCodeToken]) -> Int
    {
        var depth = 1
        var end = start + 2
        while end < chars.count {
            if nested, self.matches(chars, at: end, "/*") {
                depth += 1
                end += 2
            } else if self.matches(chars, at: end, "*/") {
                depth -= 1
                end += 2
                if depth == 0 { break }
            } else {
                end += 1
            }
        }
        tokens.append(ChatCodeToken(kind: .comment, text: String(chars[start..<end])))
        return end
    }

    private static func isLineCommentBoundary(_ chars: [Character], at index: Int) -> Bool {
        guard index > 0 else { return true }
        let previous = chars[index - 1]
        return previous.isWhitespace || ";&|()<>".contains(previous)
    }

    static func isWithinLineLimit(_ code: String) -> Bool {
        var breaks = 0
        var previous: UInt8 = 0
        for byte in code.utf8 {
            if byte == 0x0D || (byte == 0x0A && previous != 0x0D) {
                breaks += 1
                if breaks == self.maxHighlightedLines { return false }
            }
            previous = byte
        }
        return true
    }

    private static func consumeString(
        _ chars: [Character],
        from start: Int,
        language: Language,
        into tokens: inout [ChatCodeToken]) -> Int
    {
        let quote = chars[start]
        let triple = language.supportsTripleQuotes
            && self.matches(chars, at: start, String(repeating: String(quote), count: 3))
        let delimiter = triple ? String(repeating: String(quote), count: 3) : String(quote)
        // Backtick templates (TS/JS) and triple quotes span lines; plain
        // quotes stop at the newline so a stray quote can't swallow the block.
        let multiline = triple || quote == "`"

        var end = start + delimiter.count
        while end < chars.count {
            if chars[end] == "\\" {
                end += 2
                continue
            }
            if self.matches(chars, at: end, delimiter) {
                end += delimiter.count
                break
            }
            if !multiline, self.isLineBreak(chars[end]) { break }
            end += 1
        }
        end = min(end, chars.count)
        tokens.append(ChatCodeToken(kind: .string, text: String(chars[start..<end])))
        return end
    }

    private static func matches(_ chars: [Character], at index: Int, _ needle: String) -> Bool {
        chars[index...].starts(with: needle)
    }

    // MARK: - Language profiles

    private static let swift = Language(
        keywords: [
            "actor", "any", "as", "associatedtype", "async", "await", "break", "case", "catch",
            "class", "continue", "convenience", "default", "defer", "deinit", "do", "else", "enum",
            "extension", "fallthrough", "false", "fileprivate", "final", "for", "func", "guard",
            "if", "import", "in", "indirect", "init", "inout", "internal", "is", "lazy", "let",
            "mutating", "nil", "nonisolated", "open", "operator", "optional", "override", "private",
            "protocol", "public", "repeat", "required", "rethrows", "return", "self", "some",
            "static", "struct", "subscript", "super", "switch", "throw", "throws", "true", "try",
            "typealias", "unowned", "var", "weak", "where", "while",
        ],
        lineCommentPrefix: "//",
        supportsBlockComments: true,
        nestedBlockComments: true,
        stringDelimiters: ["\""],
        supportsTripleQuotes: true)

    private static let kotlin = Language(
        keywords: [
            "abstract", "as", "break", "by", "catch", "class", "companion", "constructor",
            "continue", "crossinline", "data", "do", "else", "enum", "false", "final", "finally",
            "for", "fun", "if", "import", "in", "init", "inline", "interface", "internal", "is",
            "lateinit", "null", "object", "open", "out", "override", "package", "private",
            "protected", "public", "reified", "return", "sealed", "super", "suspend", "this",
            "throw", "true", "try", "typealias", "val", "var", "vararg", "when", "where", "while",
        ],
        lineCommentPrefix: "//",
        supportsBlockComments: true,
        nestedBlockComments: true,
        stringDelimiters: ["\""],
        supportsTripleQuotes: true)

    private static let typescript = Language(
        keywords: [
            "abstract", "any", "as", "async", "await", "boolean", "break", "case", "catch", "class",
            "const", "continue", "declare", "default", "delete", "do", "else", "enum", "export",
            "extends", "false", "finally", "for", "from", "function", "get", "if", "implements",
            "import", "in", "infer", "instanceof", "interface", "is", "keyof", "let", "namespace",
            "never", "new", "null", "number", "of", "private", "protected", "public", "readonly",
            "return", "set", "static", "string", "super", "switch", "symbol", "this", "throw",
            "true", "try", "type", "typeof", "undefined", "unknown", "var", "void", "while",
            "yield",
        ],
        lineCommentPrefix: "//",
        supportsBlockComments: true,
        stringDelimiters: ["\"", "'", "`"],
        supportsTripleQuotes: false)

    private static let python = Language(
        keywords: [
            "False", "None", "True", "and", "as", "assert", "async", "await", "break", "case",
            "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from",
            "global", "if", "import", "in", "is", "lambda", "match", "nonlocal", "not", "or",
            "pass", "raise", "return", "self", "try", "while", "with", "yield",
        ],
        lineCommentPrefix: "#",
        supportsBlockComments: false,
        stringDelimiters: ["\"", "'"],
        supportsTripleQuotes: true)

    private static let bash = Language(
        keywords: [
            "alias", "case", "cd", "declare", "do", "done", "echo", "elif", "else", "esac",
            "exit", "export", "false", "fi", "for", "function", "if", "in", "local", "readonly",
            "return", "select", "set", "shift", "source", "then", "true", "unset", "until",
            "while",
        ],
        lineCommentPrefix: "#",
        lineCommentNeedsBoundary: true,
        supportsBlockComments: false,
        stringDelimiters: ["\"", "'"],
        supportsTripleQuotes: false)

    private static let json = Language(
        keywords: ["false", "null", "true"],
        lineCommentPrefix: nil,
        supportsBlockComments: false,
        stringDelimiters: ["\""],
        supportsTripleQuotes: false)
}

/// Content-keyed memo so streaming re-renders reuse finished highlight work
/// instead of re-tokenizing every completed block on each delta tick.
/// Public so app file previews reuse the chat renderer's highlighting.
@MainActor
public enum ChatCodeHighlightCache {
    private static var storage = Storage()

    struct Storage {
        private struct Entry {
            let value: AttributedString
            var lastUse: UInt64
        }

        private var entries: [Data: Entry] = [:]
        private var access: UInt64 = 0
        private let capacity = 160

        mutating func value(for contentKey: String, create: () -> AttributedString?) -> AttributedString? {
            // Swift String equality merges canonical spellings, but the cached text retains the original bytes.
            let key = Data(contentKey.utf8)
            self.access &+= 1
            if var entry = self.entries[key] {
                entry.lastUse = self.access
                self.entries[key] = entry
                return entry.value
            }

            guard let value = create() else { return nil }
            // Keep recently displayed blocks warm when another chat or file preview
            // fills the cache. Only misses scan this bounded set to evict one entry.
            if self.entries.count >= self.capacity,
               let oldest = self.entries.min(by: { $0.value.lastUse < $1.value.lastUse })?.key
            {
                self.entries.removeValue(forKey: oldest)
            }
            self.entries[key] = Entry(value: value, lastUse: self.access)
            return value
        }
    }

    public static func highlighted(code: String, languageId: String?) -> AttributedString {
        guard let language = ChatCodeHighlighter.language(for: languageId),
              code.utf8.count <= ChatCodeHighlighter.maxHighlightedBytes
        else {
            return AttributedString(code)
        }
        let key = "\(languageId ?? "")\u{0}\(code)"
        return self.storage.value(for: key) {
            guard ChatCodeHighlighter.isWithinLineLimit(code) else { return nil }
            var value = AttributedString(code)
            var start = value.startIndex
            for token in ChatCodeHighlighter.tokens(code: code, language: language) {
                let end = value.characters.index(start, offsetBy: token.text.count)
                if let attributes = ChatCodeSyntaxPalette.attributes(for: token.kind) {
                    value[start..<end].setAttributes(attributes)
                }
                start = end
            }
            return value
        } ?? AttributedString(code)
    }
}

enum ChatCodeSyntaxPalette {
    static func attributes(for kind: ChatCodeTokenKind) -> AttributeContainer? {
        switch kind {
        case .plain: nil
        case .keyword: self.keyword
        case .string: self.string
        case .number: self.number
        case .comment: self.comment
        }
    }

    private static let keyword = Self.adaptive(light: (0.68, 0.24, 0.64), dark: (1.00, 0.48, 0.70))
    private static let string = Self.adaptive(light: (0.82, 0.18, 0.11), dark: (1.00, 0.51, 0.44))
    private static let number = Self.adaptive(light: (0.15, 0.16, 0.85), dark: (0.85, 0.79, 0.49))
    private static let comment = Self.adaptive(light: (0.44, 0.50, 0.55), dark: (0.50, 0.55, 0.60))

    private static func adaptive(
        light: (Double, Double, Double),
        dark: (Double, Double, Double)) -> AttributeContainer
    {
        var attributes = AttributeContainer()
        #if os(macOS)
        // Semantic NSColor resolution is unreliable for arbitrary appearances
        // in SwiftPM (see OpenClawChatTheme); use an explicit dynamic provider.
        attributes.foregroundColor = Color(nsColor: NSColor(name: nil, dynamicProvider: { appearance in
            let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            let value = isDark ? dark : light
            return NSColor(calibratedRed: value.0, green: value.1, blue: value.2, alpha: 1)
        }))
        #else
        attributes.foregroundColor = Color(uiColor: UIColor { traits in
            let value = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: value.0, green: value.1, blue: value.2, alpha: 1)
        })
        #endif
        return attributes
    }
}
