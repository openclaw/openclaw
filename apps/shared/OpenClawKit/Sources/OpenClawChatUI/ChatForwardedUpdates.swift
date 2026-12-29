import SwiftUI

/// Where a forwarded message sits among consecutive messages from one chat. The first names the chat;
/// each one draws its own bubble.
struct ChatForwardedPlacement: Hashable {
    let showsSource: Bool
}

extension EnvironmentValues {
    /// Set on a message that belongs to a run of forwarded messages from one chat.
    @Entry var openClawChatForwardedRun = false
}

#if os(iOS)
enum ChatForwardedRuns {
    static func placements(in rows: [ChatTranscriptRow]) -> [UUID: ChatForwardedPlacement] {
        var placements: [UUID: ChatForwardedPlacement] = [:]
        var previous: (id: UUID, source: String)?
        for row in rows {
            guard case let .message(message) = row, let source = self.source(of: message) else {
                previous = nil
                continue
            }
            if let previous, previous.source == source {
                if placements[previous.id] == nil {
                    placements[previous.id] = ChatForwardedPlacement(showsSource: true)
                }
                placements[message.presentationID] = ChatForwardedPlacement(showsSource: false)
            }
            previous = (message.presentationID, source)
        }
        return placements
    }

    /// The source chat of a text-only forwarded message.
    private static func source(of message: OpenClawChatMessage) -> String? {
        guard message.role == "assistant", message.isForwardedTurnBoundary,
              message.content.allSatisfy({
                  ChatMessageVisibleText.isVisibleContentType($0.type, role: message.role) &&
                      !$0.isInlineAttachment && $0.preview == nil
              }),
              ChatMessageVisibleText.hasVisibleText(in: message)
        else { return nil }
        return ChatPayloadDecoding.trimmedNonEmptyString(
            message.senderSession?.dictionaryValue?["sessionKey"]?.stringValue)
    }
}
#endif
