#if os(iOS)
import Foundation
import OpenClawKit

extension ChatTranscriptRow {
    struct PluginViews: Hashable {
        struct Invocation: Hashable {
            let runID: String?
            let source: UUID?
            let callID: String
        }

        struct Item: Hashable, Identifiable {
            let id: Invocation
            let title: String
            let summary: String
        }

        let id: UUID
        let timestamp: Double?
        let runID: String?
        let items: [Item]

        init?(_ message: OpenClawChatMessage, seen: inout Set<Invocation>) {
            guard message.isError != true else { return nil }
            var items: [Item] = []
            func append(_ details: AnyCodable?, callID: String?, name: String?, runID: String?) {
                guard let view = details?.dictionaryValue?["pluginView"]?.dictionaryValue,
                      view["type"]?.stringValue == "plugin_view",
                      let callID = ChatPayloadDecoding.trimmedNonEmptyString(callID),
                      let name = ChatPayloadDecoding.trimmedNonEmptyString(name),
                      view["toolCallId"]?.stringValue == callID, view["toolName"]?.stringValue == name,
                      ChatPayloadDecoding.trimmedNonEmptyString(view["pluginId"]?.stringValue) != nil,
                      let title = ChatPayloadDecoding.trimmedNonEmptyString(view["viewId"]?.stringValue),
                      let summary = ChatPayloadDecoding.trimmedNonEmptyString(view["summary"]?.stringValue),
                      let version = view["version"]?.intValue, (1...65535).contains(version), view["payload"] != nil
                else { return }
                let key = Invocation(runID: runID, source: runID == nil ? message.id : nil, callID: callID)
                guard seen.insert(key).inserted else { return }
                items.append(Item(id: key, title: title, summary: summary))
            }
            if message.isToolResult {
                append(message.details, callID: message.toolCallId, name: message.toolName, runID: message.workRunID)
            } else if message.role == "assistant" || message.isNestedToolActivity {
                for block in message.content where block.isToolResult && block.isError != true {
                    append(block.details, callID: block.id, name: block.name, runID: block.runId ?? message.workRunID)
                }
            }
            guard !items.isEmpty else { return nil }
            var bytes = message.id.uuid
            bytes.2 ^= 0x80
            self.id = UUID(uuid: bytes)
            self.timestamp = message.timestamp
            self.runID = message.workRunID
            self.items = items
        }
    }
}
#endif
