import Testing
@testable import OpenClaw

struct ChatActionsMenuTests {
    @Test func `a saved chat offers every section in order`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: false,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: true,
            canArchive: true)
        #expect(sections == [
            [.newChat],
            [.pin, .moveToGroup],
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
        #expect(sections == [[.newChat], [.pin, .rename, .moveToGroup], [.contextUsage], [.archive]])
    }

    @Test func `the main chat has no New Chat, Archive or Delete`() {
        let sections = ChatActionsMenu.sections(
            isMainChat: true,
            isSaved: true,
            hasInfoPage: true,
            hasContextUsage: true,
            canArchive: false)
        #expect(sections == [
            [.pin, .rename, .moveToGroup],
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
