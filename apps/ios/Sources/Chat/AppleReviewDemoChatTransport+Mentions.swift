import Foundation
import OpenClawChatUI

/// `--openclaw-mention-fixture`: obviyus names josh at the start of one message, types "@here" in the
/// next, which names nobody, and names josh again mid-line in a message that wraps. Screenshots only.
extension LocalFixtureChatStore {
    static func mentionMessages(now: Double) -> [OpenClawChatMessage] {
        guard ProcessInfo.processInfo.arguments.contains("--openclaw-mention-fixture") else { return [] }
        let sender = #""senderIdentity":{"type":"profile","id":"mock-user-obviyus"},"#
            + #""senderId":"mock-user-obviyus","senderName":"obviyus""#
        let named = "@josh can you take the iOS part?"
        let wrapped = "Before Friday, can you pair with @josh on the iOS part and send the review back "
            + "once the release build is green?"
        let rows = [
            #"{"role":"user","content":"\#(named)","__openclaw":{"id":"mention-1",\#(sender),"#
                + #""humanMentions":[{"profileId":"mock-user-josh","start":0,"end":5}]}}"#,
            #"{"role":"user","content":"@here standup moved to 10","__openclaw":{"id":"mention-2",\#(sender)}}"#,
            #"{"role":"user","content":"\#(wrapped)","__openclaw":{"id":"mention-3",\#(sender),"#
                + #""humanMentions":[{"profileId":"mock-user-josh","start":33,"end":38}]}}"#,
        ]
        return rows.enumerated().compactMap { index, json in
            let dated = json.replacingOccurrences(
                of: #"{"role""#,
                with: #"{"timestamp":\#(Int(now) + (index + 1) * 1000),"role""#)
            return try? JSONDecoder().decode(OpenClawChatMessage.self, from: Data(dated.utf8))
        }
    }
}
