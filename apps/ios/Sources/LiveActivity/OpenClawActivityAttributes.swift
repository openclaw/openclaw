import ActivityKit
import Foundation

/// Shared schema used by the iOS app and the Live Activity widget extension.
///
/// One activity covers the whole app. It says what the agent is doing in words: the avatar, one
/// status mark and one line. No timer, no step count, no tool names.
struct OpenClawActivityAttributes: ActivityAttributes {
    var agentName: String
    var sessionKey: String

    struct ContentState: Codable, Hashable {
        enum Phase: String, CaseIterable, Codable, Hashable {
            /// The turn started; no step or action yet.
            case thinking
            /// A plan step, a tool step or waiting for subagents.
            case working
            /// A command waits for Allow once or Deny.
            case approval
            /// The agent asked a question.
            case question
            /// The reply is ready.
            case finished
            /// The turn stopped with an error.
            case failed
            /// The Gateway is out of reach; the state may be out of date.
            case offline
            /// Voice chat: the agent hears the microphone.
            case listening
            /// Voice chat: the agent is talking.
            case speaking
            /// Voice chat: the microphone is muted.
            case muted
        }

        /// Where the line sits in a plan or in the run's steps.
        enum StepMark: String, Codable, Hashable {
            case done
            case current
            case next
        }

        var phase: Phase
        /// The session's title, or the agent's name in voice chat.
        var caption: String
        /// The current step or status, for the island.
        var line: String?
        /// The same line without command or file names, for the Lock Screen. Nil reuses `line`.
        var lockLine: String?
        /// The step before the current one.
        var previousLine: String?
        var previousLockLine: String?
        /// The next plan step.
        var nextLine: String?
        /// The command behind an approval. The island shows it; the Lock Screen does not.
        var command: String?
        /// The approval to answer from the activity. Nil offers Review, which opens the app.
        var approvalID: String?
        /// The decisions the Gateway accepts for this approval (`allow-once`, `deny`).
        var allowedDecisions: [String]?
        /// The start of the agent's reply.
        var reply: String?
        /// When the app last heard from the Gateway about this turn.
        var updatedAt: Date
        /// Two letters or an emoji, used when there is no avatar image.
        var badge: String?
        /// File name of the agent's avatar in the shared app group container.
        var avatarFile: String?
        /// Voice chat is on. The activity shows Mute and End call.
        var inCall: Bool
        var isMicrophoneMuted: Bool
        var canStopWork: Bool
        /// The open question's card, so a choice can answer it.
        var questionID: String?
        /// The question's two choices. Empty offers Answer, which opens the session.
        var questionOptions: [String]?
        /// Recent audio levels, oldest first, quantized from 0...1.
        var voiceSamples: [UInt8]?
        /// Changes when the step changes, so the list moves up one line.
        var stepID: Int

        init(
            phase: Phase,
            caption: String,
            line: String? = nil,
            lockLine: String? = nil,
            previousLine: String? = nil,
            previousLockLine: String? = nil,
            nextLine: String? = nil,
            command: String? = nil,
            approvalID: String? = nil,
            allowedDecisions: [String]? = nil,
            reply: String? = nil,
            updatedAt: Date = .now,
            badge: String? = nil,
            avatarFile: String? = nil,
            inCall: Bool = false,
            isMicrophoneMuted: Bool = false,
            canStopWork: Bool = false,
            questionID: String? = nil,
            questionOptions: [String]? = nil,
            voiceSamples: [UInt8]? = nil,
            stepID: Int = 0)
        {
            self.phase = phase
            self.caption = caption
            self.line = line
            self.lockLine = lockLine
            self.previousLine = previousLine
            self.previousLockLine = previousLockLine
            self.nextLine = nextLine
            self.command = command
            self.approvalID = approvalID
            self.allowedDecisions = allowedDecisions
            self.reply = reply
            self.updatedAt = updatedAt
            self.badge = badge
            self.avatarFile = avatarFile
            self.inCall = inCall
            self.isMicrophoneMuted = isMicrophoneMuted
            self.canStopWork = canStopWork
            self.questionID = questionID
            self.questionOptions = questionOptions
            self.voiceSamples = voiceSamples
            self.stepID = stepID
        }

