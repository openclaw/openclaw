import Foundation
@testable import OpenClaw
import Testing

struct SessionNavigationDeepLinkTests {
    @Test(arguments: [
        (
            "agent%3Amain%3Adashboard%3Aexample", "agent:main:dashboard:example",
            "/chat/main/dashboard/example"),
        (
            "agent:main:whatsapp:direct:%2B15555550123", "agent:main:whatsapp:direct:+15555550123",
            "/chat/main/whatsapp/direct/%2B15555550123"),
        (
            "agent:main:matrix:direct:@alex:example.test", "agent:main:matrix:direct:@alex:example.test",
            "/chat/main/matrix/direct/%40alex/example%2Etest"),
        ("agent:main:notes:.", "agent:main:notes:.", "/chat/main/notes/~dot"),
        ("agent:main:notes:..", "agent:main:notes:..", "/chat/main/notes/~dotdot"),
        ("agent:main:notes:%2E%2E", "agent:main:notes:..", "/chat/main/notes/~dotdot"),
    ])
    func preservesCanonicalSessionKey(encoded: String, expected: String, expectedPath: String) throws {
        let url = try #require(URL(string: "openclaw://session?sessionKey=" + encoded))
        let link = try #require(SessionNavigationDeepLink(url: url))
        #expect(link.sessionKey == expected)
        #expect(WebChatRoute.dashboardPath(sessionKey: link.sessionKey, agentID: nil) == expectedPath)
    }

    @Test(arguments: [
        "openclaw://session?sessionKey=agent:main:a&navigationKey=short",
        "openclaw://session?sessionKey=agent:main:a&navigationKey=x&navigationKey=y",
        "openclaw://session?sessionKey=main",
        "openclaw://session?sessionKey=agent:main:a&sessionKey=agent:main:b",
        "openclaw://session?sessionKey=agent:main:a&key=token",
        "openclaw://session?sessionKey=agent:main:a&gateway=other",
        "openclaw://session?sessionKey=agent:main:a&message=hello",
        "openclaw://session?sessionKey=agent:main:a%0A",
        "openclaw://session?sessionKey=agent:main:a%00b",
        "openclaw://session?sessionKey=agent:main:",
        "openclaw://session?sessionKey=agent:main::peer",
        "openclaw://session?sessionKey=agent:bad%20id:peer",
        "openclaw://session?sessionKey=agent:main:a#fragment",
        "openclaw://session/path?sessionKey=agent:main:a",
        "https://session?sessionKey=agent:main:a",
    ])
    func rejectsOtherIntents(raw: String) throws {
        let url = try #require(URL(string: raw))
        #expect(SessionNavigationDeepLink(url: url) == nil)
    }
}
