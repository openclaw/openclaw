import OpenClawKit

enum ChatTaskNotice {
    static let customType = "subagent-completion-notice"

    static func waiting(in message: OpenClawChatMessage) -> Bool? {
        guard message.role == "custom", message.customType == self.customType else { return nil }
        return message.details?.dictionaryValue?["waiting"]?.boolValue
    }
}
