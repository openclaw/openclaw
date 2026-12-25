#if os(iOS)
import SwiftUI

public struct OpenClawChatQuestionComposer: View {
    @Binding private var text: String
    private let placeholder: String
    private let canSend: Bool
    private let send: () -> Void
    @State private var editor: UITextView?
    @State private var focusRequested = false
    @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 22

    public init(text: Binding<String>, placeholder: String, canSend: Bool, send: @escaping () -> Void) {
        self._text = text
        self.placeholder = placeholder
        self.canSend = canSend
        self.send = send
    }

    public var body: some View {
        let expanded = self.editor != nil || !self.text.isEmpty
        CleanComposerPhoneLayout(expanded: expanded, trailingControlsSpanRow: false) {
            ZStack(alignment: .leading) {
                if self.text.isEmpty {
                    ChatComposerPlaceholder(text: self.placeholder, compactText: nil)
                        .accessibilityHidden(true)
                }
                ChatComposerTextViewIOS(
                    text: self.$text,
                    focusRequested: self.focusRequested,
                    isEnabled: true,
                    minHeight: 0,
                    maxHeight: CleanChatComposerMetrics.editorMaxHeight(lineHeight: self.lineHeight),
                    onFocusChange: { editor in
                        self.editor = editor
                        self.focusRequested = false
                    },
                    onHistoryUp: { _ in false },
                    onHistoryDown: { false },
                    onPasteImageAttachment: nil)
                    .accessibilityLabel(Text(verbatim: self.placeholder))
            }
            .frame(
                maxWidth: .infinity,
                minHeight: expanded ? nil : CleanChatComposerMetrics.controlTouchSize,
                alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture { if self.editor == nil { self.focusRequested = true } }
            Color.clear.frame(width: 0, height: 0)
            ChatComposerPrimaryButton(
                role: .send,
                send: .init(
                    isEnabled: self.canSend,
                    isReplyRunning: false,
                    keepsReply: false,
                    fill: CleanChatComposerMetrics.sendFill,
                    disabledFill: CleanChatComposerMetrics.disabledSendFill,
                    ink: CleanChatComposerMetrics.sendInk(enabled: self.canSend),
                    borderOpacity: CleanChatComposerMetrics.sendBorderOpacity(enabled: self.canSend),
                    queueModes: [],
                    action: { _ in
                        guard self.canSend else { return }
                        self.editor?.resignFirstResponder()
                        self.send()
                    }),
                stop: .init(canStop: false, isAborting: false, ink: .clear, action: {}),
                talkControl: nil,
                sessionKey: "",
                controlSize: CleanChatComposerMetrics.controlTouchSize,
                visualSize: CleanChatComposerMetrics.primaryVisualSize)
        }
        .modifier(CleanChatComposerSurface(
            cornerRadius: CleanChatComposerMetrics.cornerRadius(expanded: expanded), usesSystemGlassEdge: true))
    }
}

public struct OpenClawChatWorkingLine: View {
    private let showsPhrases: Bool
    @State private var seed = UUID().uuidString
    @State private var bucket = 0

    public init(showsPhrases: Bool = false) {
        self.showsPhrases = showsPhrases
    }

    public var body: some View {
        ChatTypingIndicatorBubble(
            showsAssistantAvatar: false,
            status: self.showsPhrases ? ChatWorkingPhrase.resources[ChatWorkingPhrase.index(
                seed: self.seed, bucket: self.bucket)] : nil)
            .task {
                guard self.showsPhrases else { return }
                while !Task.isCancelled {
                    do {
                        try await Task.sleep(for: .milliseconds(ChatWorkingPhrase.rotateEveryMilliseconds))
                    } catch { return }
                    self.bucket += 1
                }
            }
    }
}
#endif
