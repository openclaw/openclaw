import Testing
@testable import OpenClaw

struct ChatEndPullShortcutTests {
    @Test func `switching shows up only with a second agent or a second connection`() {
        #expect(ChatEndPullShortcut.choices(agentCount: 1, connectionCount: 1) == [
            .sessions, .mainChat, .chatInfo,
        ])
        #expect(ChatEndPullShortcut.choices(agentCount: 2, connectionCount: 1) == [
            .sessions, .mainChat, .chatInfo, .switchAgent,
        ])
        #expect(ChatEndPullShortcut.choices(agentCount: 1, connectionCount: 2) == [
            .sessions, .mainChat, .chatInfo, .switchConnection,
        ])
        #expect(ChatEndPullShortcut.choices(agentCount: 3, connectionCount: 2) == ChatEndPullShortcut.allCases)
    }

    @Test func `nothing saved, or an unknown value, reads as Sessions`() {
        #expect(ChatEndPullShortcut.resolved(stored: "", agentCount: 2, connectionCount: 2) == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: "sideChat", agentCount: 2, connectionCount: 2) == .sessions)
    }

    @Test func `a saved switch falls back to Sessions when its second item goes away, and comes back with it`() {
        let stored = ChatEndPullShortcut.switchConnection.rawValue
        #expect(ChatEndPullShortcut.resolved(stored: stored, agentCount: 1, connectionCount: 2) == .switchConnection)
        #expect(ChatEndPullShortcut.resolved(stored: stored, agentCount: 1, connectionCount: 1) == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: stored, agentCount: 1, connectionCount: 2) == .switchConnection)

        let agent = ChatEndPullShortcut.switchAgent.rawValue
        #expect(ChatEndPullShortcut.resolved(stored: agent, agentCount: 1, connectionCount: 2) == .sessions)
        #expect(ChatEndPullShortcut.resolved(stored: agent, agentCount: 2, connectionCount: 1) == .switchAgent)
    }

    @Test func `the Reduce Motion frame shows the ring full, before anything opens`() {
        let still = ChatEndPullPreviewPhase(time: ChatEndPullPreview.stillTime)
        #expect(still.showsRing && still.reachedThreshold && still.pull == 1 && still.reveal == 0)
        let opened = ChatEndPullPreviewPhase(time: 3)
        #expect(!opened.showsRing && opened.reveal == 1)
    }

    @Test func `a choice with nothing to open from this chat goes to Sessions`() {
        func destination(_ shortcut: ChatEndPullShortcut, isMainChat: Bool, hasInfoPage: Bool) -> ChatEndPullShortcut {
            ChatEndPullShortcut.destination(
                stored: shortcut.rawValue,
                agentCount: 2,
                connectionCount: 2,
                isMainChat: isMainChat,
                hasInfoPage: hasInfoPage)
        }
        #expect(destination(.mainChat, isMainChat: false, hasInfoPage: true) == .mainChat)
        #expect(destination(.mainChat, isMainChat: true, hasInfoPage: true) == .sessions)
        #expect(destination(.chatInfo, isMainChat: true, hasInfoPage: true) == .chatInfo)
        #expect(destination(.chatInfo, isMainChat: false, hasInfoPage: false) == .sessions)
        #expect(destination(.switchAgent, isMainChat: true, hasInfoPage: false) == .switchAgent)
    }
}
