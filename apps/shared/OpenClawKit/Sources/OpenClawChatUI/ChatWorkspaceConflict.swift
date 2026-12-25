import Foundation
import OpenClawKit

struct ChatWorkspaceConflict {
    static let customType = "cloud-workspace-conflict"

    let paths: [String]
    let totalCount: Int
    let stagedResultRef: String

    var cacheDetails: AnyCodable? {
        guard self.paths.count <= 256,
              self.paths.reduce(0, { $0 + $1.utf8.count }) <= 32 * 1024,
              self.stagedResultRef.utf8.count <= 1024 else { return nil }
        return AnyCodable([
            "paths": AnyCodable(self.paths.map(AnyCodable.init)),
            "totalCount": AnyCodable(self.totalCount),
            "stagedResultRef": AnyCodable(self.stagedResultRef),
        ])
    }

    var pathSummary: String {
        if self.paths.count < self.totalCount {
            return String(format: String(localized: "%lld of %lld paths reported"), self.paths.count, self.totalCount)
        }
        return self.totalCount == 1 ? String(localized: "1 path") :
            String(format: String(localized: "%lld paths"), self.totalCount)
    }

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
