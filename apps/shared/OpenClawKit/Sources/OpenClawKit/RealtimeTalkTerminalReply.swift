import Foundation

public struct RealtimeTalkTerminalReply: Decodable, Sendable {
    private struct AgentWaitResponse: Decodable {
        let terminalReply: RealtimeTalkTerminalReply?
    }

    private let disposition: String?
    private let text: String?

    public static func waitBudget(
        remaining: Duration,
        waitMs: Int,
        graceMs: Int) -> (waitMs: Int, graceMs: Int)?
    {
        guard remaining > .zero, waitMs > 0, graceMs >= 0 else { return nil }
        let available = Int(ceil(remaining / .milliseconds(1)))
        let wait = min(waitMs, available)
        return (wait, min(graceMs, available - wait))
    }

    public var visibleText: String? {
        guard self.disposition == "visible", let text = self.text, text.trimmedNonEmpty != nil else { return nil }
        return text
    }

    public static func visibleText(fromAgentWait response: Data) -> String? {
        (try? JSONDecoder().decode(AgentWaitResponse.self, from: response))?.terminalReply?.visibleText
    }
}
