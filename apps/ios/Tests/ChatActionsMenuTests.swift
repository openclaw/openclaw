import Testing
@testable import OpenClaw

struct ChatActionsMenuTests {
    @Test func `a saved chat with an info page still ends with Archive`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: true,
            canArchive: true)
        #expect(sections == [
            [.newChat],
            [.pin, .toggleUnread, .moveToGroup, .hiddenPullRequests],
            [.archive],
        ])
    }

    @Test func `saved chat without info page keeps archive after context usage`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: false,
            hasContextUsage: true,
            canArchive: true)
        #expect(sections == [
            [.newChat],
            [.pin, .toggleUnread, .rename, .moveToGroup, .hiddenPullRequests],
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
            canArchive: false)
        #expect(sections == [
            [.pin, .toggleUnread, .rename, .moveToGroup, .hiddenPullRequests],
        ])
    }

    @Test func `a new chat before its first message offers only New Chat`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: false,
            hasInfoPage: false,
            hasContextUsage: false,
            canArchive: true)
        #expect(sections == [[.newChat]])
    }
}
