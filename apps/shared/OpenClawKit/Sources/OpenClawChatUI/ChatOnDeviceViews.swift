#if os(iOS)
import SwiftUI

@MainActor
enum ChatOnDeviceSymbol {
    static let name = UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"
}

/// Text-sized, with a full-size touch target that does not move the lines around it.
struct ChatOnDeviceLineButton: View {
    let title: String
    let action: @MainActor () -> Void

    var body: some View {
        Button(action: self.action) {
            Text(verbatim: self.title)
                .fontWeight(.semibold)
                .foregroundStyle(.primary)
                .padding(.vertical, 14)
                .contentShape(Rectangle())
                .padding(.vertical, -14)
        }
        .buttonStyle(.plain)
    }
}

/// Beside or under a queued message: the offer to answer it on this device, or why it waits for the agent.
struct ChatOnDeviceQueuedLine: View {
    let viewModel: OpenClawChatViewModel
    let messageID: UUID
    let agentName: String?
    var followsCaption = false
    var onAnswer: () -> Void = {}

    var body: some View {
        if let note = self.viewModel.onDeviceRefusalNote(self.messageID, agentName: self.agentName) {
            self.separator
            Text(verbatim: note)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("chat-on-device-note")
        } else if let answer = self.viewModel.answerOnDeviceAction(self.messageID) {
            self.separator
            ChatOnDeviceLineButton(title: answer.title) {
                answer.start()
                self.onAnswer()
            }
            .accessibilityIdentifier("chat-answer-on-device")
        }
    }

    @ViewBuilder
    private var separator: some View {
        if self.followsCaption {
            Text(verbatim: " · ")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
        }
    }
}

/// Names what wrote the reply above it, where the agent's name or avatar would otherwise be assumed.
private struct ChatOnDeviceSourceLine<Trailing: View>: View {
    let text: String
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack(spacing: 0) {
            Image(systemName: ChatOnDeviceSymbol.name)
                .padding(.trailing, 5)
                .accessibilityHidden(true)
            Text(verbatim: self.text)
            self.trailing
        }
        .font(OpenClawChatTypography.footnote)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-on-device-source")
    }
}

/// The answer while it is being written, under its question.
struct ChatOnDeviceLiveAnswer: View {
    let answers: OpenClawOnDeviceAnswers
    let markdownVariant: ChatMarkdownVariant

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if !self.answers.liveText.isEmpty {
                ChatStreamingAssistantBubble(
                    text: ChatStreamingAssistantText(sourceText: self.answers.liveText, includesThinking: false),
                    markdownVariant: self.markdownVariant,
                    showsAssistantAvatar: false)
                    .equatable()
            }
            ChatOnDeviceSourceLine(
                text: String(format: String(localized: "Answering on this %@"), self.answers.deviceName))
            {
                Text(verbatim: " · ").accessibilityHidden(true)
                ChatOnDeviceLineButton(title: String(localized: "Stop"), action: self.answers.stop)
                    .accessibilityIdentifier("chat-stop-on-device")
            }
            .padding(.top, self.answers.liveText.isEmpty ? 5 : 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, OpenClawChatView.Layout.messageSpacing / 2)
        .environment(\.openClawAssistantIdentity, .onDevice(self.answers.deviceName))
    }
}

struct ChatOnDeviceAnswerRow<MenuItems: View>: View {
    let message: OpenClawChatMessage
    let readWholeChat: Bool
    let deviceName: String
    let markdownVariant: ChatMarkdownVariant
    @ViewBuilder let menu: () -> MenuItems

    var body: some View {
        let text = ChatMessageVisibleText.visibleText(in: self.message)
        VStack(alignment: .leading, spacing: 4) {
            ChatMarkdownRenderer(
                text: text,
                context: .assistant,
                variant: self.markdownVariant,
                typography: .response,
                textColor: OpenClawChatTheme.assistantText,
                isComplete: true)
                .padding(.vertical, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
            ChatOnDeviceSourceLine(text: self.source) {}
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .chatAgentReplyMenu(previewText: text, items: self.menu)
        .environment(\.openClawAssistantIdentity, .onDevice(self.deviceName))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(verbatim: self.source))
        .accessibilityIdentifier("chat-on-device-answer")
    }

    private var source: String {
        String(
            format: self.readWholeChat
                ? String(localized: "Answered on this %@")
                : String(localized: "Answered on this %@ from part of the chat"),
            self.deviceName)
    }
}

struct ChatOnDeviceTurnActions: View {
    let viewModel: OpenClawChatViewModel
    let turnID: String
    let agentName: String?

    var body: some View {
        Button {
            self.viewModel.sendOnDeviceTurnToAgent(self.turnID)
        } label: {
            chatActionLabel(
                Text(verbatim: self.agentName.map { String(format: String(localized: "Ask %@ Instead"), $0) }
                    ?? String(localized: "Ask Agent Instead")),
                systemImage: "arrow.up.message")
        }
        Button(role: .destructive) {
            self.viewModel.deleteOnDeviceTurn(self.turnID)
        } label: {
            chatActionLabel("Delete", systemImage: "trash")
        }
    }
}

extension ChatAssistantIdentity {
    fileprivate static func onDevice(_ deviceName: String) -> Self {
        Self(name: deviceName)
    }
}
#endif
