import OpenClawChatUI
import Testing
@testable import OpenClaw

struct ChatActionsMenuTests {
    @Test func `a saved chat with an info page still ends with Archive`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: true,
            offersArchive: true)
        #expect(sections == [
            [.newChat],
            [.pin, .moveToGroup, .hiddenPullRequests],
            [.archive],
        ])
    }

    @Test func `saved chat without info page keeps archive after context usage`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: false,
            hasContextUsage: true,
            offersArchive: true)
        #expect(sections == [
            [.newChat],
            [.pin, .rename, .moveToGroup, .hiddenPullRequests],
            [.contextUsage],
            [.archive],
        ])
    }

    @Test func `the main chat has no New Chat or Archive`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: true,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: true,
            offersArchive: false)
        #expect(sections == [
            [.pin, .rename, .moveToGroup, .hiddenPullRequests],
        ])
    }

    @Test(arguments: [false, true])
    func `every action but New Chat stays reachable in the side rail`(foldsActions: Bool) {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: false,
            offersArchive: true,
            canShare: true,
            canSideChat: true,
            canCopyLink: true)
        let layout = ChatActionsMenu.railLayout(sections, foldsActions: foldsActions)
        #expect(layout.buttons == (foldsActions ? [] : [.sideChat, .share]))
        #expect(layout.menu == [foldsActions ? [.sideChat, .share, .copyLink] : [.copyLink]] + [
            [.pin, .moveToGroup, .hiddenPullRequests],
            [.archive],
        ])
    }

    @Test func `an unsaved chat has nothing to show in the side rail`() {
        let layout = ChatActionsMenu.railLayout([[.newChat]], foldsActions: false)
        #expect(layout.buttons.isEmpty)
        #expect(layout.menu.isEmpty)
    }

    @Test func `menus list Archive for a running chat but never for the main one`() {
        var running = OpenClawChatSessionEntry(key: "agent:main:work", sessionId: "session-work")
        running.hasActiveRun = true
        #expect(ChatSessionSidebarModel.offersArchive(running, mainSessionKey: "agent:main:main"))
        #expect(!ChatSessionSidebarModel.canArchiveSession(running, mainSessionKey: "agent:main:main"))
        #expect(!ChatSessionSidebarModel.offersArchive(
            OpenClawChatSessionEntry(key: "agent:main:main", sessionId: "session-main"),
            mainSessionKey: "agent:main:main"))
    }

    @Test func `a new chat before its first message offers only New Chat`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: false,
            hasInfoPage: false,
            hasContextUsage: false,
            offersArchive: true,
            canCopyLink: true)
        #expect(sections == [[.newChat]])
    }
}
