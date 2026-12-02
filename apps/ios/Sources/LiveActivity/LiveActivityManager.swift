@preconcurrency import ActivityKit
import Foundation
import OpenClawKit
import os
import UIKit

/// The person's choice in Settings. Live Activities are off until they turn them on.
enum LiveActivityPreference {
    static let key = "liveActivities.enabled"

    static var isEnabled: Bool {
        UserDefaults.standard.bool(forKey: self.key)
    }
}

/// Owns the single ActivityKit activity for the whole app. Producers publish the open session,
/// voice chat and the agent's identity; the mapper decides what the activity says.
@MainActor
final class LiveActivityManager {
    static let shared = LiveActivityManager()

    private let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "LiveActivity")
    /// An ending stays on the Lock Screen this long after it leaves the island.
    private let lockScreenLinger: TimeInterval = 15 * 60
    private let voiceSamplePublishDelay = Duration.milliseconds(500)
    /// Without an update for this long, the widget treats the state as out of date.
    private let staleAfter: TimeInterval = 300

    private var turn: LiveActivityTurnInput?
    private var voice: LiveActivityVoiceInput?
    private var identity = LiveActivityIdentity(agentName: "OpenClaw", badge: "OC", avatarFile: nil)
    private var avatarSource: ObjectIdentifier?
    /// The agent's avatar as the activity shows it; the Settings preview reuses it.
    private(set) var avatar: UIImage?
    private var tracker = LiveActivityTurnTracker()
    private var hasReceivedInput = false

    private var currentActivity: Activity<OpenClawActivityAttributes>?
    private var currentState: OpenClawActivityAttributes.ContentState?
    private var currentSessionKey: String?
    private var pendingUpdate: (content: ActivityContent<OpenClawActivityAttributes.ContentState>, alert: Bool)?
    private var updateTask: Task<Void, Never>?
    private var terminalTask: Task<Void, Never>?
    private var voiceSampleBuffer = LiveActivityVoiceSampleBuffer()
    private var voiceSampleTask: Task<Void, Never>?

    private init() {
        self.hydrateCurrentAndPruneDuplicates()
    }

    var isEnabled: Bool {
        LiveActivityPreference.isEnabled
    }

    /// Settings turned the feature on or off. Off ends every activity right away.
    func preferenceChanged() {
        if self.isEnabled {
            self.reconcile(reason: "enabled")
        } else {
            self.endAll(reason: "disabled")
        }
    }

    func updateTurn(_ input: LiveActivityTurnInput?) {
        guard input != self.turn || !self.hasReceivedInput else { return }
        self.turn = input
        self.hasReceivedInput = true
        self.tracker.observe(input, identity: self.identity, now: .now)
        self.scheduleTerminalExpiry()
        self.reconcile(reason: "turn")
    }

    func updateVoice(_ input: LiveActivityVoiceInput?) {
        guard input != self.voice else { return }
        if input == nil { self.voiceSampleBuffer.reset() }
        var input = input
        input?.samples = self.voiceSampleBuffer.payload
        self.voice = input
        self.hasReceivedInput = true
        self.reconcile(reason: "voice")
    }

    /// Coalesces the audio meter to two updates a second. The bars follow the real level.
    func updateVoiceLevel(_ level: Double?) {
        guard self.voice != nil, self.voice?.isMuted == false,
              let sample = LiveActivityVoiceSampleBuffer.quantize(level)
        else { return }
        self.voiceSampleBuffer.append(sample)
        guard self.voiceSampleTask == nil else { return }
        self.voiceSampleTask = Task {
            try? await Task.sleep(for: self.voiceSamplePublishDelay)
            self.voiceSampleTask = nil
            guard !Task.isCancelled, var voice = self.voice else { return }
            voice.samples = self.voiceSampleBuffer.payload
            self.voice = voice
            self.reconcile(reason: "voice_level")
        }
    }

    func updateIdentity(agentName: String, badge: String, avatar: UIImage?, agentID: String) {
        var identity = LiveActivityIdentity(agentName: agentName, badge: badge, avatarFile: self.identity.avatarFile)
        let source = avatar.map { ObjectIdentifier($0) }
        if source != self.avatarSource {
            self.avatarSource = source
            self.avatar = avatar
            identity.avatarFile = avatar.flatMap { OpenClawActivityAvatarStore.store($0, key: agentID) }
        }
        guard identity != self.identity else { return }
        self.identity = identity
        self.reconcile(reason: "identity")
    }

    /// Stopped by you: the activity ends right away instead of showing how the turn ended.
    func workStoppedByUser() {
        self.tracker.dismissTerminal()
        self.reconcile(reason: "stopped")
    }

    /// The app is going away from the Gateway (background, disconnect, another Gateway). An ending
    /// stays on the Lock Screen; unfinished work says when the last update arrived.
    func endActivity(reason: String) {
        self.turn = nil
        self.voice = nil
        self.voiceSampleBuffer.reset()
        let lastState = self.currentState
        let lastUpdate = self.tracker.lastUpdate ?? .now
        self.tracker = LiveActivityTurnTracker()
        self.terminalTask?.cancel()
        self.terminalTask = nil
        guard let lastState else {
            self.endCurrentActivity(reason: reason, final: nil, dismissal: .immediate)
            return
        }
        switch lastState.phase {
        case .finished, .failed:
            self.endCurrentActivity(
                reason: reason,
                final: lastState,
                dismissal: .after(.now.addingTimeInterval(self.lockScreenLinger)))
        case .thinking, .working, .approval, .question, .offline:
            guard reason == "background_idle" else {
                self.endCurrentActivity(reason: reason, final: nil, dismissal: .immediate)
                return
            }
            var offline = lastState
            offline.phase = .offline
            offline.inCall = false
            offline.updatedAt = lastUpdate
            self.endCurrentActivity(
                reason: reason,
                final: offline,
                dismissal: .after(.now.addingTimeInterval(self.lockScreenLinger)))
        case .listening, .speaking, .muted:
            self.endCurrentActivity(reason: reason, final: nil, dismissal: .immediate)
        }
    }

    // MARK: - Reconcile

    private func reconcile(reason: String) {
        guard self.isEnabled else {
            if self.currentActivity != nil { self.endAll(reason: "disabled") }
            return
        }
        guard self.hasReceivedInput else { return }
        let next = LiveActivityStateMapper.state(
            turn: self.turn,
            terminal: self.tracker.terminal,
            voice: self.voice,
            identity: self.identity,
            lastUpdate: self.tracker.lastUpdate)
        guard var next else {
            self.endWithoutState(reason: reason)
            return
        }
        let sessionKey = self.turn?.turn.sessionKey ?? self.tracker.terminal?.sessionKey ?? self.currentSessionKey ?? ""
        if let current = self.currentState {
            next.stepID = current.line == next.line ? current.stepID : current.stepID &+ 1
        }
        if let activity = self.currentActivity, activity.activityState == .active,
           activity.attributes.agentName == self.identity.agentName,
           activity.attributes.sessionKey == sessionKey
        {
            self.enqueueUpdate(activity: activity, state: next)
            return
        }
        if self.currentActivity != nil {
            self.endCurrentActivity(reason: "context_changed", final: nil, dismissal: .immediate)
        }
        self.startActivity(state: next, sessionKey: sessionKey)
    }

    /// Nothing to show. A turn that just ended keeps its ending on the Lock Screen.
    private func endWithoutState(reason: String) {
        guard let state = self.currentState else {
            self.endCurrentActivity(reason: reason, final: nil, dismissal: .immediate)
            return
        }
        if state.phase == .finished || state.phase == .failed {
            self.endCurrentActivity(
                reason: reason,
                final: state,
                dismissal: .after(.now.addingTimeInterval(self.lockScreenLinger)))
        } else {
            self.endCurrentActivity(reason: reason, final: nil, dismissal: .immediate)
        }
    }

    private func scheduleTerminalExpiry() {
        self.terminalTask?.cancel()
        self.terminalTask = nil
        guard let terminal = self.tracker.terminal else { return }
        let deadline = terminal.endedAt.addingTimeInterval(LiveActivityTurnTracker.terminalIslandSeconds)
        self.terminalTask = Task {
            try? await Task.sleep(for: .seconds(max(0, deadline.timeIntervalSinceNow)))
            guard !Task.isCancelled else { return }
            self.terminalTask = nil
            if self.tracker.expireTerminal(now: .now) {
                self.reconcile(reason: "terminal_expired")
            }
        }
    }

    // MARK: - ActivityKit

    private func startActivity(state: OpenClawActivityAttributes.ContentState, sessionKey: String) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            self.logger.info("Live Activities disabled in iOS settings; skipping start")
            return
        }
        do {
            let activity = try Activity.request(
                attributes: OpenClawActivityAttributes(agentName: self.identity.agentName, sessionKey: sessionKey),
                content: ActivityContent(state: state, staleDate: self.staleDate(for: state)),
                pushType: nil)
            self.currentActivity = activity
            self.currentState = state
            self.currentSessionKey = sessionKey
            self.logger.info("started live activity id=\(activity.id, privacy: .public)")
            // An ending left on the Lock Screen gives way to the new work, so cards never stack.
            for other in Activity<OpenClawActivityAttributes>.activities where other.id != activity.id {
                Task { await other.end(nil, dismissalPolicy: .immediate) }
            }
        } catch {
            self.logger.error("failed to start live activity: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// One update in flight and one replaceable next value, so a throttled ActivityKit never builds
    /// a queue of obsolete states.
    private func enqueueUpdate(
        activity: Activity<OpenClawActivityAttributes>,
        state: OpenClawActivityAttributes.ContentState)
    {
        guard state != self.currentState else { return }
        let alert = Self.shouldAlert(from: self.currentState?.phase, to: state.phase)
        self.currentState = state
        let content = ActivityContent(state: state, staleDate: self.staleDate(for: state))
        self.pendingUpdate = (content, alert || self.pendingUpdate?.alert == true)
        guard self.updateTask == nil else { return }
        self.updateTask = Task {
            while !Task.isCancelled, let pending = self.pendingUpdate {
                self.pendingUpdate = nil
                if pending.alert {
                    await activity.update(pending.content, alertConfiguration: Self.alert(for: pending.content.state))
                } else {
                    await activity.update(pending.content)
                }
            }
            self.updateTask = nil
        }
    }

    private func staleDate(for state: OpenClawActivityAttributes.ContentState) -> Date? {
        switch state.phase {
        case .finished, .failed, .offline: nil
        default: Date().addingTimeInterval(self.staleAfter)
        }
    }

    /// The island opens on its own when the agent needs you, and when the turn ends.
    nonisolated static func shouldAlert(
        from previous: OpenClawActivityAttributes.ContentState.Phase?,
        to next: OpenClawActivityAttributes.ContentState.Phase) -> Bool
    {
        guard previous != next else { return false }
        switch next {
        case .approval, .question, .finished, .failed: return true
        default: return false
        }
    }

    private static func alert(for state: OpenClawActivityAttributes.ContentState) -> AlertConfiguration {
        let body: String = switch state.phase {
        case .approval: state.lockScreenLine ?? String(localized: "Command needs approval")
        case .question: state.line ?? String(localized: "Question for you")
        case .finished: state.reply ?? String(localized: "Reply ready")
        default: state.line ?? String(localized: "Stopped with an error")
        }
        return AlertConfiguration(
            title: LocalizedStringResource(stringLiteral: state.caption),
            body: LocalizedStringResource(stringLiteral: body),
            sound: .default)
    }

    private func endCurrentActivity(
        reason: String,
        final: OpenClawActivityAttributes.ContentState?,
        dismissal: ActivityUIDismissalPolicy)
    {
        guard let activity = self.currentActivity else { return }
        self.updateTask?.cancel()
        self.updateTask = nil
        self.pendingUpdate = nil
        self.currentActivity = nil
        self.currentState = nil
        self.currentSessionKey = nil
        self.logger.info("ending live activity reason=\(reason, privacy: .public)")
        let content = final.map { ActivityContent(state: $0, staleDate: nil) }
        Task { await activity.end(content, dismissalPolicy: dismissal) }
    }

    /// Ends every activity this app owns, including ones an earlier launch left behind.
    private func endAll(reason: String) {
        self.endCurrentActivity(reason: reason, final: nil, dismissal: .immediate)
        for activity in Activity<OpenClawActivityAttributes>.activities {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
        self.terminalTask?.cancel()
        self.terminalTask = nil
    }

    /// An activity from an earlier launch is kept until this launch publishes its first state, so
    /// a button tap that wakes the app does not make the activity blink. Duplicates end.
    private func hydrateCurrentAndPruneDuplicates() {
        let active = Activity<OpenClawActivityAttributes>.activities.filter { $0.activityState == .active }
        guard self.isEnabled else {
            for activity in Activity<OpenClawActivityAttributes>.activities {
                Task { await activity.end(nil, dismissalPolicy: .immediate) }
            }
            return
        }
        guard let keeper = active.max(by: { $0.content.state.updatedAt < $1.content.state.updatedAt }) else { return }
        self.currentActivity = keeper
        self.currentState = keeper.content.state
        self.currentSessionKey = keeper.attributes.sessionKey
        for activity in Activity<OpenClawActivityAttributes>.activities where activity.id != keeper.id {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }
}

/// Recent audio levels for the activity's bars.
struct LiveActivityVoiceSampleBuffer {
    private static let capacity = 12
    private(set) var values: [UInt8] = []

    var payload: [UInt8]? {
        self.values.isEmpty ? nil : self.values
    }

    static func quantize(_ level: Double?) -> UInt8? {
        guard let level, level.isFinite else { return nil }
        let clamped = min(max(level, 0), 1)
        return UInt8((clamped * 255).rounded())
    }

    mutating func append(_ sample: UInt8) {
        self.values.append(sample)
        if self.values.count > Self.capacity {
            self.values.removeFirst(self.values.count - Self.capacity)
        }
    }

    mutating func reset() {
        self.values.removeAll(keepingCapacity: true)
    }
}
