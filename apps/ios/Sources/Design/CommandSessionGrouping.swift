import OpenClawChatUI
import OpenClawKit

enum CommandSessionGrouping {
    /// Union of the active and archived enumerations, deduped by key. Group
    /// mutations must patch archived members too so restores land back in the
    /// renamed group instead of the stale one.
    static func members(
        of group: String,
        in lists: [[OpenClawChatSessionEntry]]) -> [OpenClawChatSessionEntry]
    {
        guard let target = group.trimmedNonEmpty else { return [] }
        var seen = Set<String>()
        return lists.flatMap(\.self).filter { entry in
            entry.category?.trimmedNonEmpty == target && seen.insert(entry.key).inserted
        }
    }
}
