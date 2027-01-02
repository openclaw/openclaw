#if os(iOS)
import OpenClawKit
import SwiftUI

/// A short exchange over an idle composer, in the chat's own views, so it always shows the app's current theme.
/// It fills the height it is given and takes no input.
public struct OpenClawChatAppearanceSample: View {
    private static let composerInset: CGFloat = 10

    private let agentName: String
    private let userAccent: Color
    @State private var width: CGFloat = 0

    public init(agentName: String, userAccent: Color) {
        self.agentName = agentName
        self.userAccent = userAccent
    }

    public var body: some View {
        Color.clear
            .overlay(alignment: .top) { self.messages }
            .overlay(alignment: .bottom) { self.composer }
            .background { OpenClawChatTheme.background }
            .clipped()
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { self.width = $0 }
            .allowsHitTesting(false)
    }

    private var messages: some View {
        let column = ChatColumnLayout(paneWidth: self.width)
        return VStack(spacing: 24) {
            self.message("user", String(localized: "Plan a quiet weekend in Lisbon"))
            self.message("assistant", String(localized: """
            Here’s a light plan for Saturday:

            - **Morning:** coffee at the market, then the river walk
            - **Lunch:** the small place on Rua das Flores, booked for 13:00
            - **Afternoon:** the tile museum, open until 18:00
            """))
        }
        .chatColumn(column)
        .padding(.top, 16)
        .fixedSize(horizontal: false, vertical: true)
        .environment(\.openClawChatColumn, column)
        .environment(\.openClawChatUserAccent, self.userAccent)
        .environment(\.openClawAssistantIdentity, ChatAssistantIdentity(name: self.agentName))
    }

    private func message(_ role: String, _ text: String) -> some View {
        ChatMessageBubble(
            message: OpenClawChatMessage(
                role: role,
                content: [OpenClawChatMessageContent(
                    type: "text", text: text, mimeType: nil, fileName: nil, content: nil)],
                timestamp: nil),
            style: .standard,
            markdownVariant: .standard,
            displayOptions: [],
            contextWindowTokens: nil,
            userMessageExpanded: false,
            onToggleUserMessageExpanded: {},
            inlineWidgetScope: ChatInlineWidgetScope(
                modelID: ObjectIdentifier(Self.self),
                sessionTarget: OpenClawChatSessionTarget(sessionKey: "main", agentID: nil),
                sessionGeneration: 0),
            mediaPlaybackAllowed: { false })
    }

    private var composer: some View {
        CleanComposerPhoneLayout(expanded: false, trailingControlsSpanRow: false) {
            ChatComposerPlaceholder(
                text: String(format: String(localized: "Message %@"), self.agentName), compactText: nil)
                .frame(
                    maxWidth: .infinity, minHeight: CleanChatComposerMetrics.controlTouchSize, alignment: .leading)
            CompactChatAttachmentLabel()
            HStack(spacing: 0) {
                ChatComposerMicSymbol.image()
                    .font(OpenClawChatTypography.composerMicGlyph)
                    .foregroundStyle(CleanChatComposerMetrics.footerInk)
                    .frame(width: CleanChatComposerMetrics.glyphControlWidth)
                ChatComposerPrimaryButton(
                    role: .talk,
                    send: .init(
                        isEnabled: false,
                        isReplyRunning: false,
                        keepsReply: false,
                        fill: CleanChatComposerMetrics.sendFill,
                        disabledFill: CleanChatComposerMetrics.disabledSendFill,
                        ink: CleanChatComposerMetrics.sendInk(enabled: true),
                        borderOpacity: 0,
                        queueModes: [],
                        action: { _ in }),
                    stop: .init(canStop: false, isAborting: false, ink: .clear, action: {}),
                    talkControl: OpenClawChatTalkControl(
                        isEnabled: false,
                        isListening: false,
                        isSpeaking: false,
                        isGatewayConnected: true,
                        statusText: "",
                        providerLabel: "",
                        toggle: { _ in }),
                    sessionKey: "",
                    controlSize: CleanChatComposerMetrics.controlTouchSize,
                    visualSize: CleanChatComposerMetrics.primaryVisualSize)
            }
        }
        .modifier(CleanChatComposerSurface(
            cornerRadius: CleanChatComposerMetrics.cornerRadius(expanded: false), usesSystemGlassEdge: true))
        .padding(Self.composerInset)
        .background(alignment: .bottom) {
            // The reply runs out under the composer, as it does in the chat.
            OpenClawChatTheme.background
                .mask(LinearGradient(
                    stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.6)],
                    startPoint: .top,
                    endPoint: .bottom))
                .frame(height: 120)
        }
    }
}
#endif
