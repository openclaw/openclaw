import Foundation

public struct OpenClawChatDictationControl {
    public enum Phase: Equatable {
        case idle
        case starting
        case listening
        case processing

        var statusText: String {
            switch self {
            case .idle: String(localized: "Not listening")
            case .starting: String(localized: "Starting dictation…")
            case .listening: String(localized: "Listening…")
            case .processing: String(localized: "Finishing dictation…")
            }
        }
    }

    public var phase: Phase
    public var isAvailable: Bool
    public var allowsSendWithoutPreview: Bool
    public var partialTranscript: String
    public var level: Double
    public var start: @MainActor () async throws -> String?
    public var finish: @MainActor () -> Void
    public var cancel: @MainActor () -> Void

    private let levelProvider: (@MainActor () -> Double)?

    /// When supplied, `levelProvider` overrides `level` only for live waveform rendering.
    public init(
        phase: Phase,
        isAvailable: Bool,
        allowsSendWithoutPreview: Bool = false,
        partialTranscript: String,
        level: Double,
        levelProvider: (@MainActor () -> Double)? = nil,
        start: @escaping @MainActor () async throws -> String?,
        finish: @escaping @MainActor () -> Void,
        cancel: @escaping @MainActor () -> Void)
    {
        self.phase = phase
        self.isAvailable = isAvailable
        self.allowsSendWithoutPreview = allowsSendWithoutPreview
        self.partialTranscript = partialTranscript
        self.level = level
        self.levelProvider = levelProvider
        self.start = start
        self.finish = finish
        self.cancel = cancel
    }

    public var isActive: Bool {
        self.phase != .idle
    }

    /// Resolve only in the waveform leaf, never while constructing the enclosing chat view.
    @MainActor var resolvedLevel: Double {
        self.levelProvider?() ?? self.level
    }
}

extension OpenClawChatViewModel {
    func isCurrentDictationError(_ message: String?) -> Bool {
        guard let prior = self.lastDictationError, prior.message == message else { return false }
        return prior.session == self.currentSessionSnapshot()
    }

    func beginDictation() -> SessionSnapshot {
        let session = self.currentSessionSnapshot()
        if self.isCurrentDictationError(self.errorText) {
            self.errorText = nil
        }
        self.lastDictationError = nil
        return session
    }

    func appendDictationTranscript(_ transcript: String, for session: SessionSnapshot) {
        guard self.isCurrentSession(session) else { return }
        if self.input.isEmpty {
            self.input = transcript
        } else {
            let separator = self.input.last?.isWhitespace == true ? "" : " "
            self.input += separator + transcript
        }
    }

    func setDictationError(_ error: Error, for session: SessionSnapshot) {
        guard self.isCurrentSession(session) else { return }
        let message = error.localizedDescription
        self.lastDictationError = (session, message)
        self.errorText = message
    }
}

@MainActor
struct ChatDictationDelivery {
    /// Send authorizes only the draft visible at the tap, plus the final transcript.
    private struct Draft: Equatable {
        let session: OpenClawChatViewModel.SessionSnapshot
        let revision: UInt64
        let text: String
        let attachmentIDs: Set<UUID>
        let reply: OpenClawChatReplyTarget?
        let mentions: [ChatMentionPick]

        @MainActor init(_ model: OpenClawChatViewModel) {
            self.session = model.currentSessionSnapshot()
            self.revision = model.composerRevision(for: model.sessionKey)
            self.text = model.input
            // Staging moves a tile between collections without changing its identity.
            self.attachmentIDs = Set(model.composerAttachments.map(\.id))
                .union(model.composerPreparingAttachments.map(\.id))
            self.reply = model.replyTarget
            self.mentions = model.composerMentionPicks
        }
    }

    private enum State {
        case idle, draft
        case requested(Draft)
        case ready(Draft)
    }

    private var state: State = .idle

    func canRequestSend(_ control: OpenClawChatDictationControl, in model: OpenClawChatViewModel) -> Bool {
        guard case .idle = self.state, control.phase == .listening,
              control.allowsSendWithoutPreview || model.hasDraftToSend || !control.partialTranscript.isEmpty
        else { return false }
        return model.usesSuggestionComposer ? model.canAcceptSuggestion : model.canAcceptDraft
    }

    mutating func request(send: Bool, in model: OpenClawChatViewModel) -> Bool {
        guard case .idle = self.state else { return false }
        self.state = send ? .requested(Draft(model)) : .draft
        return true
    }

    mutating func complete(
        _ text: String,
        for session: OpenClawChatViewModel.SessionSnapshot,
        in model: OpenClawChatViewModel)
    {
        guard model.isCurrentSession(session), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return }
        let unchanged = if case let .requested(draft) = self.state {
            draft == Draft(model)
        } else { false }
        model.appendDictationTranscript(text, for: session)
        self.state = unchanged && model.canSend ? .ready(Draft(model)) : .draft
    }

    mutating func consume(for model: OpenClawChatViewModel) -> Bool {
        defer { self = Self() }
        guard case let .ready(draft) = self.state else { return false }
        return model.isCurrentSession(draft.session) && draft == Draft(model) && model.canSend
    }
}
