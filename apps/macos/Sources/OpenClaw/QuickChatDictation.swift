import Foundation
import OpenClawKit
#if OPENCLAW_TINYASR_NATIVE
import OpenClawTinyASR
#endif

struct QuickChatDictationTextUpdate: Equatable, Sendable {
    let text: String
    let selection: NSRange
}

struct QuickChatDictationTextSession: Equatable, Sendable {
    let baseText: String
    let replacementRange: NSRange

    init(baseText: String, replacementRange: NSRange) {
        let utf16Count = baseText.utf16.count
        let location = min(max(0, replacementRange.location), utf16Count)
        let length = min(max(0, replacementRange.length), utf16Count - location)
        self.baseText = baseText
        self.replacementRange = NSRange(location: location, length: length)
    }

    func update(transcript: String) -> QuickChatDictationTextUpdate {
        let transcript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !transcript.isEmpty,
              let range = Range(self.replacementRange, in: self.baseText)
        else {
            return QuickChatDictationTextUpdate(
                text: self.baseText,
                selection: NSRange(location: self.replacementRange.location, length: 0))
        }

        let insertion = self.spacedInsertion(transcript, at: range)
        let text = self.baseText.replacingCharacters(in: range, with: insertion)
        return QuickChatDictationTextUpdate(
            text: text,
            selection: NSRange(
                location: self.replacementRange.location + insertion.utf16.count,
                length: 0))
    }

    private func spacedInsertion(_ transcript: String, at range: Range<String.Index>) -> String {
        guard self.replacementRange.length == 0 else { return transcript }
        let prefix = self.baseText[..<range.lowerBound]
        let suffix = self.baseText[range.upperBound...]
        var insertion = transcript
        if let previous = prefix.last, !previous.isWhitespace,
           let first = insertion.first, !first.isWhitespace
        {
            insertion.insert(" ", at: insertion.startIndex)
        }
        if let next = suffix.first, !next.isWhitespace, !Self.isPunctuation(next),
           let last = insertion.last, !last.isWhitespace
        {
            insertion.append(" ")
        }
        return insertion
    }

    private static func isPunctuation(_ character: Character) -> Bool {
        character.unicodeScalars.allSatisfy { CharacterSet.punctuationCharacters.contains($0) }
    }
}

/// Short-lived speech recognition dedicated to the Quick Chat composer.
/// A private serial queue owns every Speech/AVFoundation object so audio work
/// stays off the main actor and `stop()` can synchronously release the mic.
final class QuickChatDictation: @unchecked Sendable {
    enum Event: Sendable {
        case transcript(String)
        case finished
        case failed
        /// The on-device engine could not load; nothing was transcribed.
        case onDeviceUnavailable
    }

    #if OPENCLAW_TINYASR_NATIVE
    static let includesOnDeviceEngine = true
    private var onDevice: OnDeviceDictation?
    private var isFinishing = false
    #else
    static let includesOnDeviceEngine = false
    #endif

    typealias UpdateHandler = @MainActor @Sendable (Event) -> Void

    private let queue = DispatchQueue(label: "ai.openclaw.quickchat.dictation")
    private let capture = SpeechCaptureResources(mode: .dictation)
    private var sessionID = UUID()

    func start(onDevice files: DictationPackStore.Files? = nil, onUpdate: @escaping UpdateHandler) async throws {
        try await withCheckedThrowingContinuation { continuation in
            self.queue.async {
                do {
                    try self.startLocked(onDevice: files, onUpdate: onUpdate)
                    continuation.resume()
                } catch {
                    self.stopLocked()
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func stop() {
        self.queue.sync {
            self.stopLocked()
        }
    }

    /// Closes the microphone and corrects the text. False when the engine has no final pass to run.
    func finish(onUpdate: @escaping UpdateHandler) -> Bool {
        #if OPENCLAW_TINYASR_NATIVE
        self.queue.sync {
            guard let onDevice = self.onDevice else { return self.isFinishing }
            self.onDevice = nil
            self.isFinishing = true
            self.capture.stop()
            let sessionID = self.sessionID
            Task {
                let transcript = await onDevice.finish()
                guard self.queue.sync(execute: { self.sessionID == sessionID }) else { return }
                await MainActor.run {
                    if !transcript.isEmpty { onUpdate(.transcript(transcript)) }
                    onUpdate(.finished)
                }
            }
            return true
        }
        #else
        false
        #endif
    }

    private func startLocked(onDevice files: DictationPackStore.Files?, onUpdate: @escaping UpdateHandler) throws {
        self.stopLocked()
        let sessionID = UUID()
        self.sessionID = sessionID

        #if OPENCLAW_TINYASR_NATIVE
        if let files {
            let deliver: @Sendable (Event) -> Void = { [weak self] event in
                self?.queue.async { [weak self] in
                    guard self?.sessionID == sessionID else { return }
                    Task { @MainActor in onUpdate(event) }
                }
            }
            let onDevice = OnDeviceDictation(
                files: files,
                onTranscript: { deliver(.transcript($0)) },
                onFailure: { deliver(.onDeviceUnavailable) })
            self.onDevice = onDevice
            try self.capture.start(append: onDevice.append)
            return
        }
        #endif

        try self.capture.start(localeID: Locale.current.identifier) { [weak self] update in
            guard let self else { return }
            self.queue.async { [weak self] in
                guard let self, self.sessionID == sessionID else { return }
                if update.error != nil || update.isFinal {
                    self.stopLocked()
                }
                Task { @MainActor in
                    if let transcript = update.transcript {
                        onUpdate(.transcript(transcript))
                    }
                    if update.error != nil {
                        onUpdate(.failed)
                    } else if update.isFinal {
                        onUpdate(.finished)
                    }
                }
            }
        }
    }

    private func stopLocked() {
        self.sessionID = UUID()
        self.capture.stop()
        #if OPENCLAW_TINYASR_NATIVE
        self.onDevice = nil
        self.isFinishing = false
        #endif
    }
}