        private enum CodingKeys: String, CodingKey {
            case phase, caption, line, lockLine, previousLine, previousLockLine, nextLine, command
            case approvalID, allowedDecisions, reply, updatedAt, badge, avatarFile, inCall, canStopWork
            case questionID, questionOptions, isMicrophoneMuted
            case voiceSamples, stepID
        }

        private enum LegacyCodingKeys: String, CodingKey {
            case status
            case startedAt
            case agentBadge
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            guard let phase = try container.decodeIfPresent(Phase.self, forKey: .phase) else {
                // An activity can outlive an app update. The previous schema only reaches the widget
                // until the app ends that activity at launch, so it renders as out of date.
                let legacy = try decoder.container(keyedBy: LegacyCodingKeys.self)
                try self.init(
                    phase: Self.legacyPhase(legacy.decodeIfPresent(String.self, forKey: .status)),
                    caption: "",
                    updatedAt: legacy.decodeIfPresent(Date.self, forKey: .startedAt) ?? .now,
                    badge: legacy.decodeIfPresent(String.self, forKey: .agentBadge))
                return
            }
            try self.init(
                phase: phase,
                caption: container.decodeIfPresent(String.self, forKey: .caption) ?? "",
                line: container.decodeIfPresent(String.self, forKey: .line),
                lockLine: container.decodeIfPresent(String.self, forKey: .lockLine),
                previousLine: container.decodeIfPresent(String.self, forKey: .previousLine),
                previousLockLine: container.decodeIfPresent(String.self, forKey: .previousLockLine),
                nextLine: container.decodeIfPresent(String.self, forKey: .nextLine),
                command: container.decodeIfPresent(String.self, forKey: .command),
                approvalID: container.decodeIfPresent(String.self, forKey: .approvalID),
                allowedDecisions: container.decodeIfPresent([String].self, forKey: .allowedDecisions),
                reply: container.decodeIfPresent(String.self, forKey: .reply),
                updatedAt: container.decodeIfPresent(Date.self, forKey: .updatedAt) ?? .now,
                badge: container.decodeIfPresent(String.self, forKey: .badge),
                avatarFile: container.decodeIfPresent(String.self, forKey: .avatarFile),
                inCall: container.decodeIfPresent(Bool.self, forKey: .inCall) ?? false,
                isMicrophoneMuted: container
                    .decodeIfPresent(Bool.self, forKey: .isMicrophoneMuted) ?? (phase == .muted),
                canStopWork: container.decodeIfPresent(Bool.self, forKey: .canStopWork) ?? false,
                questionID: container.decodeIfPresent(String.self, forKey: .questionID),
                questionOptions: container.decodeIfPresent([String].self, forKey: .questionOptions),
                voiceSamples: container.decodeIfPresent([UInt8].self, forKey: .voiceSamples),
                stepID: container.decodeIfPresent(Int.self, forKey: .stepID) ?? 0)
        }

        static func legacyPhase(_ status: String?) -> Phase {
            switch status {
            case "voiceListening": .listening
            case "voiceSpeaking", "voiceActive": .speaking
            case "toolRunning": .working
            default: .offline
            }
        }
    }
}

extension OpenClawActivityAttributes.ContentState {
    /// Lock Screen and StandBy copy: never a command or a file name.
    var lockScreenLine: String? {
        self.lockLine ?? self.line
    }

    var lockScreenPreviousLine: String? {
        self.previousLockLine ?? self.previousLine
    }

    /// The approval can be answered from the activity: the Gateway accepts both direct answers.
    var offersDirectApproval: Bool {
        guard self.phase == .approval, self.approvalID != nil else { return false }
        let decisions = Set(self.allowedDecisions ?? [])
        return decisions.contains(OpenClawActivityDecision.allowOnce.rawValue) &&
            decisions.contains(OpenClawActivityDecision.deny.rawValue)
    }
}

/// The two answers an activity can give. "Always allow" stays in the app.
enum OpenClawActivityDecision: String, Codable, Hashable, CaseIterable {
    case allowOnce = "allow-once"
    case deny
}
