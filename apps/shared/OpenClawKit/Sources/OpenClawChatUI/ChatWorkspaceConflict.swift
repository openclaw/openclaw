import OpenClawKit

struct ChatWorkspaceConflict {
    static let customType = "cloud-workspace-conflict"

    let paths: [String]
    let totalCount: Int
    let stagedResultRef: String

    init?(_ message: OpenClawChatMessage) {
        guard message.role == "custom", message.customType == Self.customType,
              let details = message.details?.dictionaryValue,
              let entries = details["paths"]?.arrayValue, !entries.isEmpty,
              let ref = details["stagedResultRef"]?.stringValue, !ref.isEmpty
        else { return nil }
        let paths = entries.compactMap(\.stringValue)
        guard paths.count == entries.count, paths.allSatisfy({ !$0.isEmpty }) else { return nil }
        if let count = details["totalCount"] {
            guard let total = count.intValue, total >= paths.count else { return nil }
            self.totalCount = total
        } else {
            self.totalCount = paths.count
        }
        self.paths = paths
        self.stagedResultRef = ref
    }
}
