import SwiftUI
import Testing
@testable import OpenClaw

struct ChatEndPullShortcutTests {
    @Test func `Settings offers Sessions, New chat, Main chat and Chat info, in that order`() {
        #expect(ChatEndPullShortcut.allCases == [.sessions, .newChat, .mainChat, .chatInfo])
    }

    @Test func `with nothing chosen the swipe opens Sessions, and an explicit choice is kept`() throws {
        let defaults = try #require(UserDefaults(suiteName: "ChatEndPullShortcutTests.default"))
        defaults.removePersistentDomain(forName: "ChatEndPullShortcutTests.default")
        let stored = defaults.string(forKey: ChatEndPullShortcut.storageKey) ?? ""
        #expect(ChatEndPullShortcut.destination(
            stored: stored, isMainChat: true, hasInfoPage: true, canStartNewChat: true) == .sessions)
        #expect(ChatEndPullShortcut.destination(
            stored: stored, isMainChat: false, hasInfoPage: true, canStartNewChat: true) == .sessions)
        for choice in ChatEndPullShortcut.allCases {
            defaults.set(choice.rawValue, forKey: ChatEndPullShortcut.storageKey)
            let saved = defaults.string(forKey: ChatEndPullShortcut.storageKey) ?? ""
            #expect(ChatEndPullShortcut.resolved(stored: saved) == choice)
        }
        defaults.removePersistentDomain(forName: "ChatEndPullShortcutTests.default")
    }

    @Test func `nothing saved, an unknown value, or a retired switch option reads as Sessions`() {
        #expect(ChatEndPullShortcut.resolved(stored: "") == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: "sideChat") == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: "switchAgent") == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: "switchConnection") == .sessions)
    }

    @Test func `a saved Switch connection opens Sessions in every chat`() {
        for isMainChat in [false, true] {
            for hasInfoPage in [false, true] {
                #expect(ChatEndPullShortcut.destination(
                    stored: "switchConnection",
                    isMainChat: isMainChat,
                    hasInfoPage: hasInfoPage,
                    canStartNewChat: true) == .sessions)
            }
        }
    }

    @Test func `the Reduce Motion frame shows the ring full, before anything opens`() {
        let still = ChatEndPullPreviewPhase(time: ChatEndPullPreview.stillTime)
        #expect(still.showsRing && still.reachedThreshold && still.pull == 1)
        #expect(still.exit == 0 && still.reveal == 0)
        let opened = ChatEndPullPreviewPhase(time: 3)
        #expect(!opened.showsRing && opened.exit == 1 && opened.reveal == 1)
    }

    @Test func `in the preview the destination rises with the chat, with no empty frame between them`() {
        for step in 0...35 {
            let phase = ChatEndPullPreviewPhase(time: ChatEndPullPreviewPhase.release + Double(step) * 0.02)
            #expect(phase.exit == phase.reveal && !phase.isResetting)
        }
        #expect(ChatEndPullPreviewPhase(time: ChatEndPullPreviewPhase.release + 0.15).reveal > 0.6)
        #expect(!ChatEndPullPreviewPhase(time: 3.5).isResetting && ChatEndPullPreviewPhase(time: 3.7).isResetting)
    }

    @Test func `the preview ends by lowering the destination onto the resting frame, with no jump`() {
        let lowering = ChatEndPullPreviewPhase(time: 3.8)
        #expect(lowering.isResetting && lowering.pull == 1 && lowering.showsRing)
        #expect(lowering.reveal > 0 && lowering.reveal < 1 && lowering.exit == lowering.reveal)
        let end = ChatEndPullPreviewPhase(time: ChatEndPullPreviewPhase.end - 0.0001)
        let still = ChatEndPullPreviewPhase(time: ChatEndPullPreview.stillTime)
        for (a, b) in [
            (end.reveal, still.reveal), (end.exit, still.exit), (end.pull, still.pull),
            (end.finger, still.finger), (end.fingerTravel, still.fingerTravel),
            (end.thresholdPulse, still.thresholdPulse), (end.thresholdSettle, still.thresholdSettle),
        ] {
            #expect(abs(a - b) < 0.01)
        }
        #expect(end.showsRing == still.showsRing && end.reachedThreshold == still.reachedThreshold)
    }

    @Test func `the preview plays once and then rests on its final frame`() {
        func time(_ elapsed: TimeInterval?) -> TimeInterval {
            SettingsFeaturePreview<EmptyView>.time(
                elapsed: elapsed,
                duration: ChatEndPullPreview.duration,
                finalTime: ChatEndPullPreview.stillTime)
        }
        #expect(time(0) == 0)
        #expect(time(1.2) == 1.2)
        #expect(time(ChatEndPullPreview.duration) == ChatEndPullPreview.stillTime)
        #expect(time(60) == ChatEndPullPreview.stillTime)
        #expect(time(nil) == ChatEndPullPreview.stillTime)
    }

    @Test func `a choice with nothing to open from this chat goes to Sessions`() {
        func destination(
            _ shortcut: ChatEndPullShortcut,
            isMainChat: Bool = false,
            hasInfoPage: Bool = true,
            canStartNewChat: Bool = true) -> ChatEndPullShortcut
        {
            ChatEndPullShortcut.destination(
                stored: shortcut.rawValue,
                isMainChat: isMainChat,
                hasInfoPage: hasInfoPage,
                canStartNewChat: canStartNewChat)
        }
        #expect(destination(.mainChat, isMainChat: false, hasInfoPage: true) == .mainChat)
        #expect(destination(.mainChat, isMainChat: true, hasInfoPage: true) == .sessions)
        #expect(destination(.chatInfo, isMainChat: true, hasInfoPage: true) == .chatInfo)
        #expect(destination(.chatInfo, isMainChat: false, hasInfoPage: false) == .sessions)
        #expect(destination(.newChat, isMainChat: true) == .newChat)
        #expect(destination(.newChat, canStartNewChat: false) == .sessions)
    }

    @Test func `the closed preview stays closed after a relaunch and comes back with an onboarding reset`() throws {
        let suite = "ChatEndPullPreviewTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(!ChatEndPullShortcut.isPreviewDismissed(defaults: defaults))
        ChatEndPullShortcut.dismissPreview(defaults: defaults)
        defaults.synchronize()
        let relaunched = try #require(UserDefaults(suiteName: suite))
        #expect(ChatEndPullShortcut.isPreviewDismissed(defaults: relaunched))
        ChatEndPullShortcut.resetPreview(defaults: relaunched)
        #expect(!ChatEndPullShortcut.isPreviewDismissed(defaults: relaunched))
    }
}
