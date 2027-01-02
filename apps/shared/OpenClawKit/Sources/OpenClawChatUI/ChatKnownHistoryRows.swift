import Foundation
import OpenClawKit

/// The last page of a chat without a `deltaCursor`. The Gateway sends a row it lists here as its position.
public struct OpenClawChatKnownHistoryRows: Sendable {
    let digests: [String]
    let rows: [AnyCodable]

    public static func requestState(_ known: Self?) -> AnyCodable {
        AnyCodable(known.map { ["messages": AnyCodable($0.digests)] } ?? [:])
    }
}

extension OpenClawChatHistoryPayload {
    struct StateRevision: Codable {
        let messages: [String]?
    }

    public var knownRows: OpenClawChatKnownHistoryRows? {
        guard let digests = self.stateRevision?.messages, let messages, digests.count == messages.count
        else { return nil }
        return OpenClawChatKnownHistoryRows(digests: digests, rows: messages)
    }

    /// Nil when the page names a row the request didn't list.
    public func resolvingRows(from known: OpenClawChatKnownHistoryRows?) -> Self? {
        guard self.stateRevision?.messages != nil, self.decodedMessages == nil, let messages else { return self }
        let rows = messages.compactMap { row -> AnyCodable? in
            guard let position = row.intValue else { return row }
            guard let known, known.rows.indices.contains(position) else { return nil }
            return known.rows[position]
        }
        guard rows.count == messages.count else { return nil }
        var page = self
        page.messages = rows
        return page
    }
}
