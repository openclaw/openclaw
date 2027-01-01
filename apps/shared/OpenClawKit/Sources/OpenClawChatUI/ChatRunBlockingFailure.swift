import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// A failed reply that leaves the chat in a state the next message runs into. On the phone it is the
/// status strip's line, with the one action that resolves it, instead of a toast with the raw error
/// (ui/src/pages/chat/chat-gateway.ts and chat-view-notices-content.tsx).
enum ChatRunBlockingFailure: Equatable {
    /// The conversation moved on while the message waited; refreshing it lets the message go again.
    case conversationChanged
    /// Another run holds the conversation.
    case conversationBusy
    /// The ChatGPT plan reached its limit for use in other apps.
    case chatGPTUsageLimit(business: Bool)
    case replyNotSaved

    /// The Gateway's text for a message that didn't run because the conversation changed
    /// (src/shared/run-failure-notice.ts).
    static let sessionRefreshGuidance =
        "Your message didn't run because the conversation changed. Refresh the conversation, then send it again."
    static let usageURL = URL(string: "https://chatgpt.com/settings/usage")
    private static let businessLimitCode = "subscription_sharing_workplace_individual_usage_limit_exceeded"
    private static let consumerLimitCode = "subscription_sharing_usage_limit_exceeded"

    init?(_ chat: OpenClawChatEventPayload) {
        guard chat.state == "error" else { return nil }
        if chat.stopReason == "aborted-partial-persistence-failed" {
            self = .replyNotSaved
        } else if chat.errorKind == "state_contention" {
            self = .conversationBusy
        } else if let detail = chat.errorDetail, detail.provider == "openai", detail.httpStatus == 429,
                  let code = detail.providerErrorCode,
                  code == Self.businessLimitCode || code == Self.consumerLimitCode
        {
            self = .chatGPTUsageLimit(business: code == Self.businessLimitCode)
        } else if chat.errorMessage?.hasPrefix(Self.sessionRefreshGuidance) == true {
            self = .conversationChanged
        } else {
            return nil
        }
    }

    static let stripID = "run-failure"

    /// One fixed sentence per cause, never the error's own text. It leaves when its action resolves it,
    /// with the next message, or when another chat opens; the draft is not touched.
    @MainActor
    func status(refresh: @escaping @MainActor @Sendable () async -> Void) -> OpenClawChatStatus {
        func status(
            _ text: String,
            tone: OpenClawChatStatus.Tone,
            systemImage: String? = nil,
            providerMark: String? = nil,
            action: OpenClawChatStatus.Action? = nil) -> OpenClawChatStatus
        {
            OpenClawChatStatus(
                id: Self.stripID,
                priority: OpenClawChatStatusPriority.runBlocked,
                text: text,
                tone: tone,
                systemImage: systemImage,
                providerMark: providerMark,
                action: action,
                clearing: .onSend)
        }
        switch self {
        case .conversationChanged:
            return status(
                String(localized: "The conversation changed"),
                tone: .error,
                systemImage: "exclamationmark.circle",
                action: OpenClawChatStatus.Action(title: String(localized: "Refresh"), perform: refresh))
        case .conversationBusy:
            return status(
                String(localized: "The conversation is busy"),
                tone: .info,
                systemImage: "clock",
                action: OpenClawChatStatus.Action(title: String(localized: "Check status"), perform: refresh))
        case .replyNotSaved:
            return status(
                String(localized: "Reply not saved. Copy it to keep it"),
                tone: .error,
                systemImage: "exclamationmark.circle")
        case .chatGPTUsageLimit(business: false):
            return status(
                String(localized: "ChatGPT limit reached"),
                tone: .error,
                providerMark: "openai",
                action: OpenClawChatStatus.Action(title: String(localized: "Manage usage")) {
                    #if os(iOS)
                    if let url = Self.usageURL { _ = await UIApplication.shared.open(url) }
                    #endif
                })
        case .chatGPTUsageLimit(business: true):
            return status(
                String(localized: "ChatGPT limit reached"),
                tone: .error,
                providerMark: "openai",
                action: OpenClawChatStatus.Action(title: String(localized: "Ask admin")) {
                    #if os(iOS)
                    ChatRunBlockingFailure.shareAdminRequest()
                    #endif
                })
        }
    }

    #if os(iOS)
    /// The system share sheet with the request for the workspace admin already written, the same text
    /// the web copies.
    @MainActor
    private static func shareAdminRequest() {
        let request = String(localized: """
        I’ve reached the limit for using my ChatGPT plan in OpenClaw. \
        Could you increase our workspace’s usage limits so I can continue?

        Go to admin.openai.com → Workspace → Usage limits. Thank you!
        """)
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        var top = scene?.keyWindow?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed {
            top = next
        }
        guard let top else { return }
        let sheet = UIActivityViewController(activityItems: [request], applicationActivities: nil)
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = top.view
            popover.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.maxY, width: 0, height: 0)
            popover.permittedArrowDirections = .down
        }
        top.present(sheet, animated: true)
    }
    #endif
}
