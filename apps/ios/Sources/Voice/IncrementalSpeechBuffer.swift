import Foundation
import OpenClawKit

struct IncrementalSpeechBuffer {
    struct Segment {
        var text: String
        let start: Int
    }

    private static let softBoundaryMinChars = 72

    private let splitsLongSentences: Bool

    private(set) var latestText: String = ""
    private(set) var directive: TalkDirective?
    private(set) var segmentStarts: [Int] = []
    private(set) var correctedFrom: Int?
    private var spokenOffset: Int = 0
    private var inCodeBlock = false

    init(splitsLongSentences: Bool = true) {
        self.splitsLongSentences = splitsLongSentences
    }

    mutating func ingest(text: String, isFinal: Bool) -> [String] {
        self.correctedFrom = nil
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "~~~", with: "```")
        guard let usable = stripDirectiveIfReady(from: normalized, isFinal: isFinal) else { return [] }
        self.updateText(usable)
        return self.extractSegments(isFinal: isFinal)
    }

    var isMostlyCode: Bool {
        let parts = self.latestText.components(separatedBy: "```")
        let code = stride(from: 1, to: parts.count, by: 2).reduce(0) { count, index in
            let lines = parts[index].drop { $0 != "\n" }.dropFirst()
            return count + lines.count - (lines.last == "\n" ? 1 : 0)
        }
        return code > 0 && code * 2 >= self.latestText.trimmingCharacters(in: .whitespacesAndNewlines).count
    }

    mutating func reset() {
        self = Self(splitsLongSentences: self.splitsLongSentences)
    }

    mutating func joinSegments(from start: Int) {
        self.segmentStarts.removeAll { $0 > start }
    }

    mutating func flush() -> String? {
        guard !self.latestText.isEmpty else { return nil }
        let segments = self.extractSegments(isFinal: true)
        return segments.first
    }

    private mutating func stripDirectiveIfReady(from text: String, isFinal: Bool) -> String? {
        let trimmed = text.drop(while: \.isWhitespace)
        guard let first = trimmed.first else { return nil }
        guard first == "{" else {
            self.directive = nil
            return text
        }
        if !isFinal || self.latestText.isEmpty {
            guard let newline = trimmed.firstIndex(of: "\n"),
                  trimmed[..<newline].trimmingCharacters(in: .whitespaces).hasSuffix("}") else { return nil }
        }
        let parsed = TalkDirectiveParser.parse(text)
        self.directive = parsed.directive
        return parsed.stripped
    }

    private mutating func updateText(_ newText: String) {
        if !newText.hasPrefix(self.latestText) {
            let commonPrefix = self.latestText.hasPrefix(newText)
                ? newText.count
                : Self.commonPrefixCount(self.latestText, newText)
            let emitted = self.latestText.prefix(self.spokenOffset).reversed().drop(while: \.isWhitespace).count
            if commonPrefix < emitted {
                let start = self.segmentStarts.last { $0 <= commonPrefix } ?? commonPrefix
                self.segmentStarts.removeAll { $0 >= start }
                self.spokenOffset = start
                self.correctedFrom = start
            } else {
                self.spokenOffset = min(self.spokenOffset, commonPrefix)
            }
        }
        self.latestText = newText
        self.spokenOffset = min(self.spokenOffset, newText.count)
    }

    private static func commonPrefixCount(_ lhs: String, _ rhs: String) -> Int {
        zip(lhs, rhs).prefix(while: { $0.0 == $0.1 }).count
    }

    private mutating func extractSegments(isFinal: Bool) -> [String] {
        let chars = Array(latestText)
        guard self.spokenOffset < chars.count else { return [] }
        let start = self.spokenOffset
        var idx = self.spokenOffset
        var lastBoundary: Int?
        var inCodeBlock = self.inCodeBlock
        var buffer = ""
        var bufferAtBoundary = ""
        let readsCode = !self.splitsLongSentences && isFinal && !self.isMostlyCode

        while idx < chars.count {
            if idx + 2 < chars.count,
               chars[idx] == "`",
               chars[idx + 1] == "`",
               chars[idx + 2] == "`"
            {
                if !self.splitsLongSentences, !isFinal { break }
                inCodeBlock.toggle()
                idx += 3
                if inCodeBlock, readsCode,
                   let end = chars[idx...].firstIndex(where: { $0 == "\n" || $0 == "`" }), chars[end] == "\n"
                {
                    idx = end
                }
                continue
            }

            if !inCodeBlock || readsCode {
                let currentChar = chars[idx]
                buffer.append(currentChar)
                if self.isBoundary(at: idx, in: chars, isFinal: isFinal) ||
                    (self.splitsLongSentences && Self.isSoftBoundary(currentChar, bufferedChars: buffer.count))
                {
                    lastBoundary = idx + 1
                    bufferAtBoundary = buffer
                }
            }

            idx += 1
        }

        if let boundary = lastBoundary {
            self.spokenOffset = boundary
            self.inCodeBlock = false
            self.segmentStarts.append(start)
            let trimmed = bufferAtBoundary.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? [] : [trimmed]
        }

        guard isFinal else { return [] }
        self.spokenOffset = chars.count
        self.inCodeBlock = inCodeBlock
        self.segmentStarts.append(start)
        let trimmed = buffer.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? [] : [trimmed]
    }

    private func isBoundary(at index: Int, in chars: [Character], isFinal: Bool) -> Bool {
        guard ".!?".contains(chars[index]) else { return chars[index] == "\n" }
        if index + 1 < chars.count { return chars[index + 1].isWhitespace }
        return isFinal || (self.splitsLongSentences && !(index > 0 && chars[index - 1].isNumber))
    }

    private static func isSoftBoundary(_ ch: Character, bufferedChars: Int) -> Bool {
        bufferedChars >= self.softBoundaryMinChars && ch.isWhitespace
    }
}
