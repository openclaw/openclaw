import Foundation

/// A person a message names: their profile and the UTF-16 range of "@Name" in the message text
/// (packages/gateway-protocol/src/schema/human-mentions.ts).
public struct OpenClawChatHumanMention: Codable, Hashable, Sendable {
    public let profileId: String
    public let start: Int
    public let end: Int

    public init(profileId: String, start: Int, end: Int) {
        self.profileId = profileId
        self.start = start
        self.end = end
    }
}

/// Mentions in rendered text (ui/src/lib/chat/human-mentions.ts). Only a recorded span over a visible
/// "@Name" is a mention; typed "@here" or "@name" alone stays text.
enum ChatHumanMentions {
    static func avatarName(_ name: String, profileID: String) -> String {
        let suffix = " (\(profileID.prefix(8)))"
        return name.hasSuffix(suffix) ? String(name.dropLast(suffix.count)) : name
    }

    static let scheme = "openclaw-mention"

    /// The message text with each valid mention as a link the renderer draws as a chip.
    static func markdown(_ text: String, mentions: [OpenClawChatHumanMention]?) -> String {
        guard let mentions, !mentions.isEmpty else { return text }
        let units = Array(text.utf16)
        var output = ""
        var cursor = 0
        var previousEnd = 0
        for mention in mentions.sorted(by: { $0.start < $1.start }) {
            guard self.isValid(mention, in: units, after: previousEnd),
                  let id = mention.profileId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)
            else { continue }
            let label = self.text(units, mention.start..<mention.end)
            output += self.text(units, cursor..<mention.start) + "[" + self.escaped(label) + "](" + self
                .scheme + ":" + id + ")"
            cursor = mention.end
            previousEnd = mention.end
        }
        return output + self.text(units, cursor..<units.count)
    }

    private static func text(_ units: [UInt16], _ range: Range<Int>) -> String {
        String(decoding: units[range], as: UTF16.self)
    }

    /// The profile a mention link names.
    static func profileID(_ url: URL) -> String? {
        guard url.scheme == self.scheme else { return nil }
        return url.absoluteString.dropFirst(self.scheme.count + 1).removingPercentEncoding
    }

    /// ui/src/lib/chat/human-mentions.ts `isHumanMention`.
    static func isValid(
        _ mention: OpenClawChatHumanMention,
        in units: [UInt16],
        after previousEnd: Int) -> Bool
    {
        guard !mention.profileId.trimmingCharacters(in: .whitespaces).isEmpty, mention.profileId.count <= 256,
              mention.start >= previousEnd, mention.end > mention.start + 1, mention.end <= units.count,
              units[mention.start] == UInt16(UInt8(ascii: "@"))
        else { return false }
        if mention.start > 0, let scalar = Unicode.Scalar(units[mention.start - 1]),
           CharacterSet.alphanumerics.contains(scalar) || "_@.%+-".unicodeScalars.contains(scalar)
        {
            return false
        }
        let body = units[(mention.start + 1)..<mention.end]
        guard !body.allSatisfy({ $0 == 32 || $0 == 9 }) else { return false }
        return units[mention.start..<mention.end].allSatisfy { $0 >= 32 }
    }

    /// Markdown link text keeps its characters literal.
    private static func escaped(_ label: String) -> String {
        label.reduce(into: "") { result, character in
            if "\\[]*_`<>".contains(character) { result.append("\\") }
            result.append(character)
        }
    }
}
