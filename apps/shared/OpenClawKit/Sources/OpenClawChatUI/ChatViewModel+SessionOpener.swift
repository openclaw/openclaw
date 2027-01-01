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

/// The session was created without taking this message. The chat exists now and the message goes back to its
/// composer. `runID` names a reply the session did start, from an earlier message, so Stop can reach it.
public struct OpenClawChatOpeningTurnRejected: Error, LocalizedError, Sendable {
    public let message: String
    public let runID: String?

    public init(message: String, runID: String? = nil) {
        self.message = message
        self.runID = runID
    }

    public var errorDescription: String? {
        self.message
    }
}

/// Creates the session with its first message. Returns the started run; throws
/// `OpenClawChatOpeningTurnRejected` when the session was created without the turn. The opener shows the person
/// why it threw.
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
        self.readMentionRoute()
    }

    /// Mentions use the Gateway's route-bound directory (`users.mentionable`), which needs only the
    /// connection's lease. The chat doesn't declare itself or read the presence roster until it exists.
    private func readMentionRoute() {
        let presence = self.sessionPresence
        let transport = self.transport
        presence.task?.cancel()
        presence.task = Task { [weak presence] in
            let lease = await transport.acquireCollaborationRouteLease()
            guard let presence, !Task.isCancelled else { return }
            presence.task = nil
            guard let lease else { return }
            presence.routeID = lease.routeID
            presence.hasMultiplePeople = lease.hasMultiplePeople == true
            presence.viewerProfileID = lease.userID
        }
    }

    #if os(iOS)
    /// The phone composer's model chip. The cold catalog reveals the name and its options together; a cached
    /// choice is ready now. A chat whose session doesn't exist yet has no model to show or change.
    var showsPhoneModelChip: Bool {
        !self.usesSuggestionComposer && !self.isWaitingForComposerModelName && !self.isAwaitingSessionOpen
    }
    #endif

    /// The session behind this chat has not been created yet.
    public var isAwaitingSessionOpen: Bool {
        self.sessionOpener?.key == self.sessionKey
    }

    /// The session now exists: load it like any opened chat and store its draft from here on.
    func finishSessionOpen() {
        guard self.isAwaitingSessionOpen else { return }
        self.sessionOpener = nil
        self.sessionPresence.reset(keepingDeclaration: false)
        self.syncComposerDraftKey()
        self.load()
    }
}
