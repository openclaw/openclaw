import Foundation

enum WatchChatDisplayText {
    private struct Fence {
        let marker: Character
        let length: Int
        let isBare: Bool
    }

    static func plainText(from markdown: String) -> String {
        let lines = markdown.components(separatedBy: "\n")
        if self.isLiteralIndentedFence(lines) {
            return markdown
        }
        var output: [String] = []
        var openFence: Fence?
        for (index, line) in lines.enumerated() {
            if let current = openFence, index == lines.count - 1,
               self.isClippedCloser(line, marker: current.marker)
            {
                output.append("...")
                openFence = nil
                continue
            }
            if let fence = self.fence(in: line) {
                if let current = openFence {
                    if fence.marker == current.marker, fence.length >= current.length, fence.isBare {
                        openFence = nil
                        continue
                    }
                } else {
                    openFence = fence
                    continue
                }
            }
            output.append(line)
        }
        return output.joined(separator: "\n")
    }

    static func plainText(from markdown: String, role: String) -> String {
        role.lowercased() == "user" ? markdown : self.plainText(from: markdown)
    }

    private static func isLiteralIndentedFence(_ lines: [String]) -> Bool {
        guard let first = lines.first, let opener = self.fence(in: first),
              lines.last?.hasSuffix("...") != true
        else {
            return false
        }
        var hasBareCloser = false
        var hasIndentedFence = false
        for line in lines.dropFirst() {
            if let fence = self.fence(in: line), fence.marker == opener.marker,
               fence.length >= opener.length, fence.isBare
            {
                hasBareCloser = true
            }
            if self.indentedFenceMarker(in: line) == opener.marker {
                hasIndentedFence = true
            }
        }
        return hasIndentedFence && !hasBareCloser
    }

    private static func indentedFenceMarker(in line: String) -> Character? {
        var rest = Substring(line)
        var indent = 0
        while rest.first == " " {
            rest = rest.dropFirst()
            indent += 1
        }
        guard indent >= 4, let marker = rest.first, marker == "`" || marker == "~" else {
            return nil
        }
        var length = 0
        while rest.first == marker {
            rest = rest.dropFirst()
            length += 1
        }
        return length >= 3 ? marker : nil
    }

    private static func isClippedCloser(_ line: String, marker: Character) -> Bool {
        var rest = Substring(line)
        if rest.hasSuffix("\r") {
            rest = rest.dropLast()
        }
        var indent = 0
        while rest.first == " ", indent < 4 {
            rest = rest.dropFirst()
            indent += 1
        }
        guard indent <= 3 else {
            return false
        }
        var length = 0
        while rest.first == marker {
            rest = rest.dropFirst()
            length += 1
        }
        return length >= 1 && rest == "..."
    }

    private static func fence(in line: String) -> Fence? {
        var rest = Substring(line)
        if rest.hasSuffix("\r") {
            rest = rest.dropLast()
        }
        var indent = 0
        while rest.first == " ", indent < 4 {
            rest = rest.dropFirst()
            indent += 1
        }
        guard indent <= 3, let marker = rest.first, marker == "`" || marker == "~" else {
            return nil
        }
        var length = 0
        while rest.first == marker {
            rest = rest.dropFirst()
            length += 1
        }
        guard length >= 3 else {
            return nil
        }
        if marker == "`", rest.contains("`") {
            return nil
        }
        let isBare = rest.allSatisfy { $0 == " " || $0 == "\t" }
        return Fence(marker: marker, length: length, isBare: isBare)
    }
}
