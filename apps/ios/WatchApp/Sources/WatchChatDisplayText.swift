enum WatchChatDisplayText {
    private struct Fence {
        let marker: Character
        let length: Int
        let isBare: Bool
    }

    static func plainText(from markdown: String) -> String {
        var output: [String] = []
        var openFence: Fence?
        for line in markdown.components(separatedBy: "\n") {
            if let fence = Self.fence(in: line) {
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
