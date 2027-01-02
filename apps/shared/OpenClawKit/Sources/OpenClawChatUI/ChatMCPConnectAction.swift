#if os(iOS)
import Foundation
import OpenClawKit

struct ChatMCPConnectAction: Identifiable, Hashable, Sendable {
    let serverName: String
    let authorizationURL: URL
    let domain: String

    var id: String {
        self.serverName
    }

    init?(details: AnyCodable?) {
        guard let action = details?.dictionaryValue?["mcpConnect"]?.dictionaryValue,
              let name = ChatPayloadDecoding.trimmedNonEmptyString(action["serverName"]?.stringValue),
              let address = action["authorizationUrl"]?.stringValue,
              let url = chatSafeWebURL(address), url.user == nil, url.password == nil,
              let host = url.host, !host.isEmpty
        else { return nil }
        self.serverName = name
        self.authorizationURL = url
        self.domain = url.port.map { "\(host):\($0)" } ?? host
    }

    static func attach(to rows: inout [ChatTranscriptRow]) {
        var pending: [String?: [Self]] = [:]
        for index in rows.indices {
            guard case var .message(message) = rows[index], !rows[index].startsTurn else {
                pending.removeAll(keepingCapacity: true)
                continue
            }
            func record(_ details: AnyCodable?) {
                guard let action = Self(details: details) else { return }
                let run = message.workRunID
                if let previous = pending[run]?.firstIndex(where: { $0.id == action.id }) {
                    pending[run]?[previous] = action
                } else {
                    pending[run, default: []].append(action)
                }
            }
            if message.isToolResult {
                record(message.details)
            } else if message.role == "assistant" || message.isNestedToolActivity {
                for block in message.content where block.isToolResult {
                    record(block.details)
                }
            }
            guard !pending.isEmpty, !message.stoppedForToolUse, message.isCompletedReply,
                  let actions = pending.removeValue(forKey: message.workRunID) else { continue }
            message.presentationMCPConnectActions = actions
            rows[index] = .message(message)
        }
    }
}
#endif
