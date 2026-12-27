import Foundation
import OpenClawKit

extension OpenClawChatSQLiteTranscriptCache {
    // MARK: - Portable cache record shaping

    /// Cache format v1 stores one JSON document per session/message row. Large
    /// attachment bodies and ordinary tool arguments are never cache data.
    static func cacheableMessages(_ messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        messages.suffix(maxCachedMessagesPerSession).map(self.cacheableMessage)
    }

    static func cacheableMessage(_ message: OpenClawChatMessage) -> OpenClawChatMessage {
        var cached = message.retiringPrivateCommandDisplay
        cached.activity = nil
        if let conflict = ChatWorkspaceConflict(message) {
            cached.details = conflict.cacheDetails
        } else if let waiting = ChatTaskNotice.waiting(in: message) {
            cached.details = AnyCodable(["waiting": AnyCodable(waiting)])
        } else {
            cached.details = self.cacheableDetails(message.details)
        }
        #if os(iOS)
        if message.isToolResult {
            cached.details = ChatCreatedAutomations.cachedReceipt(
                name: message.toolName, failed: message.isError, details: message.details) ?? cached.details
        }
        #endif
        cached.content = cached.content.map { item in
            var cached = item
            cached.thinkingSignature = nil
            cached.playback = nil
            cached.content = nil
            cached.preview = nil
            if cached.url?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(5).lowercased() == "data:" {
                cached.url = nil
            }
            if cached.openUrl?.trimmingCharacters(in: .whitespacesAndNewlines).prefix(5).lowercased() == "data:" {
                cached.openUrl = nil
            }
            cached.runId = nil
            cached.arguments = self.cacheableToolArguments(item)
            cached.details = self.cacheableDetails(item.details)
            #if os(iOS)
            if message.role == "assistant" || message.isNestedToolActivity {
                cached.arguments = ChatCreatedAutomations.cachedArguments(item) ?? cached.arguments
                if message.isNestedToolActivity, item.isToolResult {
                    cached.details = ChatCreatedAutomations.cachedReceipt(
                        name: item.name, failed: item.isError, details: item.details) ?? cached.details
                }
            }
            #endif
            return cached
        }
        return cached
    }

    static func readableMessages(_ messages: [OpenClawChatMessage]) -> [OpenClawChatMessage] {
        #if os(iOS)
        messages.filter { $0.role != "custom" || $0.customType != nil }
        #else
        messages
        #endif
    }

    private static func cacheableDetails(_ details: AnyCodable?) -> AnyCodable? {
        guard let diff = details?.dictionaryValue?["diff"]?.stringValue else { return nil }
        let capped = self.cacheableText(diff)
        guard !capped.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return AnyCodable(["diff": AnyCodable(capped)])
    }

    private static func cacheableToolArguments(_ item: OpenClawChatMessageContent) -> AnyCodable? {
        guard let type = item.type?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              ["toolcall", "tool_call", "tooluse", "tool_use"].contains(type)
        else { return nil }

        if let name = item.name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           ["dispatch_action", "tool_call"].contains(name),
           let id = item.arguments?.dictionaryValue?["id"]?.stringValue?
               .trimmingCharacters(in: .whitespacesAndNewlines),
               !id.isEmpty
        {
            let call = ToolDisplayRegistry.displayCall(name: item.name, args: item.arguments)
            var arguments = ["id": AnyCodable(id)]
            arguments["args"] = self.cacheablePatchArguments(name: call.name, args: call.args)
            return AnyCodable(arguments)
        }
        let call = ToolDisplayRegistry.displayCall(name: item.name, args: item.arguments)
        return self.cacheablePatchArguments(name: call.name, args: call.args)
    }

    private static func cacheablePatchArguments(name: String?, args: AnyCodable?) -> AnyCodable? {
        guard let name = name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              ["apply_patch", "applypatch", "patch"].contains(name),
              let arguments = args?.dictionaryValue
        else { return nil }

        for key in ["input", "patch", "diff"] {
            guard let value = arguments[key]?.stringValue,
                  !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { continue }
            return AnyCodable([key: AnyCodable(self.cacheableText(value))])
        }
        return nil
    }

    private static func cacheableText(_ value: String) -> String {
        let limit = 64000
        let truncationMarker = "\n...(truncated)..."
        let units = value.utf16
        guard units.count > limit else { return value }
        var end = units.index(units.startIndex, offsetBy: limit - truncationMarker.utf16.count)
        if String.Index(end, within: value) == nil {
            end = units.index(before: end)
        }
        guard let stringEnd = String.Index(end, within: value) else { return truncationMarker }
        return String(value[..<stringEnd]) + truncationMarker
    }
}
