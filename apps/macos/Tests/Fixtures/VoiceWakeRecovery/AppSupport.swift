// Minimal app dependencies for the standalone production-owner test.
import Foundation
import SwabbleKit

typealias Match = WakeWordGateMatch

enum VoiceWakeChime { case none }
enum VoiceWakeTestState { case listening, finalizing, failed(String), detected(String), hearing(String) }
@MainActor final class AppState {
    var swabbleEnabled = true, swabbleTriggerWords = ["openclaw"], voiceWakeMicID = "", voiceWakeLocaleID = "",
        voiceWakeTriggersTalkMode = false, earBoostActive = false
    var voiceWakeTriggerChime = VoiceWakeChime.none, voiceWakeSendChime = VoiceWakeChime.none
    func setTalkEnabled(_ b: Bool) {}
}

enum AppVoiceRuntime {
    typealias State = @MainActor @Sendable () -> AppState?
    typealias PrepareForward = @Sendable (String, String?) async -> String
    typealias Forward = @Sendable (String) async -> Result<Void, Error>
}

func sanitizeVoiceWakeTriggers(_ triggers: [String]) -> [String] {
    triggers
}

struct VoicePermissions {
    func granted() -> Bool {
        true
    }
}

enum VoiceOverlayTextFormatting {
    static func delta(after: String, current: String) -> String {
        ""
    }

    static func makeAttributed(committed: String, volatile: String, isFinal: Bool) -> String {
        ""
    }
}

struct AppLaunchRuntimePlan {
    static let current = Self()
    let allowsActivation = false
}

enum PermissionManager {
    static func voiceWakePermissionsGranted() -> Bool {
        false
    }

    static func reportDeferredRequest() {}
}

enum VoiceWakeChimePlayer { static func play(_ chime: VoiceWakeChime) {} }
struct DiagnosticsFileLog {
    static let shared = Self()

    func log(category: String, event: String, fields: [String: String] = [:]) {}
}

@MainActor final class VoiceSessionCoordinator {
    enum Reason { case explicit }
    enum Outcome { case empty }
    func dismiss(token: UUID, reason: Reason, outcome: Outcome) {}
    func updatePartial(token: UUID, text: String, attributed: String) {}
    func updateLevel(token: UUID, _ level: Double) {}
    func startSession(
        text: String,
        attributed: String,
        forwardEnabled: Bool,
        voiceWakeTrigger: String?) -> UUID
    {
        UUID()
    }

    func finalize(
        token: UUID,
        text: String,
        sendChime: VoiceWakeChime,
        autoSendAfter: Double,
        voiceWakeTrigger: String?) {}
}

/// Runtime uses the app's interpolated logger wrapper.
struct SimLog: ExpressibleByStringLiteral, ExpressibleByStringInterpolation {
    init(stringLiteral: String) {}
    init(stringInterpolation: StringInterpolation) {}
    struct StringInterpolation: StringInterpolationProtocol {
        enum Privacy {
            enum Mask { case hash }
            case `public`
            case `private`(mask: Mask)
        }

        init(literalCapacity: Int, interpolationCount: Int) {}
        mutating func appendLiteral(_ s: String) {}
        mutating func appendInterpolation(_ x: some Any) {}
        mutating func appendInterpolation(_ x: some Any, privacy: Privacy) {}
    }

    static func + (l: SimLog, r: SimLog) -> SimLog {
        ""
    }
}

struct Logger {
    init(subsystem: String, category: String) {}
    func info(_ text: SimLog) {}
    func debug(_ text: SimLog) {}
    func warning(_ text: SimLog) {}
    func error(_ text: SimLog) {}
}
