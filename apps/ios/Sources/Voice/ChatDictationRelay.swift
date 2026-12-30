import Foundation

enum ChatDictationSource: String {
    case system
    case gateway

    static let key = "chat.dictation.source"

    static func selected(in defaults: UserDefaults = .standard) -> Self {
        defaults.string(forKey: self.key).flatMap(Self.init(rawValue:)) ?? .system
    }
}

struct ChatDictationRelay {
    struct Created: Decodable {
        struct Audio: Decodable {
            let inputEncoding: String
            let inputSampleRateHz: Int
        }

        let sessionId: String
        let transcriptionSessionId: String?
        let audio: Audio?

        var supported: Bool {
            self.audio?.inputEncoding == "g711_ulaw" && self.audio?.inputSampleRateHz == 8000
        }
    }

    struct Event: Decodable {
        let transcriptionSessionId: String
        let type: String
        let text: String?
        let final: Bool?
        let reason: String?
        let message: String?
        let talkEvent: Identity?

        struct Identity: Decodable {
            let seq: Int?
        }
    }

    enum Failure: LocalizedError {
        case microphone, interrupted, unavailable, refused, tooLong, empty, timeout

        static func relayError(_ message: String?) -> Self {
            if let message = message?.lowercased(),
               message.contains("timed out") || message.hasSuffix(" timeout") || message.contains("deadline exceeded")
            {
                return .timeout
            }
            // The file relay reports the same unstructured limit error via RPC and talk.event.
            guard message?.range(
                of: #"Transcription audio exceeds the configured [0-9]+ byte limit"#,
                options: .regularExpression) != nil
            else { return .unavailable }
            return .tooLong
        }

        var errorDescription: String? {
            switch self {
            case .microphone: String(localized: "Enable OpenClaw in Settings → Privacy & Security → Microphone.")
            case .interrupted: String(localized: "Dictation interrupted. Check your microphone and try again.")
            case .unavailable: String(localized: "Gateway dictation failed. Check your connection and try again.")
            case .refused: String(
                    localized: "Gateway dictation is unavailable. Choose System (Apple Speech) in Voice & Talk.")
            case .tooLong: String(localized: "Gateway audio limit reached. Try a shorter recording.")
            case .empty: String(localized: "No speech heard. Try again and speak near the microphone.")
            case .timeout: String(localized: "Gateway dictation timed out. Try again.")
            }
        }
    }

    let id: String
    private(set) var closing = false
    private(set) var ended = false
    private var segments: [String] = []
    private var seen: Set<Int> = []

    init(id: String) {
        self.id = id
    }

    mutating func close() {
        self.closing = true
    }

    mutating func cancel() {
        self.ended = true
        self.segments.removeAll()
    }

    mutating func receive(_ event: Event) throws -> String? {
        guard !self.ended, event.transcriptionSessionId == self.id else { return nil }
        switch event.type {
        case "transcript" where event.final == true:
            if let seq = event.talkEvent?.seq, !self.seen.insert(seq).inserted { return nil }
            if let text = event.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                self.segments.append(text)
            }
        case "close":
            self.ended = true
            guard self.closing, event.reason == "completed" else { throw Failure.unavailable }
            guard !self.segments.isEmpty else { throw Failure.empty }
            return self.segments.joined(separator: " ")
        case "error":
            self.cancel()
            throw Failure.relayError(event.message)
        default:
            break
        }
        return nil
    }

    struct AudioEncoder {
        static let captureRate = 48000
        private static let samplesPerCode = captureRate / 8000
        private var sum = 0
        private var count = 0

        mutating func append(_ pcm: Data) -> Data {
            var output = Data(capacity: pcm.count / (Self.samplesPerCode * 2))
            pcm.withUnsafeBytes { bytes in
                for offset in stride(from: 0, to: bytes.count - 1, by: 2) {
                    self.sum += Int(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: Int16.self)))
                    self.count += 1
                    if self.count == Self.samplesPerCode {
                        output.append(ChatDictationRelay.muLaw(self.sum / self.count))
                        self.sum = 0
                        self.count = 0
                    }
                }
            }
            return output
        }
    }

    private static func muLaw(_ sample: Int) -> UInt8 {
        let magnitude = min(abs(sample), 32635) + 132
        let exponent = Int.bitWidth - magnitude.leadingZeroBitCount - 8
        let mantissa = (magnitude >> (exponent + 3)) & 15
        return UInt8((sample < 0 ? 127 : 255) ^ (exponent << 4 | mantissa))
    }
}
