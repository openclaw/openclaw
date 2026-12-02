import Testing
@testable import OpenClaw

struct ChatEndPullShortcutTests {
    @Test func `Switch connection shows up only with a second saved connection`() {
        #expect(ChatEndPullShortcut.choices(connectionCount: 1) == [.sessions, .mainChat, .chatInfo])
        #expect(ChatEndPullShortcut.choices(connectionCount: 2) == [
            .sessions, .mainChat, .chatInfo, .switchConnection,
        ])
    }

    @Test func `nothing saved, an unknown value, or the retired Switch agent reads as Sessions`() {
        #expect(ChatEndPullShortcut.resolved(stored: "", connectionCount: 2) == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: "sideChat", connectionCount: 2) == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: "switchAgent", connectionCount: 2) == .sessions)
    }

    @Test func `a saved switch falls back to Sessions when the second connection goes away, and comes back with it`() {
        let stored = ChatEndPullShortcut.switchConnection.rawValue
        #expect(ChatEndPullShortcut.resolved(stored: stored, connectionCount: 2) == .switchConnection)
        #expect(ChatEndPullShortcut.resolved(stored: stored, connectionCount: 1) == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: stored, connectionCount: 2) == .switchConnection)
    }

    @Test func `only Switch connection opens a sheet, the others take the chat's place`() {
        #expect(ChatEndPullShortcut.allCases.filter { !$0.opensInPlace } == [.switchConnection])
    }

    @Test func `the Reduce Motion frame shows the ring full, before anything opens`() {
        let still = ChatEndPullPreviewPhase(time: ChatEndPullPreview.stillTime)
        #expect(still.showsRing && still.reachedThreshold && still.pull == 1)
        #expect(still.exit == 0 && still.reveal == 0)
        let opened = ChatEndPullPreviewPhase(time: 3)
        #expect(!opened.showsRing && opened.exit == 1 && opened.reveal == 1)
    }

    @Test func `in the preview the chat leaves before the destination comes in`() {
        let leaving = ChatEndPullPreviewPhase(time: 1.96)
        #expect(leaving.exit > 0.5 && leaving.reveal == 0)
        #expect(!leaving.isResetting && ChatEndPullPreviewPhase(time: 3.7).isResetting)
    }

    @Test func `a choice with nothing to open from this chat goes to Sessions`() {
        func destination(_ shortcut: ChatEndPullShortcut, isMainChat: Bool, hasInfoPage: Bool) -> ChatEndPullShortcut {
            ChatEndPullShortcut.destination(
                stored: shortcut.rawValue,
                connectionCount: 2,
                isMainChat: isMainChat,
                hasInfoPage: hasInfoPage)
        }
        #expect(destination(.mainChat, isMainChat: false, hasInfoPage: true) == .mainChat)
        #expect(destination(.mainChat, isMainChat: true, hasInfoPage: true) == .sessions)
        #expect(destination(.chatInfo, isMainChat: true, hasInfoPage: true) == .chatInfo)
        #expect(destination(.chatInfo, isMainChat: false, hasInfoPage: false) == .sessions)
        #expect(destination(.switchConnection, isMainChat: true, hasInfoPage: false) == .switchConnection)
    }
}
