import OpenClawKit

enum ChatTaskNotice {
    static let customType = "subagent-completion-notice"

    static func waiting(in message: OpenClawChatMessage) -> Bool? {
        guard message.role == "custom", message.customType == self.customType else { return nil }
        return message.details?.dictionaryValue?["waiting"]?.boolValue
    }

    static func finishedChildren(in message: OpenClawChatMessage) -> [ChatSubagentCompletion]? {
        guard self.waiting(in: message) == false else { return nil }
        return message.subagentCompletions
    }
}
