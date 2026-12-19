import Foundation
import OpenClawProtocol

struct WatchVoiceRelay {
    struct Create: Encodable {
        let sessionKey: String
        let mode = "realtime"
        let transport = "gateway-relay"
        let brain = "agent-consult"
    }

    private struct Session: Decodable {
        struct Audio: Decodable {
            let inputEncoding: String
            let inputSampleRateHz: Int
            let outputEncoding: String
            let outputSampleRateHz: Int
        }

        let sessionId: String
        let voiceSessionId: String
        let relaySessionId: String?
        let mode: String
        let transport: String
        let audio: Audio
    }

    enum ErrorReason: String {
        case authentication = "Realtime provider authentication failed. Check the provider credentials and try again."
        case configuration = "Realtime session configuration was rejected. Check the provider and model settings."
        case rateLimitOrBilling = "Realtime provider cannot start this session right now. Try again later."
        case unavailable = "Realtime provider is unavailable. Try again later."
    }

    enum Event: Equatable {
        case ready, audio(Data), audioDone, clear, mark(String), talkEvent, error(ErrorReason?), close
        case toolCall, toolCallCancelled(String)
    }

    let sessionID: String
    private(set) var ready = false

    init(response: Data) throws {
        guard let session = try? JSONDecoder().decode(Session.self, from: response),
              !session.sessionId.isEmpty, session.voiceSessionId.utf8.elementsEqual(session.sessionId.utf8),
              session.relaySessionId.map({ $0.utf8.elementsEqual(session.sessionId.utf8) }) != false,
              session.mode == "realtime", session.transport == "gateway-relay",
              session.audio.inputEncoding == "pcm16", session.audio.outputEncoding == "pcm16",
              session.audio.inputSampleRateHz == 24000, session.audio.outputSampleRateHz == 24000
        else {
            throw WatchRealtimeMediaFailure(
                kind: .protocolError,
                message: String(localized: "Gateway audio requires a realtime provider with 24 kHz PCM audio."))
        }
        self.sessionID = session.sessionId
    }

    mutating func accept(_ frame: EventFrame) throws -> Event? {
        guard frame.event == "talk.event", let data = frame.payload?.dictionaryValue,
              let id = data["relaySessionId"]?.stringValue, id.utf8.elementsEqual(self.sessionID.utf8),
              let type = data["type"]?.stringValue else { return nil }
        switch type {
        case "ready":
            guard !self.ready else { return nil }
            self.ready = true
            return .ready
        case "close": return .close
        case "error": return .error(Self.errorReason(in: data))
        default: break
        }
        guard self.ready else { return nil }
        switch type {
        case "audio":
            guard let base64 = data["audioBase64"]?.stringValue, base64.utf8.count <= 524_288,
                  let bytes = Data(base64Encoded: base64), !bytes.isEmpty
            else {
                throw WatchRealtimeMediaFailure(
                    kind: .protocolError,
                    message: String(localized: "Invalid Gateway audio."))
            }
            return .audio(bytes)
        case "audioDone": return .audioDone
        case "clear": return .clear
        case "mark":
            guard let name = data["markName"]?.stringValue, !name.isEmpty else { return nil }
            return .mark(name)
        case "toolCall": return .toolCall
        case "toolCallCancelled":
            guard let id = data["callId"]?.stringValue else { return nil }
            return .toolCallCancelled(id)
        case "transcript", "toolResult":
            return data["talkEvent"] == nil ? nil : .talkEvent
        default: return nil
        }
    }

    private static func errorReason(in data: [String: AnyCodable]) -> ErrorReason? {
        guard data["code"]?.stringValue == "realtime_unavailable",
              data["transport"]?.stringValue == "gateway-relay",
              let message = data["message"]?.stringValue
        else { return nil }
        return ErrorReason(rawValue: message)
    }
}
