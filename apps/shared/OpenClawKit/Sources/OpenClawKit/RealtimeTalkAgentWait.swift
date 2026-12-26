import Foundation

public struct RealtimeTalkAgentWaitReply: Decodable, Sendable {
    private struct TerminalReply: Decodable, Sendable {
        let disposition: String?
        let text: String?
    }

    private let terminalReply: TerminalReply?

    public var visibleText: String? {
        guard self.terminalReply?.disposition == "visible",
              let text = self.terminalReply?.text,
              text.trimmedNonEmpty != nil
        else { return nil }
        return text
    }

    public static func visibleText(from response: Data) -> String? {
        (try? JSONDecoder().decode(Self.self, from: response))?.visibleText
    }
}
