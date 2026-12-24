import Foundation

/// The first message of a chat whose session does not exist yet. It goes out in the request that creates the
/// session, so the session and its first turn are created together.
public struct OpenClawChatOpeningTurn: Sendable {
    public let message: String
    public let mentions: [OpenClawChatHumanMention]
    public let attachments: [OpenClawChatAttachmentPayload]
    public let idempotencyKey: String

    public init(
        message: String,
        mentions: [OpenClawChatHumanMention],
        attachments: [OpenClawChatAttachmentPayload],
        idempotencyKey: String)
    {
        self.message = message
        self.mentions = mentions
        self.attachments = attachments
        self.idempotencyKey = idempotencyKey
    }
}

/// The session was created but refused its first message. The chat exists now and the message goes back to its
/// composer.
public struct OpenClawChatOpeningTurnRejected: Error, LocalizedError, Sendable {
    public let message: String

    public init(message: String) {
        self.message = message
    }

    public var errorDescription: String? {
        self.message
    }
}

/// Creates the session with its first message. Returns the started run; throws
/// `OpenClawChatOpeningTurnRejected` when the session was created without the turn.
public typealias OpenClawChatSessionOpener = @MainActor (OpenClawChatOpeningTurn) async throws
    -> OpenClawChatSendResponse

extension OpenClawChatViewModel {
    /// Keeps this chat on the device until its first send, which `open` delivers with the request that creates
    /// the session. Until then the chat reads nothing for its key, stores no draft and offers no session settings.
    public func opensSessionOnFirstSend(_ open: @escaping OpenClawChatSessionOpener) {
        self.resetComposerDraftBinding()
        self.sessionOpener = (self.sessionKey, open)
        self.bootstrapTask?.cancel()
        self.isLoading = false
    }

    /// The session behind this chat has not been created yet.
    public var isAwaitingSessionOpen: Bool {
        self.sessionOpener?.key == self.sessionKey
    }

    /// The session now exists: load it like any opened chat and store its draft from here on.
    func finishSessionOpen() {
        guard self.isAwaitingSessionOpen else { return }
        self.sessionOpener = nil
        self.syncComposerDraftKey()
        self.load()
    }
}
