import Foundation
import OpenClawChatUI

/// `--openclaw-mention-fixture`: obviyus names josh in one message and types "@here" in the next,
/// which names nobody. Screenshots only.
extension LocalFixtureChatStore {
    static func mentionMessages(now: Double) -> [OpenClawChatMessage] {
        guard ProcessInfo.processInfo.arguments.contains("--openclaw-mention-fixture") else { return [] }
        let sender = #""senderIdentity":{"type":"profile","id":"mock-user-obviyus"},"#
            + #""senderId":"mock-user-obviyus","senderName":"obviyus""#
        let named = "@josh can you take the iOS part?"
        let rows = [
            #"{"role":"user","content":"\#(named)","__openclaw":{"id":"mention-1",\#(sender),"#
                + #""humanMentions":[{"profileId":"mock-user-josh","start":0,"end":5}]}}"#,
            #"{"role":"user","content":"@here standup moved to 10","__openclaw":{"id":"mention-2",\#(sender)}}"#,
        ]
        return rows.enumerated().compactMap { index, json in
            let dated = json.replacingOccurrences(
                of: #"{"role""#,
                with: #"{"timestamp":\#(Int(now) + (index + 1) * 1000),"role""#)
            return try? JSONDecoder().decode(OpenClawChatMessage.self, from: Data(dated.utf8))
        }
    }
}
