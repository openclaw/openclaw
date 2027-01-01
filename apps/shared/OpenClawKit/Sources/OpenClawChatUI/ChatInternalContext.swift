import Foundation

enum ChatInternalContext {
    static let begin = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>"
    static let end = "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>"
    static let header = "OpenClaw runtime context:"
    static let footer = "End OpenClaw runtime context."

    static func mayContainProtectedContext(_ text: String) -> Bool {
        text.contains("OPENCLAW_INTERNAL_CONTEXT") || text.contains(self.header)
    }

    static func strip(_ text: String) -> String {
        guard self.mayContainProtectedContext(text) else { return text }
        var kept: [Substring] = []
        var depth = 0
        var inCurrent = false
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r\n" })
        for line in lines {
            let token = self.token(line)
            if inCurrent {
                if token == self.footer { inCurrent = false }
                continue
            }
            if token == self.begin {
                depth += 1
                continue
            }
            if token == self.end {
                depth = max(0, depth - 1)
                continue
            }
            if depth > 0 { continue }
            if token == self.header {
                inCurrent = true
                continue
            }
            kept.append(line)
        }
        guard kept.count != lines.count else { return text }
        return kept.joined(separator: "\n")
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func token(_ line: Substring) -> String? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("["), trimmed.hasSuffix(self.begin),
           let close = trimmed.firstIndex(of: "]"),
           trimmed[trimmed.index(after: close)...].trimmingCharacters(in: .whitespaces) == self.begin
        {
            return self.begin
        }
        return [self.begin, self.end, self.header, self.footer].contains(trimmed) ? trimmed : nil
    }
}
