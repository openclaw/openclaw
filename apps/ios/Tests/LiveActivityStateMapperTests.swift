import Foundation
@testable import OpenClawChatUI
import Testing
@testable import OpenClaw

struct LiveActivityStateMapperTests {
    private static let identity = LiveActivityIdentity(agentName: "Molty", badge: "M", avatarFile: "main-1.png")
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)

    private static func turn(
        active: Bool = true,
        steps: [OpenClawChatLiveTurn.Step] = [],
        plan: [OpenClawChatLiveTurn.PlanStep] = [],
        question: String? = nil,
        subagents: Int = 0,
        error: String? = nil,
        reply: String? = nil,
        replyID: UUID? = nil) -> OpenClawChatLiveTurn
    {
        OpenClawChatLiveTurn(
            sessionKey: "agent:main:fix",
            sessionTitle: "Fix login redirect",
            isActive: active,
            steps: steps,
            plan: plan,
            question: question,
            workingSubagents: subagents,
            errorText: error,
            lastReply: reply,
            lastReplyID: replyID)
    }

    private static func state(
        _ turn: OpenClawChatLiveTurn,
        approval: LiveActivityApprovalInput? = nil,
        connected: Bool = true,
        voice: LiveActivityVoiceInput? = nil) -> OpenClawActivityAttributes.ContentState?
    {
        LiveActivityStateMapper.state(
            turn: LiveActivityTurnInput(turn: turn, approval: approval, isConnected: connected),
            terminal: nil,
            voice: voice,
            identity: self.identity,
            lastUpdate: self.now)
    }

    private static let tools: [OpenClawChatLiveTurn.Step] = [
        .init(title: "Searching the code", genericTitle: "Searching", isPending: false),
        .init(title: "Running pnpm test", genericTitle: "Running commands", isPending: true),
    ]

    private static func completedTracker() -> LiveActivityTurnTracker {
        var tracker = LiveActivityTurnTracker()
        for turn in [Self.turn(), Self.turn(active: false, reply: "Reply in A", replyID: UUID())] {
            tracker.observe(.init(turn: turn, approval: nil, isConnected: true), identity: Self.identity, now: Self.now)
        }
        return tracker
    }

    @Test func `completed turn does not follow another idle chat`() throws {
        var tracker = Self.completedTracker()
        let terminal = try #require(tracker.terminal)
        #expect(terminal.sessionKey == "agent:main:fix")
        var next = Self.turn(active: false)
        next.sessionKey = "agent:other:idle"
        let input = LiveActivityTurnInput(turn: next, approval: nil, isConnected: true)
        tracker.observe(input, identity: Self.identity, now: Self.now.addingTimeInterval(1))
        #expect(tracker.terminal == nil)
        #expect(LiveActivityStateMapper.state(
            turn: input,
            terminal: tracker.terminal,
            voice: nil,
            identity: Self.identity,
            lastUpdate: Self.now) == nil)
    }

    @Test func `reenable restores only remaining terminal lifetime`() {
        var tracker = Self.completedTracker()
        let deadline = Self.now.addingTimeInterval(120)
        let remaining = tracker.pendingTerminalDeadline(now: Self.now.addingTimeInterval(90))
        #expect(remaining == deadline)
        let expired = tracker.pendingTerminalDeadline(now: deadline)
        #expect(expired == nil)
        #expect(tracker.terminal == nil)
    }

    @Test func `oversized requests keep exact routing and fall back to the app`() throws {
        let long = String(repeating: "🐙\n\"", count: 2048)
        let attributes = LiveActivityPayload.attributes(agentName: long, sessionKey: "agent:main:fix")
        let approval = LiveActivityApprovalInput(
            id: "exact-approval",
            command: long,
            summary: "Inspect output",
            allowedDecisions: ["allow-once", "deny"])
        var question = Self.turn(question: long)
        question.questionID = "exact-question"
        question.questionOptions = ["Yes", long]
        let states = try [
            #require(Self.state(Self.turn(), approval: approval)),
            #require(Self.state(question)),
            #require(Self.state(Self.turn(plan: [.init(text: long, status: .inProgress)]))),
        ]
        for state in states {
            let fitted = try #require(LiveActivityPayload.fit(state, attributes: attributes))
            let size = try JSONEncoder().encode(fitted).count + JSONEncoder().encode(attributes).count
            #expect(size <= LiveActivityPayload.byteBudget)
            #expect(fitted.approvalID == state.approvalID)
            #expect(fitted.questionID == state.questionID)
            let view = OpenClawActivityPresentation(state: fitted)
            if state.phase == .approval {
                #expect(view.actions == [.review])
                #expect(view.lockLines.first?.text == "Inspect output")
                #expect(fitted.command == nil)
            } else if state.phase == .question {
                #expect(view.actions == [.answer])
            } else {
                #expect(fitted.line?.hasSuffix("…") == true)
            }
        }
        let small = try #require(Self.state(Self.turn()))
        #expect(LiveActivityPayload.fit(small, attributes: attributes) == small)
        #expect(LiveActivityPayload.fit(small, attributes: .init(agentName: "A", sessionKey: long)) == nil)
    }

    @Test func `muted work preserves microphone through widget decoding`() throws {
        let voice = LiveActivityVoiceInput(isListening: false, isSpeaking: false, isMuted: true, samples: nil)
        let working = try #require(Self.state(Self.turn(steps: Self.tools), voice: voice))
        let decoded = try JSONDecoder().decode(
            OpenClawActivityAttributes.ContentState.self,
            from: JSONEncoder().encode(working))
        #expect(decoded.phase == .working)
        #expect(OpenClawActivityPresentation(state: decoded).call == .init(isMuted: true, showsStop: true))
    }

    @MainActor @Test func `quiet call renews before staleness without audio`() throws {
        let voice = LiveActivityVoiceInput(isListening: false, isSpeaking: false, isMuted: true, samples: nil)
        let state = try #require(Self.state(Self.turn(active: false), voice: voice))
        let tick = Self.now.addingTimeInterval(LiveActivityManager.renewalInterval)
        #expect(tick < Self.now.addingTimeInterval(LiveActivityManager.staleAfter))
        let renewed = try #require(LiveActivityManager.renewedState(state, now: tick))
        #expect(renewed.updatedAt == tick)
        #expect(tick.addingTimeInterval(LiveActivityManager.staleAfter) > Self.now.addingTimeInterval(301))
        #expect(OpenClawActivityPresentation(state: renewed).call == .init(isMuted: true, showsStop: false))
        for phase in [OpenClawActivityAttributes.ContentState.Phase.offline, .finished, .failed, .approval, .question] {
            var ineligible = state
            ineligible.phase = phase
            #expect(LiveActivityManager.renewedState(ineligible, now: tick) == nil)
        }
    }

    @Test func `previous widget payloads load without microphone field`() throws {
        typealias State = OpenClawActivityAttributes.ContentState
        let decoder = JSONDecoder()
        let previous = try decoder.decode(
            State.self,
            from: Data(#"{"phase":"muted","caption":"Agent","inCall":true}"#.utf8))
        #expect(previous.isMicrophoneMuted)
        #expect(OpenClawActivityPresentation(state: previous).call?.isMuted == true)
        let legacy = try decoder.decode(
            State.self,
            from: Data(#"{"status":"toolRunning","startedAt":123,"agentBadge":"A","toolName":"read"}"#.utf8))
        #expect(legacy.phase == .working)
        #expect(legacy.badge == "A")
        #expect(legacy.updatedAt == Date(timeIntervalSinceReferenceDate: 123))
        #expect(OpenClawActivityPresentation(state: legacy, isStale: true).compactMark == .offline)
    }

    @MainActor
    @Test func `the caption is the chat's given name and otherwise the agent`() async throws {
        let app = NodeAppModel()
        defer { app.voiceWake.stop() }
        app.enterScreenshotFixtureMode()
        app.chatPresentation.sync(appModel: app)
        let model = try #require(app.chatPresentation.viewModel)
        defer { model.detachTransport() }
        let key = "agent:main:ios-00000000-0000-4000-8000-000000000001"
        model.switchSession(to: key)
        await model.bootstrapTask?.value
        model.sessions = [OpenClawChatSessionEntry(key: key, sessionId: "session")]

        func caption() throws -> String {
            let input = try #require(LiveActivityCoordinator.turnInput(appModel: app))
            return LiveActivityStateMapper.caption(turn: input.turn, identity: Self.identity)
        }
        let untitled = try caption()
        #expect(untitled == "Molty")
        model.sessions[0].autoLabel = "Fix login redirect"
        let titled = try caption()
        #expect(titled == "Fix login redirect")
        model.sessions[0].autoLabel = nil
        model.sessions[0].derivedTitle = "Plan a picnic for Saturday"
        let transcriptTitled = try caption()
        #expect(transcriptTitled == "Molty")
        model.sessions[0].derivedTitle = nil
        model.sessions[0].subject = "Weekend hikers"
        let subjectTitled = try caption()
        #expect(subjectTitled == "Molty")
    }

    @Test func `a turn without a step yet is thinking`() throws {
        let state = try #require(Self.state(Self.turn()))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.phase == .thinking)
        #expect(state.caption == "Fix login redirect")
        #expect(state.avatarFile == "main-1.png")
        #expect(presentation.compactMark == .dots)
        #expect(presentation.islandLines.map(\.text) == ["Thinking"])
        #expect(presentation.islandLines.map(\.indicator) == [.arc])
    }

    @Test func `with a plan the line is the plan step between the previous and the next`() throws {
        let plan: [OpenClawChatLiveTurn.PlanStep] = [
            .init(text: "Read the router code", status: .completed),
            .init(text: "Fix the redirect", status: .inProgress),
            .init(text: "Update the login tests", status: .pending),
        ]
        let state = try #require(Self.state(Self.turn(steps: Self.tools, plan: plan)))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.phase == .working)
        #expect(presentation.islandLines.map(\.text) == [
            "Read the router code",
            "Fix the redirect",
            "Update the login tests",
        ])
        #expect(presentation.islandLines.map(\.indicator) == [.done, .arc, .upcoming])
        #expect(presentation.islandLines.map(\.style) == [.context, .current, .context])
        // Plan steps are the agent's words, so the Lock Screen keeps them.
        #expect(presentation.lockLines == presentation.islandLines)
    }

    @Test func `a finished plan falls back to the current action`() throws {
        let plan = [OpenClawChatLiveTurn.PlanStep(text: "Read the router code", status: .completed)]
        let state = try #require(Self.state(Self.turn(steps: Self.tools, plan: plan)))

        #expect(state.line == "Running pnpm test")
    }

    @Test func `without a plan the Lock Screen names the kind of action instead of the command`() throws {
        let state = try #require(Self.state(Self.turn(steps: Self.tools)))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(presentation.islandLines.map(\.text) == ["Searching the code", "Running pnpm test"])
        #expect(presentation.lockLines.map(\.text) == ["Searching", "Running commands"])
    }

    @Test func `running subagents keep the activity working after the tools settle`() throws {
        let settled = Self.tools.map { step in
            var step = step
            step.isPending = false
            return step
        }
        let state = try #require(Self.state(Self.turn(active: false, steps: settled, subagents: 3)))

        #expect(state.phase == .working)
        #expect(state.line == "Waiting for 3 subagents")
        #expect(state.previousLine == "Running pnpm test")
        #expect(LiveActivityStateMapper.subagentsLine(1) == "Waiting for 1 subagent")
    }

    @Test func `a command approval offers Deny then Allow once and keeps the command off the Lock Screen`() throws {
        let approval = LiveActivityApprovalInput(
            id: "approval-1",
            command: "rm -rf dist && pnpm build",
            summary: "Clean and rebuild",
            allowedDecisions: ["allow-once", "allow-always", "deny"])
        let state = try #require(Self.state(Self.turn(steps: Self.tools), approval: approval))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.phase == .approval)
        #expect(presentation.compactMark == .need)
        #expect(presentation.minimalTone == .amber)
        #expect(presentation.actions == [.deny, .allowOnce])
        #expect(presentation.islandLines.map(\.text) == ["rm -rf dist && pnpm build"])
        #expect(presentation.islandLines.map(\.style) == [.command])
        #expect(presentation.lockLines.map(\.text) == ["Clean and rebuild"])
    }

    @Test func `an approval without both direct answers opens the app instead`() throws {
        let approval = LiveActivityApprovalInput(id: "a", command: nil, summary: nil, allowedDecisions: ["deny"])
        let state = try #require(Self.state(Self.turn(), approval: approval))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(presentation.actions == [.review])
        #expect(presentation.islandLines.map(\.text) == ["Command needs approval"])
    }

    @Test func `removing a standalone question ends the activity without announcing a reply`() throws {
        let question = LiveActivityTurnInput(
            turn: Self.turn(active: false, question: "Which day?"),
            approval: nil,
            isConnected: true)
        let idle = LiveActivityTurnInput(turn: Self.turn(active: false), approval: nil, isConnected: true)
        var tracker = LiveActivityTurnTracker()
        tracker.observe(question, identity: Self.identity, now: Self.now)
        let state = try #require(Self.state(question.turn))
        #expect(OpenClawActivityPresentation(state: state).actions == [.answer])
        tracker.observe(idle, identity: Self.identity, now: Self.now)
        #expect(LiveActivityStateMapper.state(
            turn: idle,
            terminal: tracker.terminal,
            voice: nil,
            identity: Self.identity,
            lastUpdate: tracker.lastUpdate) == nil)

        let working = LiveActivityTurnInput(turn: Self.turn(), approval: nil, isConnected: true)
        tracker.observe(working, identity: Self.identity, now: Self.now)
        tracker.observe(question, identity: Self.identity, now: Self.now)
        tracker.observe(idle, identity: Self.identity, now: Self.now)
        #expect(tracker.terminal?.outcome == .finished(reply: nil))
    }

    @Test func `an open question asks for an answer in the session`() throws {
        let state = try #require(Self.state(Self.turn(active: false, question: "Which of the 4 failing tests matter?")))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.phase == .question)
        #expect(presentation.actions == [.answer])
        #expect(presentation.lockLines.map(\.text) == ["Which of the 4 failing tests matter?"])
    }

    @Test func `a question with two choices offers them as buttons`() throws {
        var turn = Self.turn(active: false, question: "Which branch should I start from?")
        turn.questionID = "q-1"
        turn.questionOptions = ["release/2.4", "main"]
        let state = try #require(Self.state(turn))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.questionID == "q-1")
        #expect(presentation.actions == [
            .option(number: 1, label: "release/2.4"),
            .option(number: 2, label: "main"),
        ])
        #expect(presentation.actions.allSatisfy { !$0.isPrimary })

        // Without the card to answer, the choices cannot be sent: Answer opens the session.
        var orphan = state
        orphan.questionID = nil
        #expect(OpenClawActivityPresentation(state: orphan).actions == [.answer])
    }

    @Test func `offline work does not look active`() throws {
        let state = try #require(Self.state(Self.turn(steps: Self.tools), connected: false))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.phase == .offline)
        #expect(state.updatedAt == Self.now)
        #expect(presentation.compactMark == .offline)
        #expect(presentation.dimsAvatar)
        #expect(presentation.islandLines.first?.style == .secondary)
    }

    @Test func `a stale working state renders as out of date`() throws {
        let state = try #require(Self.state(Self.turn(steps: Self.tools)))
        let presentation = OpenClawActivityPresentation(state: state, isStale: true)

        #expect(presentation.compactMark == .offline)
        #expect(presentation.call == nil)
    }

    @Test func `voice chat shows the agent and the call buttons`() throws {
        let voice = LiveActivityVoiceInput(isListening: true, isSpeaking: false, isMuted: false, samples: [10, 200])
        let idle = Self.turn(active: false)
        let listening = try #require(Self.state(idle, voice: voice))
        let presentation = OpenClawActivityPresentation(state: listening)

        #expect(listening.phase == .listening)
        #expect(listening.caption == "Molty")
        #expect(presentation.compactMark == .wave)
        #expect(presentation.call == .init(isMuted: false, showsStop: false))

        var muted = voice
        muted.isMuted = true
        let mutedState = try #require(Self.state(idle, voice: muted))
        #expect(mutedState.phase == .muted)
        #expect(OpenClawActivityPresentation(state: mutedState).call?.isMuted == true)

        var speaking = voice
        speaking.isSpeaking = true
        #expect(Self.state(idle, voice: speaking)?.phase == .speaking)
    }

    @Test func `work during a call keeps the call buttons beside the action`() throws {
        let voice = LiveActivityVoiceInput(isListening: true, isSpeaking: false, isMuted: false, samples: nil)
        let state = try #require(Self.state(Self.turn(steps: Self.tools), voice: voice))
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.phase == .working)
        #expect(state.caption == "Molty")
        #expect(presentation.call == .init(isMuted: false, showsStop: true))
        #expect(presentation.actions.isEmpty)
        #expect(presentation.islandLines.map(\.text) == ["Running pnpm test"])
        #expect(presentation.lockLines.map(\.text) == ["Running commands"])
    }

    @MainActor
    @Test func `voice meter drops samples during busy turns`() async throws {
        let defaults = UserDefaults.standard
        let previous = defaults.object(forKey: LiveActivityPreference.key)
        defaults.set(true, forKey: LiveActivityPreference.key)
        defer { defaults.set(previous, forKey: LiveActivityPreference.key) }

        let manager = LiveActivityManager(restoreExistingActivity: false)
        defer { manager.endActivity(reason: "test") }
        let voice = LiveActivityVoiceInput(isListening: true, isSpeaking: false, isMuted: false, samples: nil)
        let idle = LiveActivityTurnInput(turn: Self.turn(active: false), approval: nil, isConnected: true)
        let busy = [
            LiveActivityTurnInput(turn: Self.turn(), approval: nil, isConnected: true),
            LiveActivityTurnInput(turn: Self.turn(active: false, subagents: 1), approval: nil, isConnected: true),
            LiveActivityTurnInput(
                turn: Self.turn(active: false, question: "Continue?"),
                approval: nil,
                isConnected: true),
            LiveActivityTurnInput(
                turn: Self.turn(active: false),
                approval: .init(id: "approval", command: nil, summary: "Continue?", allowedDecisions: []),
                isConnected: true),
        ]
        manager.updateVoice(voice)
        for turn in busy {
            manager.updateTurn(idle)
            manager.updateVoiceLevel(0.25)
            #expect(manager.voiceSampleBuffer.payload == [64])
            let previousBatch = try #require(manager.voiceSampleTask)

            manager.updateTurn(turn)
            let cleared = manager.voiceSampleBuffer.payload
            for _ in 0..<6 {
                manager.updateVoiceLevel(0.5)
            }
            let hidden = manager.voiceSampleBuffer.payload
            let pendingWhileBusy = manager.voiceSampleTask != nil
            print(
                "voice meter: retained=\(cleared?.count ?? 0) buffered=\(hidden?.count ?? 0)" +
                    " pending=\(pendingWhileBusy) after 6 busy levels")
            #expect(cleared == nil)
            #expect(hidden == nil)
            #expect(!pendingWhileBusy)
            #expect(previousBatch.isCancelled)

            manager.updateTurn(idle)
            #expect(manager.voiceSampleBuffer.payload == nil)
            manager.updateVoiceLevel(0.75)
            #expect(manager.voiceSampleBuffer.payload == [191])
            let resumedBatch = try #require(manager.voiceSampleTask)
            previousBatch.cancel()
            await previousBatch.value
            #expect(manager.voiceSampleTask != nil)
            resumedBatch.cancel()
            await resumedBatch.value
            manager.updateTurn(turn)
            manager.updateVoice(nil)
            manager.updateVoice(voice)
        }
    }

    @Test func `the tracker records a new reply when the work stops`() {
        let oldReply = UUID()
        let newReply = UUID()
        var tracker = LiveActivityTurnTracker()
        let busy = LiveActivityTurnInput(
            turn: Self.turn(steps: Self.tools, reply: "Old", replyID: oldReply),
            approval: nil,
            isConnected: true)
        tracker.observe(busy, identity: Self.identity, now: Self.now)
        #expect(tracker.terminal == nil)

        let stopped = LiveActivityTurnInput(
            turn: Self.turn(active: false, reply: "Old", replyID: oldReply),
            approval: nil,
            isConnected: true)
        tracker.observe(stopped, identity: Self.identity, now: Self.now)
        #expect(tracker.terminal?.outcome == .finished(reply: nil))

        // The final reply lands after the run stops.
        let replied = LiveActivityTurnInput(
            turn: Self.turn(active: false, reply: "Fixed. All 42 tests pass.", replyID: newReply),
            approval: nil,
            isConnected: true)
        tracker.observe(replied, identity: Self.identity, now: Self.now)
        #expect(tracker.terminal?.outcome == .finished(reply: "Fixed. All 42 tests pass."))

        let state = LiveActivityStateMapper.state(
            turn: replied,
            terminal: tracker.terminal,
            voice: nil,
            identity: Self.identity,
            lastUpdate: Self.now)
        #expect(state?.phase == .finished)
        #expect(state.map { OpenClawActivityPresentation(state: $0).reply } == "Fixed. All 42 tests pass.")
        #expect(state.map { OpenClawActivityPresentation(state: $0).minimalTone } == .green)

        let expiredEarly = tracker.expireTerminal(now: Self.now.addingTimeInterval(60))
        #expect(!expiredEarly)
        let expired = tracker.expireTerminal(
            now: Self.now.addingTimeInterval(LiveActivityTurnTracker.terminalIslandSeconds))
        #expect(expired)
        #expect(tracker.terminal == nil)
    }

    @Test func `the tracker records a failure in one sentence`() throws {
        var tracker = LiveActivityTurnTracker()
        tracker.observe(
            LiveActivityTurnInput(turn: Self.turn(), approval: nil, isConnected: true),
            identity: Self.identity,
            now: Self.now)
        tracker.observe(
            LiveActivityTurnInput(
                turn: Self.turn(active: false, error: "The model stopped responding. Try again later."),
                approval: nil,
                isConnected: true),
            identity: Self.identity,
            now: Self.now)
        let terminal = try #require(tracker.terminal)
        let state = LiveActivityStateMapper.terminalState(terminal)
        let presentation = OpenClawActivityPresentation(state: state)

        #expect(state.phase == .failed)
        #expect(presentation.islandLines.map(\.text) == ["The model stopped responding"])
        #expect(presentation.compactMark == .failed)
        #expect(presentation.minimalTone == .red)
    }

    @Test func `moving to another chat is not the end of the work`() {
        var tracker = LiveActivityTurnTracker()
        tracker.observe(
            LiveActivityTurnInput(turn: Self.turn(), approval: nil, isConnected: true),
            identity: Self.identity,
            now: Self.now)
        var other = Self.turn(active: false)
        other.sessionKey = "agent:main:other"
        tracker.observe(
            LiveActivityTurnInput(turn: other, approval: nil, isConnected: true),
            identity: Self.identity,
            now: Self.now)

        #expect(tracker.terminal == nil)
    }

    @Test func `nothing to show ends the activity`() {
        let state = LiveActivityStateMapper.state(
            turn: LiveActivityTurnInput(turn: Self.turn(active: false), approval: nil, isConnected: true),
            terminal: nil,
            voice: nil,
            identity: Self.identity,
            lastUpdate: Self.now)

        #expect(state == nil)
    }

    @Test func `the island opens for requests and endings only`() {
        #expect(LiveActivityManager.shouldAlert(from: .working, to: .approval))
        #expect(LiveActivityManager.shouldAlert(from: .working, to: .question))
        #expect(LiveActivityManager.shouldAlert(from: .working, to: .finished))
        #expect(LiveActivityManager.shouldAlert(from: .working, to: .failed))
        #expect(!LiveActivityManager.shouldAlert(from: .approval, to: .approval))
        #expect(!LiveActivityManager.shouldAlert(from: .thinking, to: .working))
        #expect(!LiveActivityManager.shouldAlert(from: .working, to: .offline))
    }

    @MainActor
    @Test func `a reply alerts only when iOS notification sounds are enabled`() throws {
        let terminal = try #require(Self.completedTracker().terminal)
        let state = LiveActivityStateMapper.terminalState(terminal)
        #expect(LiveActivityManager.alert(for: state, soundSetting: .disabled) == nil)
        #expect(LiveActivityManager.alert(for: state, soundSetting: .enabled)?.sound == .default)
    }

    @Test func `voice sample buffer quantizes clamps and stays bounded`() {
        var buffer = LiveActivityVoiceSampleBuffer()
        for sample in UInt8(0)..<20 {
            buffer.append(sample)
        }
        #expect(buffer.payload == Array(UInt8(8)..<20))
        #expect(LiveActivityVoiceSampleBuffer.quantize(2) == 255)
        #expect(LiveActivityVoiceSampleBuffer.quantize(-1) == 0)
        #expect(LiveActivityVoiceSampleBuffer.quantize(.infinity) == nil)
        buffer.reset()
        #expect(buffer.payload == nil)
    }
}
