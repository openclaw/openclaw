import Testing
@testable import OpenClaw

struct ChatEndPullShortcutTests {
    @Test func `Settings offers Sessions, Main chat, Chat info and New chat, in that order`() {
        #expect(ChatEndPullShortcut.allCases == [.sessions, .mainChat, .chatInfo, .newChat])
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

    @Test func `the preview loop goes back by lowering the destination over the chat at rest`() {
        let lowering = ChatEndPullPreviewPhase(time: 3.8)
        #expect(lowering.isResetting && lowering.pull == 0 && !lowering.showsRing)
        #expect(lowering.reveal > 0 && lowering.reveal < 1 && lowering.exit == lowering.reveal)
        let back = ChatEndPullPreviewPhase(time: 4.0)
        #expect(back.reveal == 0 && back.exit == 0)
        let start = ChatEndPullPreviewPhase(time: 0)
        #expect(start.reveal == 0 && start.exit == 0 && !start.showsRing)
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
}
