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
    public var allowsSendWhileDictating: Bool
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
        allowsSendWhileDictating: Bool = true,
        partialTranscript: String,
        level: Double,
        levelProvider: (@MainActor () -> Double)? = nil,
        start: @escaping @MainActor () async throws -> String?,
        finish: @escaping @MainActor () -> Void,
        cancel: @escaping @MainActor () -> Void)
    {
        self.phase = phase
        self.isAvailable = isAvailable
        self.allowsSendWhileDictating = allowsSendWhileDictating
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
        self.errorText = error.localizedDescription
    }
}
