import Foundation

/// ActivityKit limits the static attributes and dynamic content to 4 KB together.
/// Keep a little room for the system envelope. Never shorten a routing key or make a
/// decision from an incomplete request: Review/Answer opens the original in the app.
enum LiveActivityPayload {
    static let byteBudget = 3968
    typealias State = OpenClawActivityAttributes.ContentState

    static func attributes(agentName: String, sessionKey: String) -> OpenClawActivityAttributes {
        OpenClawActivityAttributes(agentName: self.preview(agentName, bytes: 160), sessionKey: sessionKey)
    }

    static func fit(_ state: State, attributes: OpenClawActivityAttributes) -> State? {
        let encoder = JSONEncoder()
        guard let fixed = try? encoder.encode(attributes).count else { return nil }
        func fits(_ candidate: State) -> Bool {
            guard let bytes = try? encoder.encode(candidate).count else { return false }
            return fixed + bytes <= Self.byteBudget
        }
        if fits(state) { return state }

        var compact = state
        compact.caption = self.preview(state.caption, bytes: 160)
        compact.previousLine = nil
        compact.previousLockLine = nil
        compact.nextLine = nil
        compact.voiceSamples = nil
        compact.command = nil
        compact.allowedDecisions = nil
        compact.questionOptions = nil
        compact.line = state.line.map { self.preview($0, bytes: 320) }
        compact.lockLine = state.lockLine.map { self.preview($0, bytes: 320) }
        compact.reply = state.reply.map { self.preview($0, bytes: 320) }
        compact.badge = state.badge.map { self.preview($0, bytes: 24) }
        if fits(compact) { return compact }

        compact.avatarFile = nil
        compact.badge = nil
        compact.line = nil
        compact.lockLine = nil
        compact.reply = nil
        compact.caption = attributes.agentName
        if fits(compact) { return compact }

        // A pathological request ID cannot fit even by itself. Only the session link is used.
        compact.approvalID = nil
        compact.questionID = nil
        return fits(compact) ? compact : nil
    }

    private static func preview(_ value: String, bytes: Int) -> String {
        guard value.utf8.count > bytes else { return value }
        var remaining = bytes - "…".utf8.count
        let prefix = value.prefix { character in
            remaining -= character.utf8.count
            return remaining >= 0
        }
        return String(prefix) + "…"
    }
}
