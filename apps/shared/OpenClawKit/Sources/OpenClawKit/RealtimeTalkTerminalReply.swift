import Foundation

public struct RealtimeTalkTerminalReply: Decodable, Sendable {
    private struct AgentWaitResponse: Decodable {
        let terminalReply: RealtimeTalkTerminalReply?
    }

    private let disposition: String?
    private let text: String?

    public var visibleText: String? {
        guard self.disposition == "visible", let text = self.text, text.trimmedNonEmpty != nil else { return nil }
        return text
    }

    public static func visibleText(fromAgentWait response: Data) -> String? {
        (try? JSONDecoder().decode(AgentWaitResponse.self, from: response))?.terminalReply?.visibleText
    }
}
