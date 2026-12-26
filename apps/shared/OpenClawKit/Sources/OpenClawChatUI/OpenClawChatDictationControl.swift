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
    func beginDictation() -> SessionSnapshot {
        let session = self.currentSessionSnapshot()
        if let prior = self.lastDictationError, prior.session == session, self.errorText == prior.message {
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
    private(set) var pending: Bool?
    private var ready: OpenClawChatViewModel.SessionSnapshot?

    func canRequestSend(_ control: OpenClawChatDictationControl, in model: OpenClawChatViewModel) -> Bool {
        guard self.pending == nil, control.phase == .listening,
              control.allowsSendWithoutPreview || model.hasDraftToSend || !control.partialTranscript.isEmpty
        else { return false }
        return model.usesSuggestionComposer ? model.canAcceptSuggestion : model.canAcceptDraft
    }

    mutating func request(send: Bool) -> Bool {
        guard self.pending == nil else { return false }
        self.pending = send
        return true
    }

    mutating func complete(
        _ text: String,
        for session: OpenClawChatViewModel.SessionSnapshot,
        in model: OpenClawChatViewModel)
    {
        guard model.isCurrentSession(session), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return }
        model.appendDictationTranscript(text, for: session)
        if self.pending == true, model.canSend { self.ready = session }
    }

    mutating func consume(for model: OpenClawChatViewModel) -> Bool {
        defer { self = Self() }
        guard let ready else { return false }
        return model.isCurrentSession(ready) && model.canSend
    }
}
